/**
 * Возврат фискального чека (full refund на MVP).
 *
 * Поток:
 *   1. Загружаем оригинальный fiscal_receipts + его request_json (там есть
 *      все Items с правильными ИКПУ, ценами, скидками — пересобирать
 *      из match_items не надо, request_json — точная копия что уехало).
 *   2. Парсим request_json → получаем JsonRpcReceipt из оригинала.
 *   3. Из ms_receipts.raw_json берём как было распределено по cash/card/qr.
 *      По дефолту refund_cash/card/qr = соответствующие поля оригинала
 *      (магазин возвращает деньги тем же каналом). UI может переопределить.
 *   4. Строим payload refund:
 *      - Items = items оригинала (как есть, со скидками)
 *      - ReceivedCash/Card = refund-суммы (что отдаём покупателю)
 *      - RefundInfo = { terminalId, receiptSeq, dateTime, fiscalSign } из оригинала
 *   5. Отправляем `Api.SendRefundReceipt` через JsonRpcEposClient.
 *   6. На успех:
 *      - INSERT fiscal_refunds (terminal_id/receipt_seq/fiscal_sign возврата)
 *      - POST /api/v1/inventory/unconsume → возврат остатков в пул
 *      - Если /unconsume вернул 404 (endpoint не задеплоен) — кладём в
 *        inv_pending_confirms (op_type='unconsume') для retry на стартe app
 *      - Печать refund-чека на термопринтер (с шапкой «ВОЗВРАТ»)
 *
 * Защиты:
 *   - UNIQUE(original_fiscal_id) в схеме БД — двойной refund невозможен,
 *     даже если кассир обойдёт UI-проверку
 *   - Тестовый режим: skip Communicator + /unconsume, печать с шапкой «ТЕСТ»
 *   - Смена должна быть открыта (как и для sale) — иначе ОФД отказывает
 */

import {
  buildPospointRefund,
  clearPendingAttempt,
  findMarkedLines,
  fiscalFormatOf,
  getPendingAttempt,
  inputFingerprint,
  isPospointShiftClosed,
  isPrintedByPospoint,
  getPospointClient,
  mapPospointAnswer,
  PospointOutcomeUnknownError,
  pospointRefundPayCheck,
  PospointUserError,
  resolvePendingAttempt,
  runPospointForeground,
  sendRefundPospoint,
  storedItemsOf,
} from './pospoint'
import {
  labelsOf,
  labelsOfRequest,
  MarkCodesNeededError,
  MarkedRefundBlockedError,
  marksComplete,
  marksNeeded,
  withMarkCodes,
  type MarkCodes,
  type MarkLine,
} from './marking'
import type { PreActual } from './pospoint-prereceipt'
import { isPospointSign } from './pospoint-autoinput'
import {
  getDb,
  getMsReceipt,
  getRefundByOriginalFiscalId,
  getSetting,
  insertFiscalRefund,
  listRefundsByOriginalFiscalId,
  now,
  SettingKey,
  type FiscalReceiptRow,
  type FiscalRefundRow,
} from '@/lib/db'
import { log } from '@/lib/log'
import {
  formatPrintDate,
  formatTiyinForPrint,
  formatQtyForPrint,
  printFiscalReceipt,
  type ReceiptData,
  type ReceiptItem,
} from '@/lib/printer'
import {
  getInventoryClient,
  loadInventoryConfig,
} from '@/lib/inventory'
import { ShiftNotOpenError, isShiftClosedError } from './fiscalize'
import {
  JsonRpcEposClient,
  formatGoTime,
  type JsonRpcItem,
  type JsonRpcReceipt,
  type JsonRpcRefundInfo,
  type JsonRpcFiscalAnswer,
  type JsonRpcExtraInfo,
} from './jsonrpc-client'
import {
  FiscalDriveClient,
  OKEI_PIECE_DEFAULT,
  mapFdsFiscalAnswer,
  type FiscalDriveItem,
  type FiscalDriveReceipt,
  type FiscalDriveRefundInfo,
} from './fiscal-drive-client'
import type { FiscalReceiptInfo } from './types'

/**
 * Одна позиция для частичного возврата: какой item оригинала и сколько штук.
 *
 * `originalItemIndex` — индекс в `originalReceipt.Items[]` (0-based). Использу-
 * ется потому что один и тот же товар может встречаться несколько раз
 * в чеке (например клиент купил 2 насадки одной строкой и 3 другой).
 *
 * `qtyMilli` — сколько штук вернуть, в миллидолях (1000 = 1 шт). Можно
 * вернуть дробное (например 0.5 кг из 1 кг → 500). qtyMilli ≤ оригинальный
 * Amount, иначе ошибка «over-refund».
 */
export interface PartialRefundItem {
  originalItemIndex: number
  qtyMilli: number
}

/** Входные параметры для refund (от UI). */
export interface ProcessRefundOptions {
  /** Оригинальный продажный чек (fiscal_receipts.id). */
  originalFiscalId: number
  /** Куда возвращаем деньги. Если не указано — берём пропорцию из оригинала. */
  refundCashTiyin?: number
  refundCardTiyin?: number
  refundQrTiyin?: number
  /** Свободный текст: причина возврата (для аудита). */
  reason?: string
  /**
   * Список позиций для частичного возврата. Если не указан или пустой массив —
   * возвращаем ВСЕ позиции (full refund). Если есть хоть одна — partial mode.
   *
   * При partial:
   *   - Items[] в refund payload содержит ТОЛЬКО выбранные позиции
   *   - Их Amount = qtyMilli (может быть меньше оригинала)
   *   - Price/VAT пересчитываются пропорционально (Amount_new / Amount_orig)
   *   - is_partial=1 + refunded_items_snapshot в БД
   *   - Кнопка «Возврат» в History остаётся активной (можно вернуть остаток)
   */
  selectedItems?: PartialRefundItem[]
  /** Коды маркировки по строкам возврата. Спрашивает у кассира сам processRefund(). */
  markCodes?: MarkCodes
  /**
   * Администратор разрешил вернуть маркированный товар без кода: в чеке продажи
   * его нет, и иначе ошибочный чек не исправить никогда.
   */
  allowWithoutMarkCodes?: boolean
  /**
   * Без печати — когда фоновая проверка сохраняет возврат Pospoint, который
   * пробит раньше, а покупатель давно ушёл.
   */
  silent?: boolean
}

export interface ProcessRefundResult {
  fiscal: FiscalReceiptInfo
  refundDbId: number
  /** Возврат оформлен и напечатан в Pospoint (схема «Автоввод»): нашей ленты нет. */
  printedByPospoint?: boolean
  /** Сказать кассиру: в Pospoint возврат оформлен не так, как отправляла касса. */
  warning?: string
}

/**
 * Кастомная ошибка для UI: на этот чек уже был возврат.
 * UI ловит и показывает «Этот чек уже возвращён <date>».
 */
export class RefundAlreadyExistsError extends Error {
  constructor(public readonly existing: FiscalRefundRow) {
    super(`Чек уже возвращён ${new Date(existing.refunded_at * 1000).toLocaleString('ru-RU')}`)
    this.name = 'RefundAlreadyExistsError'
  }
}

/**
 * Главная функция возврата чека.
 *
 * Поддерживает два режима:
 *   1. **Full refund** — `selectedItems` пуст или undefined. Возвращаем ВСЕ
 *      позиции оригинала, ставим is_partial=0. Кнопка «Возврат» в History
 *      становится disabled.
 *   2. **Partial refund** — `selectedItems = [{originalItemIndex, qtyMilli}]`.
 *      Возвращаем ТОЛЬКО эти позиции с выбранными qty. is_partial=1.
 *      Можно делать повторно (но не больше original qty в сумме).
 */
export async function processRefund(opts: ProcessRefundOptions): Promise<ProcessRefundResult> {
  // Pospoint: операции с кассой строго по одной (см. runPospointForeground).
  if ((await getSetting(SettingKey.FiscalBackend)) === 'pospoint') {
    return withMarkCodes(opts.silent, (markCodes) =>
      runPospointForeground(() => processRefundImpl(markCodes ? { ...opts, markCodes } : opts)),
    )
  }
  return processRefundImpl(opts)
}

/**
 * Сохранить возврат Pospoint, который пробит, но не сохранён (исход был
 * неизвестен, кассир возврат не повторил). Зовёт фоновая проверка: возврат
 * берётся из журнала, в ОФД ничего не уходит, лента не печатается.
 */
export async function completePospointRefund(payCheckNumber: string): Promise<ProcessRefundResult | null> {
  // В тестовом режиме processRefund ничего не сохраняет (и строит полный план).
  if ((await getSetting(SettingKey.TestMode)) === 'true') {
    throw new Error('Включён тестовый режим — сохранить пробитый возврат нельзя. Выключите тестовый режим.')
  }
  const pending = await getPendingAttempt(payCheckNumber)
  const snap = pending?.kind === 'refund' ? (pending.snapshot as RefundPlan | null) : null
  if (!snap?.originalFiscalId) return null
  return processRefund({ originalFiscalId: snap.originalFiscalId, reason: snap.reason, silent: true })
}

/** Что и на какие суммы возвращаем. Для Pospoint — ещё и снимок в журнале попыток. */
interface RefundPlan {
  isPartial: boolean
  refundItems: JsonRpcItem[]
  snapshotEntries: RefundSnapshotEntry[]
  refundItemsTotal: number
  refundCash: number
  refundCard: number
  refundQr: number
  /** Для доведения возврата из журнала (см. completePospointRefund). */
  originalFiscalId?: number
  reason?: string
}

/**
 * План возврата, каким его оформил кассир в Pospoint («Автоввод»): строки,
 * количество и способ возврата денег. Вернули не всё — возврат частичный, иначе
 * остаток чека потом не вернуть. Вернули не ту строку, что просили, — ищем её в
 * чеке продажи по названию.
 */
function refundAsIssued(plan: RefundPlan, actual: PreActual | undefined, saleItems: JsonRpcItem[]): RefundPlan {
  if (!actual) return plan
  const paid = { refundCash: actual.cash, refundCard: actual.card }
  if (!actual.itemsChanged) return { ...plan, ...paid }
  const saleIndexOf = (i: number) => plan.snapshotEntries[i]?.originalItemIndex ?? i
  const taken = new Set(actual.lines.filter((l) => plan.refundItems[l.index]).map((l) => saleIndexOf(l.index)))
  const lines = actual.lines.flatMap((l) => {
    const planned = plan.refundItems[l.index]
    if (planned) return [{ ...l, it: planned, saleIndex: saleIndexOf(l.index) }]
    const saleIndex = saleItems.findIndex((s, i) => s.Name === l.name && !taken.has(i))
    if (saleIndex < 0) return []
    taken.add(saleIndex)
    return [{ ...l, it: saleItems[saleIndex]!, saleIndex }]
  })
  // Ни одной строки не узнали: держим те, что отправляли. С пустым возвратом
  // те же товары можно было бы вернуть в ОФД ещё раз.
  if (lines.length === 0) return { ...plan, ...paid }
  const less = plan.refundItems.some((p, i) => (lines.find((l) => l.index === i)?.amount ?? 0) < p.Amount)
  return {
    ...plan,
    ...paid,
    isPartial: plan.isPartial || less,
    refundItems: lines.map((l) => {
      const { it } = l
      const pct = it.VATPercent ?? 0
      return {
        ...it,
        Amount: l.amount,
        Price: l.gross,
        Discount: l.discount,
        VAT: pct > 0 ? Math.round(((l.gross - l.discount) * pct) / (100 + pct)) : 0,
      }
    }),
    snapshotEntries: lines.map((l) => ({
      originalItemIndex: l.saleIndex,
      qtyMilli: l.amount,
      refundTiyin: l.gross - l.discount,
    })),
    refundItemsTotal: lines.reduce((s, l) => s + l.gross - l.discount, 0),
  }
}

/**
 * Маркированный товар без кода не возвращаем. Продан с кодом — кассир сканирует
 * возвращаемые штуки, и коды должны быть из этого чека. Продан без кода (до
 * 0.16 или мимо нашей программы) — сверить не с чем: только с разрешения
 * администратора.
 */
async function requireRefundMarkCodes(
  saleRequestJson: string,
  previousRefunds: FiscalRefundRow[],
  lines: Array<{ it: JsonRpcItem; saleIndex: number }>,
  opts: ProcessRefundOptions,
): Promise<MarkCodes> {
  const saleItems = storedItemsOf(saleRequestJson)
  const returned = new Set(previousRefunds.flatMap((r) => labelsOfRequest(r.request_json)))
  const toScan: MarkLine[] = []
  const withoutCodes: Array<{ index: number; name: string; mxik: string; packageCode: string | null; quantity: number }> = []
  const blocked: string[] = []
  const added: string[] = []
  const known: MarkCodes = {}
  lines.forEach(({ it, saleIndex }, index) => {
    const sold = labelsOf(saleItems[saleIndex])
    const base = { index, name: it.Name, mxik: it.spic }
    if (!sold.length) {
      if (!it.spic) added.push(it.Name)
      else withoutCodes.push({ ...base, packageCode: it.packageCode, quantity: it.Amount })
      return
    }
    // Весовой товар: код один на всю строку, вернуть его можно и по частям.
    const allowed = it.Amount % 1000 === 0 && sold.length > 1 ? sold.filter((c) => !returned.has(c)) : sold
    const need = Math.min(marksNeeded(it.Amount), sold.length)
    if (allowed.length < need) blocked.push(it.Name)
    // Код стёрт или потерян, а возвращают всю строку — какие это коды, известно.
    else if (opts.allowWithoutMarkCodes && allowed.length === need) known[index] = allowed
    else toScan.push({ ...base, packageCode: Number(it.packageCode) || 0, need, allowed })
  })

  if (withoutCodes.length && !opts.allowWithoutMarkCodes) {
    const marked = await findMarkedLines(await getPospointClient(), withoutCodes, 'refund')
    blocked.push(...marked.map((m) => m.name))
  }
  if ((blocked.length || added.length) && !opts.allowWithoutMarkCodes) throw new MarkedRefundBlockedError(blocked, added)
  if (toScan.length && !marksComplete(toScan, opts.markCodes)) throw new MarkCodesNeededError({ kind: 'refund', lines: toScan })
  if (opts.allowWithoutMarkCodes) {
    await log.error('refund', 'Возврат маркированного товара без кода маркировки — разрешил администратор', {
      originalFiscalId: opts.originalFiscalId,
      items: lines.map((l) => l.it.Name),
    })
  }
  return { ...known, ...opts.markCodes }
}

async function processRefundImpl(opts: ProcessRefundOptions): Promise<ProcessRefundResult> {
  // 1. Грузим оригинал и предыдущие refund'ы (для проверки over-refund).
  const original = await loadOriginal(opts.originalFiscalId)
  const previousRefunds = await listRefundsByOriginalFiscalId(opts.originalFiscalId)

  // Если уже был full refund — повторный refund запрещён.
  const fullExisting = previousRefunds.find((r) => r.is_partial === 0)
  if (fullExisting) {
    throw new RefundAlreadyExistsError(fullExisting)
  }

  // 2. Парсим оригинальный чек.
  const originalReceipt = parseRequest(original.fr.request_json)

  // Возврат проходит только через ту программу, которой пробита продажа:
  // Pospoint ищет чек продажи у себя и чужой не вернёт (36872).
  const fiscalBackend = (await getSetting(SettingKey.FiscalBackend)) ?? 'epos'
  const viaPospoint = fiscalFormatOf(original.fr.request_json) === 'pospoint'
  if (viaPospoint !== (fiscalBackend === 'pospoint')) {
    throw new PospointUserError(
      viaPospoint
        ? 'Этот чек пробит через Pospoint, а касса сейчас работает через другую программу. Верните его, когда касса снова будет на Pospoint.'
        : 'Этот чек пробит до перехода на Pospoint — через Pospoint его не вернуть: возврат проходит там, где была продажа.',
    )
  }
  const testMode = (await getSetting(SettingKey.TestMode)) === 'true'

  // Pospoint: прошлая попытка этого возврата осталась без ответа. Нашлась в
  // Pospoint — сохраняем ЕЁ (строки и суммы из журнала), а не то, что кассир
  // выбрал сейчас; не нашлась — пробиваем заново под тем же номером.
  let pospointPayCheck = ''
  let recovered: { fiscal: FiscalReceiptInfo; requestJson: string; warning?: string } | null = null
  let priorPlan: RefundPlan | null = null
  if (fiscalBackend === 'pospoint' && !testMode) {
    pospointPayCheck = pospointRefundPayCheck(
      original.fr.request_json,
      original.fr.receipt_seq,
      previousRefunds.length + 1,
    )
    const prior = await resolvePendingAttempt(pospointPayCheck, 'refund')
    if (prior.status === 'found') {
      // Уже сохранён (фоновой проверкой) — второй раз не пишем.
      const dup = previousRefunds.find((r) => r.fiscal_sign === prior.answer.fiscalSign)
      if (dup) {
        await clearPendingAttempt(pospointPayCheck)
        throw new RefundAlreadyExistsError(dup)
      }
      priorPlan = refundAsIssued(prior.pending.snapshot as RefundPlan, prior.pending.actual, originalReceipt.Items)
      recovered = {
        fiscal: mapPospointAnswer(prior.answer),
        requestJson: prior.pending.requestJson,
        ...(prior.pending.warning ? { warning: prior.pending.warning } : {}),
      }
      await log.warn('refund', 'Pospoint: прошлая попытка возврата пробита — сохраняю её, новый возврат не отправляю', {
        payCheckNumber: pospointPayCheck,
        fiscalSign: prior.answer.fiscalSign,
      })
    }
  }

  const plan = priorPlan ?? planRefund(opts, originalReceipt, previousRefunds)
  const { refundQr } = plan
  let { isPartial, refundItems, snapshotEntries, refundItemsTotal, refundCash, refundCard } = plan
  const refundTotal = refundCash + refundCard + refundQr

  // 4. Тестовый режим — skip Communicator + /unconsume.
  if (testMode) {
    await log.info(
      'refund',
      'ТЕСТОВЫЙ РЕЖИМ: skip Communicator, печатаю «ТЕСТ — ВОЗВРАТ»',
      { originalFiscalId: opts.originalFiscalId, refundTotal },
    )
    const fakeFiscal: FiscalReceiptInfo = {
      TerminalID: 'TEST-MODE',
      ReceiptSeq: 'TEST',
      FiscalSign: `TEST-REFUND-${Date.now()}`,
      QRCodeURL: 'тестовый режим: возврат НЕ отправлен в ОФД',
      DateTime: formatTestDateTime(new Date()),
      AppletVersion: 'TEST',
    }
    if (!opts.silent) {
      await maybePrintRefundReceipt(
        original,
        originalReceipt,
        fakeFiscal,
        refundCash,
        refundCard,
        true,
        refundItems,
        isPartial,
      )
    }
    return { fiscal: fakeFiscal, refundDbId: 0 }
  }

  // 5. Отправляем возврат в ФМ — EPOS JSON-RPC, FiscalDriveService или Pospoint.
  let fiscal: FiscalReceiptInfo
  let requestJson: string
  let warning: string | undefined

  // Обе ветки (FiscalDrive и EPOS) обёрнуты ОДНИМ try — проверка «смена
  // закрыта» стоит НИЖЕ, над обеими, а не дублируется в каждой отдельно
  // (см. isShiftClosedError). До этой правки проверка была только в
  // EPOS-catch, и возврат на FiscalDrive при закрытой смене показывал
  // кассиру сырой дамп ошибки вместо баннера «откройте смену» — а ведь
  // именно формулировкой FDS (`9023 - ZREPORT_IS_ALREADY_CLOSED`) и
  // обоснован сам хелпер. Тот же приём что и в fiscalize() — см. там.
  try {
    if (recovered) {
      fiscal = recovered.fiscal
      requestJson = recovered.requestJson
      warning = recovered.warning
    } else if (fiscalBackend === 'fiscaldrive') {
      const r = await sendRefundFiscalDrive(original, refundItems, refundCash, refundCard)
      fiscal = r.fiscal
      requestJson = r.requestJson
    } else if (fiscalBackend === 'pospoint') {
      if (refundQr > 0) {
        throw new PospointUserError('Pospoint возвращает только наличными или картой — уберите сумму QR.')
      }
      // Строку продажи касса ищет по ИКПУ/штрихкоду — нужен номер строки
      // оригинала для каждой строки возврата.
      const originalIndexes = isPartial
        ? snapshotEntries.map((e) => e.originalItemIndex)
        : refundItems.map((_, i) => i)
      const markCodes = await requireRefundMarkCodes(
        original.fr.request_json,
        previousRefunds,
        refundItems.map((it, i) => ({ it, saleIndex: originalIndexes[i]! })),
        opts,
      )
      const built = buildPospointRefund({
        originalRequestJson: original.fr.request_json,
        originalReceiptSeq: original.fr.receipt_seq,
        originalFiscalSign: original.fr.fiscal_sign,
        full: !isPartial,
        lines: refundItems.map((it, i) => {
          const codes = markCodes[i]
          return codes?.length ? { ...it, markCodes: codes } : it
        }),
        originalIndexes,
        refundCash,
        refundCard,
        cardKind: original.fr.card_kind,
        // Свой номер у каждого возврата по чеку — и тот же при повторе
        // после сбоя: Pospoint второй раз его не пробьёт.
        refundIndex: previousRefunds.length + 1,
      })
      // Касса не вернёт больше стоимости товаров — тийины округления
      // урезаны; сохраняем ровно то, что уйдёт в ОФД.
      refundCash = built.refundCash
      refundCard = built.refundCard
      const r = await sendRefundPospoint({
        built,
        originalFiscalSign: original.fr.fiscal_sign,
        inputFp: inputFingerprint({
          items: refundItems.map((it, i) => [originalIndexes[i], it.Amount]),
          refundCash,
          refundCard,
        }),
        snapshot: {
          ...plan,
          refundCash,
          refundCard,
          originalFiscalId: opts.originalFiscalId,
          reason: opts.reason,
        } satisfies RefundPlan,
      })
      fiscal = r.fiscal
      requestJson = r.requestJson
      if (r.actual) {
        ;({ isPartial, refundItems, snapshotEntries, refundItemsTotal, refundCash, refundCard } = refundAsIssued(
          plan,
          r.actual,
          originalReceipt.Items,
        ))
      } else if (r.paid) {
        // Кассир поменял способ возврата в Pospoint — сохраняем, как вернули.
        refundCash = r.paid.cash
        refundCard = r.paid.card
      }
      warning = r.warning
      // Под этим номером возврат пробит раньше и уже сохранён — второй раз не пишем.
      const dup = r.recovered ? previousRefunds.find((x) => x.fiscal_sign === r.fiscal.FiscalSign) : undefined
      if (dup) {
        await clearPendingAttempt(pospointPayCheck)
        throw new RefundAlreadyExistsError(dup)
      }
    } else {
      // ⚠️ КРИТИЧНО для привязки к оригиналу в ОФД (иначе «бириктирилмаган»):
      //   1. `refundInfo` camelCase — основной по доке E-POS. PascalCase игнорируется.
      //   2. `dateTime` — строго 14 цифр YYYYMMDDHHMMSS без разделителей.
      const refundInfo: JsonRpcRefundInfo = {
        terminalId: original.fr.terminal_id,
        receiptSeq: original.fr.receipt_seq,
        dateTime: toRefundDateTime(original.fr.fiscal_datetime),
        fiscalSign: original.fr.fiscal_sign,
      }
      // Тип карты ОРИГИНАЛЬНОГО чека → тот же ExtraInfo что и при продаже
      // (см. fiscalize.ts::fiscalizeJsonRpc). Без этого возврат корпоративной
      // покупки уходит в ОФД как «Шахсий», и бухгалтер правит его руками —
      // та же дыра что чинили для продажи в 0.11.20, только для refund.
      // Шлём только когда в возврате реально есть карточная часть.
      const cardKind = original.fr.card_kind
      const cardTypeMapRpc: Record<'fiz' | 'corp', 1 | 2> = { corp: 1, fiz: 2 }
      const extraInfoRpc: JsonRpcExtraInfo | undefined =
        refundCard > 0 && cardKind ? { cardType: cardTypeMapRpc[cardKind] } : undefined
      const refundReceipt = {
        Time: formatGoTime(new Date()),
        Items: refundItems,
        ReceivedCash: refundCash,
        ReceivedCard: refundCard,
        RefundInfo: refundInfo,
        refundInfo,
        ...(extraInfoRpc ? { ExtraInfo: extraInfoRpc, extraInfo: extraInfoRpc } : {}),
      } as unknown as JsonRpcReceipt

      const eposUrl =
        (await getSetting(SettingKey.EposCommunicatorUrl)) ??
        'http://localhost:3448/rpc/api'
      const client = new JsonRpcEposClient({ url: eposUrl })
      requestJson = JSON.stringify({
        jsonrpc: '2.0',
        method: 'Api.SendRefundReceipt',
        params: { Receipt: refundReceipt },
      })

      await log.info('refund', 'Отправляю Api.SendRefundReceipt', {
        url: eposUrl,
        originalFiscalId: opts.originalFiscalId,
        refundInfo,
        refundCash,
        refundCard,
        itemsCount: refundReceipt.Items.length,
      })

      let answer: JsonRpcFiscalAnswer
      try {
        answer = await client.sendRefundReceipt(refundReceipt)
      } catch (e) {
        const eposError = e as { code?: number; data?: unknown; message?: string }
        await log.error('refund', `❌ Refund НЕ пробился: ${eposError.message ?? e}`, {
          url: eposUrl,
          jsonRpcCode: eposError.code,
          jsonRpcData: eposError.data,
          request: refundReceipt,
        })
        throw e
      }

      fiscal = {
        TerminalID: answer.TerminalID,
        ReceiptSeq: answer.ReceiptSeq,
        DateTime:
          typeof answer.DateTime === 'string'
            ? answer.DateTime
            : new Date(answer.DateTime).toISOString(),
        FiscalSign: answer.FiscalSign,
        AppletVersion: answer.AppletVersion,
        QRCodeURL: answer.QRCodeURL,
      }
    }
  } catch (refundErr) {
    if (refundErr instanceof PospointOutcomeUnknownError) {
      await log.error('refund', `Pospoint: неизвестно, пробит ли возврат — повтор сначала проверит: ${refundErr.message}`, {
        originalFiscalId: opts.originalFiscalId,
        payCheckNumber: pospointPayCheck,
        fmMaySigned: refundErr.fmMaySigned,
      })
    }
    // Смена закрыта — распознаём формулировку ОБОИХ протоколов (EPOS code
    // 36909 / ZREPORT_IS_NOT_OPEN; FiscalDriveService HTTP 500 с телом
    // "9023 - ZREPORT_IS_ALREADY_CLOSED"). Оригинальная ошибка уже
    // залогирована выше (EPOS-catch на sendRefundReceipt, либо внутри
    // sendRefundFiscalDrive для FDS) — здесь только подмена типа для UI,
    // одна проверка на обе ветки вместо дублирования в каждой.
    const err = refundErr as { code?: number; data?: unknown; message?: string }
    const dataStr =
      typeof err.data === 'string' ? err.data : JSON.stringify(err.data ?? '')
    if (
      isShiftClosedError(String(err.message ?? refundErr), dataStr, err.code) ||
      isPospointShiftClosed(refundErr)
    ) {
      throw new ShiftNotOpenError()
    }
    throw refundErr
  }

  await log.info('refund', `Refund фискализирован: ${fiscal.FiscalSign}`, {
    terminalId: fiscal.TerminalID,
    receiptSeq: fiscal.ReceiptSeq,
    qr: fiscal.QRCodeURL,
  })

  // 6. INSERT fiscal_refunds с RETRY.
  //
  // Refund УЖЕ в ОФД (Communicator вернул FiscalSign). Если INSERT упадёт
  // (SQLite BUSY, диск, FK violation) — UNIQUE-защита от двойного refund
  // НЕ сработает, кассир кликнет «Возврат» снова → refund уйдёт в ОФД
  // ВТОРОЙ раз (реальная потеря денег магазина).
  //
  // До 3 попыток с exp backoff (500 / 1000 ms). Если все упали — CRITICAL
  // в логи с полным контекстом + явная ошибка для UI «обратитесь в саппорт».
  // Админ восстановит запись вручную по FiscalSign из логов.
  const cashier = (await getSetting(SettingKey.MoyskladEmployeeName)) ?? null
  const refundPayload = {
    original_fiscal_id: opts.originalFiscalId,
    ms_return_id: null, // на MVP МС не интегрирован
    terminal_id: fiscal.TerminalID,
    receipt_seq: fiscal.ReceiptSeq,
    fiscal_sign: fiscal.FiscalSign,
    qr_code_url: fiscal.QRCodeURL,
    fiscal_datetime: fiscal.DateTime,
    applet_version: fiscal.AppletVersion ?? null,
    // items_json — что РЕАЛЬНО ушло в ОФД (для full = все из оригинала,
    // для partial = только выбранные). Используется для печати refund-чека
    // (там показываются именно возвращаемые товары).
    items_json: JSON.stringify(refundItems),
    refund_cash_tiyin: refundCash,
    refund_card_tiyin: refundCard,
    refund_qr_tiyin: refundQr,
    request_json: requestJson,
    response_json: JSON.stringify(fiscal),
    reason: opts.reason ?? null,
    cashier_name: cashier,
    is_partial: isPartial ? 1 : 0,
    refunded_items_snapshot: isPartial ? JSON.stringify(snapshotEntries) : null,
  }
  let refundDbId: number | null = null
  let lastInsertErr: unknown = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      refundDbId = await insertFiscalRefund(refundPayload)
      lastInsertErr = null
      break
    } catch (e) {
      lastInsertErr = e
      await log.warn(
        'refund',
        `INSERT fiscal_refunds попытка ${attempt}/3 упала: ` +
          (e instanceof Error ? e.message : String(e)),
        { fiscalSign: fiscal.FiscalSign, attempt },
      )
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 500))
      }
    }
  }
  if (refundDbId === null) {
    // CRITICAL — refund в ОФД, локально не сохранён. Кладём в логи ВСЁ
    // что нужно для ручного восстановления записи админом.
    await log.error(
      'refund',
      `🚨 КРИТИЧНО: refund фискализирован в ОФД (FiscalSign=${fiscal.FiscalSign}), ` +
        `но НЕ сохранён в fiscal_refunds после 3 попыток. Срочно восстановите ` +
        `запись вручную (original_fiscal_id=${opts.originalFiscalId}). Иначе ` +
        `повторный «Возврат» на этот чек пройдёт ВТОРОЙ раз в ОФД!`,
      {
        fiscal,
        originalFiscalId: opts.originalFiscalId,
        refundCash,
        refundCard,
        refundQr,
        requestJson,
        lastError:
          lastInsertErr instanceof Error
            ? lastInsertErr.message
            : String(lastInsertErr),
      },
    )
    throw new Error(
      `Refund прошёл в ОФД (FiscalSign ${fiscal.FiscalSign}), но локально ` +
        `не сохранён из-за ошибки БД. НЕ нажимайте «Возврат» повторно — ` +
        `refund уйдёт в ОФД второй раз. Обратитесь в саппорт с этим ` +
        `FiscalSign для восстановления записи.`,
    )
  }

  // Возврат сохранён — попытка Pospoint больше не нужна (снимаем только
  // теперь: упади запись в БД, повтор найдёт возврат и сохранит его).
  if (pospointPayCheck) {
    await clearPendingAttempt(pospointPayCheck).catch((e) =>
      log.warn('refund', `Pospoint: не снял попытку из журнала: ${e instanceof Error ? e.message : String(e)}`),
    )
  }

  // 7. Возврат остатков на сервер (best-effort).
  //
  // Для **полного** refund — возвращаем все match_items на сервер.
  // Для **частичного** — пропорциональный unconsume по ratio. Это
  // математически приблизительно (matcher может собрать 1 EPOS-item из
  // нескольких esf_items), но в типичных случаях корректно.
  //
  // Если совсем нет уверенности (refund < 1% или большой sparse-чек)
  // — кладовщик скорректирует через bulkImport или admin UI.
  if (isPartial) {
    // Доля — от стоимости товаров, а не от полученных денег: при скидке на весь
    // чек или долге денег меньше, и вернулось бы больше, чем продано.
    const origTotal =
      originalReceipt.Items.reduce((s, i) => s + i.Price - (i.Discount ?? 0), 0) ||
      originalReceipt.ReceivedCash + originalReceipt.ReceivedCard
    const ratio = origTotal > 0 ? Math.min(1, refundItemsTotal / origTotal) : 0
    await tryUnconsumeProportional(original, refundDbId, fiscal.FiscalSign, ratio)
  } else {
    await tryUnconsume(original, refundDbId, fiscal.FiscalSign)
  }

  // 8. Печать на термопринтер. Возврат «Автоввода» печатает Pospoint.
  const printedByPospoint = isPrintedByPospoint(requestJson) || isPospointSign(fiscal.FiscalSign)
  if (!opts.silent && !printedByPospoint) {
    await maybePrintRefundReceipt(
      original,
      originalReceipt,
      fiscal,
      refundCash,
      refundCard,
      false,
      refundItems,
      isPartial,
    )
  }

  return {
    fiscal,
    refundDbId,
    ...(printedByPospoint ? { printedByPospoint: true } : {}),
    ...(warning ? { warning } : {}),
  }
}

/**
 * Что и на какие суммы возвращаем: все позиции или выбранные, деньги — как
 * указал кассир или в пропорции оплаты продажи. Бросает понятные ошибки на
 * повторный/лишний возврат и на расхождение суммы с позициями.
 */
function planRefund(
  opts: ProcessRefundOptions,
  originalReceipt: JsonRpcReceipt,
  previousRefunds: FiscalRefundRow[],
): RefundPlan {
  // 3. Определяем режим: full или partial.
  const isPartial = !!(opts.selectedItems && opts.selectedItems.length > 0)

  // 4. Считаем какие qty уже были возвращены (для каждого originalItemIndex).
  // Используется и для проверки over-refund в partial-режиме, и для блокировки
  // full-refund если есть partial'ы (часть уже вернули).
  const alreadyRefundedByIndex = new Map<number, number>()
  for (const r of previousRefunds) {
    if (!r.refunded_items_snapshot) continue
    try {
      const snap = JSON.parse(r.refunded_items_snapshot) as Array<{
        originalItemIndex: number
        qtyMilli: number
      }>
      for (const s of snap) {
        alreadyRefundedByIndex.set(
          s.originalItemIndex,
          (alreadyRefundedByIndex.get(s.originalItemIndex) ?? 0) + s.qtyMilli,
        )
      }
    } catch {
      // битый snapshot — пропускаем, пусть refund разрешится
    }
  }

  // 5. В full-режиме НЕЛЬЗЯ если уже был partial — иначе двойной refund на
  // ту же часть. Кассир должен через partial довозвращать остаток.
  if (!isPartial && previousRefunds.length > 0) {
    throw new Error(
      `На этот чек уже был частичный возврат (${previousRefunds.length} шт). ` +
        `Полный возврат невозможен — оформите частичный на остаток через ` +
        `«Частичный возврат» с qty оставшегося.`,
    )
  }

  // 6. Билдим refund Items[] (либо все, либо selected).
  const { refundItems, snapshotEntries, refundItemsTotal } = isPartial
    ? buildPartialRefundItems(originalReceipt.Items, opts.selectedItems!, alreadyRefundedByIndex)
    : buildFullRefundItems(originalReceipt.Items)

  // 7. Определяем суммы возврата по каналам оплаты.
  // - При full: по дефолту = как было оплачено (cash/card 1:1 с оригиналом).
  // - При partial: пропорционально refundItemsTotal / originalTotal.
  //   Если кассир явно передал refundCashTiyin/CardTiyin — используем их (override).
  let refundCash: number
  let refundCard: number
  let refundQr: number
  if (opts.refundCashTiyin !== undefined || opts.refundCardTiyin !== undefined) {
    // Явный override от UI.
    refundCash = opts.refundCashTiyin ?? 0
    refundCard = opts.refundCardTiyin ?? 0
    refundQr = opts.refundQrTiyin ?? 0
  } else if (isPartial) {
    // Пропорциональный split: refundCash = origCash * (refundTotal / origTotal).
    const origTotal = originalReceipt.ReceivedCash + originalReceipt.ReceivedCard
    if (origTotal <= 0) {
      refundCash = refundItemsTotal
      refundCard = 0
      refundQr = 0
    } else {
      const ratio = refundItemsTotal / origTotal
      refundCash = Math.round(originalReceipt.ReceivedCash * ratio)
      // Корректировка чтобы cash + card = refundItemsTotal ровно (избегаем
      // off-by-1 из округления).
      refundCard = refundItemsTotal - refundCash
      refundQr = 0
    }
  } else {
    // Full refund без override — берём суммы оригинала как есть.
    refundCash = originalReceipt.ReceivedCash
    refundCard = originalReceipt.ReceivedCard
    refundQr = 0
  }

  const refundTotal = refundCash + refundCard + refundQr
  if (refundTotal <= 0) {
    throw new Error('Сумма возврата = 0. Укажите какую сумму и каким способом возвращаем.')
  }

  // 8. Sanity-check: refundTotal должен совпадать с items total ± 100 сум
  // (EPOS tolerance 10000 тийинов). Иначе Communicator вернёт "math error".
  const itemsVsAmountDiff = Math.abs(refundTotal - refundItemsTotal)
  if (itemsVsAmountDiff > 10000) {
    throw new Error(
      `Сумма возврата ${tiyinFmt(refundTotal)} не совпадает с суммой позиций ` +
        `${tiyinFmt(refundItemsTotal)} (разница ${tiyinFmt(itemsVsAmountDiff)} > 100 сум). ` +
        `Скорректируйте Наличные/Карту чтобы итог равнялся сумме выбранных товаров.`,
    )
  }

  return { isPartial, refundItems, snapshotEntries, refundItemsTotal, refundCash, refundCard, refundQr }
}

// ── FiscalDriveService — возврат ──────────────────────────────────────────────

/**
 * Отправить возврат через FiscalDriveService (двухшаговый GetTXID→RegisterTXID,
 * Operation=1). Конвертирует JsonRpcItem[] → FiscalDriveItem[] на лету.
 */
async function sendRefundFiscalDrive(
  original: OriginalContext,
  refundItems: JsonRpcItem[],
  refundCash: number,
  refundCard: number,
): Promise<{ fiscal: FiscalReceiptInfo; requestJson: string }> {
  const baseUrl =
    (await getSetting(SettingKey.FiscalDriveBaseUrl)) ?? 'http://localhost:3449'
  const factoryId = await getSetting(SettingKey.FiscalDriveFactoryId)
  if (!factoryId) {
    throw new Error(
      'FiscalDriveService: FactoryID не задан. ' +
        'Откройте Настройки → «FactoryID фискального модуля».',
    )
  }

  const items: FiscalDriveItem[] = refundItems.map((it) => ({
    Name: it.Name,
    Barcode: it.Barcode ?? '0',
    SPIC: it.spic,
    Units: OKEI_PIECE_DEFAULT,
    PackageCode: it.packageCode || '',
    OwnerType: (it.OwnerType ?? 0) as 0 | 1 | 2,
    Amount: it.Amount,
    Price: it.Price,
    Discount: it.Discount ?? 0,
    Other: 0,
    VATPercent: it.VATPercent ?? 0,
    VAT: it.VAT ?? 0,
  }))

  const refundInfo: FiscalDriveRefundInfo = {
    TerminalID: original.fr.terminal_id,
    // ReceiptSeq: docs FDS ожидают uint64 (число). Парсим из строки БД.
    ReceiptSeq: parseInt(original.fr.receipt_seq, 10) || original.fr.receipt_seq,
    DateTime: toRefundDateTime(original.fr.fiscal_datetime),
    FiscalSign: original.fr.fiscal_sign,
  }

  // Тип карты оригинального чека → ExtraInfo.CardType, тот же приём что и
  // в EPOS-ветке processRefund и в fiscalizeFiscalDrive для продажи.
  // Только когда в возврате реально есть карточная часть.
  const cardKind = original.fr.card_kind
  const cardTypeMap: Record<'fiz' | 'corp', 1 | 2> = { corp: 1, fiz: 2 }
  const extraInfo =
    refundCard > 0 && cardKind ? { CardType: cardTypeMap[cardKind] } : undefined

  const receipt: FiscalDriveReceipt = {
    Time: formatGoTime(new Date()),
    ReceivedCash: refundCash,
    ReceivedCard: refundCard,
    Type: 0,
    Operation: 1, // возврат
    Items: items,
    RefundInfo: refundInfo,
    ExtraInfo: extraInfo,
  }

  const requestJson = JSON.stringify({ factoryId, receipt })

  await log.info('refund', 'Отправляю FDS GetTXID (возврат)', {
    baseUrl,
    factoryId,
    refundInfo,
    refundCash,
    refundCard,
    itemsCount: items.length,
  })

  const client = new FiscalDriveClient({ baseUrl })
  let txid: number
  try {
    txid = await client.getReceiptTXID(factoryId, receipt)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await log.error('refund', `FDS GetTXID (возврат) ошибка: ${msg}`, {
      factoryId, receipt,
    })
    throw e
  }

  await log.info('refund', `FDS GetTXID (возврат) OK, TXID=${txid}`)

  let answer
  try {
    answer = await client.registerReceiptTXID(factoryId, txid)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await log.error('refund', `FDS RegisterTXID (возврат, TXID=${txid}) ошибка: ${msg}`)
    throw e
  }

  return { fiscal: mapFdsFiscalAnswer(answer), requestJson }
}

// ── Helpers ────────────────────────────────────────────────────────

/** Формат тийинов как «1 670 000 сум» — для error message'ов. */
export function tiyinFmt(t: number): string {
  return `${(t / 100).toLocaleString('ru-RU')} сум`
}

/**
 * Snapshot одной возвращённой позиции — пишется в `refunded_items_snapshot`.
 * Используется processRefund при следующих partial refund'ах для расчёта
 * cumulative qty и проверки over-refund.
 */
export interface RefundSnapshotEntry {
  originalItemIndex: number
  qtyMilli: number
  refundTiyin: number
}

/**
 * Полный refund: возвращаем ВСЕ позиции оригинала «как есть».
 * Items идентичны тому что было отправлено при sale, ОФД сверяет 1-к-1.
 */
export function buildFullRefundItems(originalItems: JsonRpcItem[]): {
  refundItems: JsonRpcItem[]
  snapshotEntries: RefundSnapshotEntry[]
  refundItemsTotal: number
} {
  const refundItems = [...originalItems]
  const refundItemsTotal = refundItems.reduce(
    (s, it) => s + (it.Price - (it.Discount ?? 0)),
    0,
  )
  // snapshot для full не нужен (refunded_items_snapshot будет null), но
  // вернём пустой массив для единообразия типа.
  return { refundItems, snapshotEntries: [], refundItemsTotal }
}

/**
 * Частичный refund: пересчитываем Items[] так чтобы Amount был = выбранному
 * qtyMilli, Price/VAT — пропорционально (qtyMilli / originalAmount).
 *
 * Проверки:
 *   - originalItemIndex существует в оригинале
 *   - qtyMilli > 0 и ≤ (originalAmount − alreadyRefunded[index])
 *   - Если over-refund → throw с понятным сообщением для UI
 *
 * Получаемые items идут в EPOS как refund Items[]. Сумма по items =
 * Σ(Price - Discount) за все выбранные позиции с пересчитанным qty.
 */
export function buildPartialRefundItems(
  originalItems: JsonRpcItem[],
  selected: PartialRefundItem[],
  alreadyRefunded: Map<number, number>,
): {
  refundItems: JsonRpcItem[]
  snapshotEntries: RefundSnapshotEntry[]
  refundItemsTotal: number
} {
  // ШАГ 1: суммируем qty по originalItemIndex (если кассир дважды передал
  // один index — складываем). Защита от over-refund через дубликаты.
  const aggregatedByIndex = new Map<number, number>()
  for (const sel of selected) {
    if (sel.qtyMilli <= 0) continue
    aggregatedByIndex.set(
      sel.originalItemIndex,
      (aggregatedByIndex.get(sel.originalItemIndex) ?? 0) + sel.qtyMilli,
    )
  }

  const refundItems: JsonRpcItem[] = []
  const snapshotEntries: RefundSnapshotEntry[] = []
  let refundItemsTotal = 0

  // ШАГ 2: проверяем и строим. Идём по aggregated map отсортированную по
  // index чтобы порядок refund Items[] был детерминированным (тесты).
  const sortedIndices = [...aggregatedByIndex.keys()].sort((a, b) => a - b)
  for (const originalItemIndex of sortedIndices) {
    const qtyMilli = aggregatedByIndex.get(originalItemIndex)!
    const orig = originalItems[originalItemIndex]
    if (!orig) {
      throw new Error(
        `Позиция #${originalItemIndex + 1} не найдена в оригинальном чеке.`,
      )
    }
    const origAmount = orig.Amount
    const alreadyForThis = alreadyRefunded.get(originalItemIndex) ?? 0
    const remainingForThis = origAmount - alreadyForThis
    if (qtyMilli > remainingForThis) {
      const qtyShtuk = (qtyMilli / 1000).toFixed(3).replace(/\.?0+$/, '')
      const remShtuk = (remainingForThis / 1000).toFixed(3).replace(/\.?0+$/, '')
      throw new Error(
        `«${orig.Name}» — пытаетесь вернуть ${qtyShtuk} шт, ` +
          `но осталось доступно для возврата ${remShtuk} шт. Уменьшите qty.`,
      )
    }

    // Пропорциональный пересчёт Price/Discount/VAT для нового qty.
    const ratio = qtyMilli / origAmount
    const newPrice = Math.round(orig.Price * ratio)
    const newDiscount = Math.round((orig.Discount ?? 0) * ratio)
    const newVat = Math.round((orig.VAT ?? 0) * ratio)

    refundItems.push({
      ...orig,
      Amount: qtyMilli,
      Price: newPrice,
      Discount: newDiscount,
      VAT: newVat,
    })
    const itemRefund = newPrice - newDiscount
    refundItemsTotal += itemRefund
    snapshotEntries.push({
      originalItemIndex,
      qtyMilli,
      refundTiyin: itemRefund,
    })
  }

  if (refundItems.length === 0) {
    throw new Error('Не выбрано ни одной позиции для возврата.')
  }
  return { refundItems, snapshotEntries, refundItemsTotal }
}


/**
 * Нормализовать дату оригинала к строгому 14-значному YYYYMMDDHHMMSS
 * (формат refundInfo.dateTime по universal-communicator.md стр.111).
 *
 * `fiscal_receipts.fiscal_datetime` хранится «как вернул Communicator»:
 *   - «20260516095418»          (уже 14 цифр)        → как есть
 *   - «2026-05-16 09:54:18»     (Go-style, пробел)   → убрать разделители
 *   - «2026-05-16T09:54:18.000Z»(ISO с мс)           → цифры, первые 14
 *
 * Стратегия: выкинуть ВСЕ нецифры и взять первые 14. Это корректно для
 * всех трёх форматов и не делает timezone-математику (Communicator и так
 * отдаёт локальное время терминала Asia/Tashkent — пересчёт сломал бы).
 *
 * Бросает осмысленную ошибку если результат < 14 цифр (битый
 * `fiscal_datetime` в БД, повреждение данных). Без проверки refund уходил
 * бы в «бириктирилмаган» в soliq.uz — теперь fail-fast с понятной
 * причиной чтобы кассир не молча терял refund.
 */
function toRefundDateTime(raw: string | null | undefined): string {
  const result = (raw ?? '').replace(/\D/g, '').slice(0, 14)
  if (result.length !== 14) {
    throw new Error(
      `fiscal_datetime оригинала повреждён или пустой («${raw ?? ''}» → ` +
        `${result.length} цифр вместо 14). Refund не может быть привязан ` +
        `к оригинальному чеку в ОФД. Обратитесь в саппорт.`,
    )
  }
  return result
}

interface OriginalContext {
  fr: FiscalReceiptRow
  /** Имя позиции из ms_receipts (для печати — UI у нас в МС-имени). */
  msName: string | null
  /** match_items позиций оригинала (для /unconsume). */
  matchItems: Array<{ esf_item_id: number; quantity: number; server_item_id: number | null }>
}

async function loadOriginal(fiscalId: number): Promise<OriginalContext> {
  const db = await getDb()
  const frRows = await db.select<FiscalReceiptRow[]>(
    `SELECT * FROM fiscal_receipts WHERE id = $1 LIMIT 1`,
    [fiscalId],
  )
  const fr = frRows[0]
  if (!fr) {
    throw new Error(`Оригинальный фискальный чек id=${fiscalId} не найден`)
  }

  let msName: string | null = null
  if (fr.ms_receipt_id) {
    const ms = await getMsReceipt(fr.ms_receipt_id)
    msName = ms?.ms_name ?? null
  }

  // match_items с join к esf_items для server_item_id (нужно для /unconsume)
  let matchItems: OriginalContext['matchItems'] = []
  if (fr.match_id) {
    matchItems = await db.select<{
      esf_item_id: number
      quantity: number
      server_item_id: number | null
    }[]>(
      `SELECT mi.esf_item_id, mi.quantity, ei.server_item_id
         FROM match_items mi
         JOIN esf_items ei ON ei.id = mi.esf_item_id
        WHERE mi.match_id = $1`,
      [fr.match_id],
    )
  }

  return { fr, msName, matchItems }
}

function parseRequest(requestJson: string): JsonRpcReceipt {
  try {
    const parsed = JSON.parse(requestJson) as Record<string, unknown>

    // EPOS JSON-RPC format: { jsonrpc, method, params: { Receipt: {...} } }
    const eposReceipt = (parsed.params as { Receipt?: JsonRpcReceipt } | undefined)?.Receipt
    if (eposReceipt) return eposReceipt

    // FDS format: { factoryId, receipt: { Items, ReceivedCash, ... } }
    // Конвертируем FiscalDriveItem[] → JsonRpcItem[] чтобы единый код дальше
    // работал без изменений (buildFullRefundItems, buildPartialRefundItems).
    const fdsReceipt = parsed.receipt as {
      Time: string
      ReceivedCash: number
      ReceivedCard: number
      Items: Array<{
        Name: string; SPIC: string; Amount: number; Price: number
        Discount: number; VAT: number; VATPercent: number
        Barcode: string; PackageCode: string; OwnerType: number
      }>
    } | undefined
    if (fdsReceipt?.Items) {
      return {
        Time: fdsReceipt.Time,
        ReceivedCash: fdsReceipt.ReceivedCash,
        ReceivedCard: fdsReceipt.ReceivedCard,
        Items: fdsReceipt.Items.map((it) => ({
          Name: it.Name,
          spic: it.SPIC,
          Amount: it.Amount,
          Price: it.Price,
          Discount: it.Discount,
          VAT: it.VAT,
          VATPercent: it.VATPercent,
          Barcode: it.Barcode,
          packageCode: it.PackageCode,
          OwnerType: it.OwnerType as 0 | 1 | 2,
          Other: 0,
        })),
      }
    }

    throw new Error('В request_json нет params.Receipt (EPOS) и нет receipt.Items (FDS)')
  } catch (e) {
    throw new Error(
      `Не удалось распарсить request_json оригинала: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
}

/**
 * Пропорциональный unconsume для **частичного** refund.
 *
 * Math: ratio = refund_total / original_total. Для каждого match_item
 * возвращаем `round(match_qty * ratio)` штук обратно в server pool.
 *
 * ⚠️ Это **приблизительная** оценка — matcher мог собрать один EPOS-item
 * из нескольких esf_items с разной ценой. Точное соответствие originalItem
 * → match_items потребовало бы доп. поля в match_items (Phase 3).
 *
 * Для типичных кейсов (1 EPOS-item = 1 esf_item) — корректно. Для
 * holistic-чеков с переподбором — погрешность в пределах N×ratio штук.
 * Кладовщик при инвентаризации увидит расхождение и скорректирует.
 */
async function tryUnconsumeProportional(
  original: OriginalContext,
  refundDbId: number,
  refundFiscalSign: string,
  ratio: number,
): Promise<void> {
  if (ratio <= 0) {
    await log.info(
      'refund',
      `partial unconsume пропущен (ratio=${ratio.toFixed(4)} <= 0)`,
    )
    return
  }
  if (original.matchItems.length === 0) {
    await log.info('refund', 'partial unconsume: match_items пуст')
    return
  }
  const scaledItems = original.matchItems
    .filter((mi) => mi.server_item_id != null)
    .map((mi) => ({
      inv_item_id: mi.server_item_id!,
      // Округляем до целого qty (1000 = 1 шт). Если < 1000 → 0, не отправляем.
      quantity: Math.round(mi.quantity * ratio),
    }))
    .filter((it) => it.quantity > 0)
  if (scaledItems.length === 0) {
    await log.info(
      'refund',
      `partial unconsume: после округления все qty стали 0 (ratio=${ratio.toFixed(4)})`,
    )
    return
  }

  // Логируем подробно для аудита (кладовщик может проверить).
  await log.info(
    'refund',
    `partial unconsume: ratio=${ratio.toFixed(4)}, ${scaledItems.length} items`,
    { items: scaledItems },
  )

  // Реюзаем общий код через создание псевдо-original с уже отскейленным
  // matchItems. Хак — но избегает дубля логики error-handling.
  const scaledOriginal: OriginalContext = {
    ...original,
    matchItems: scaledItems.map((it) => ({
      esf_item_id: -1, // не используется в этой ветке tryUnconsume
      quantity: it.quantity,
      server_item_id: it.inv_item_id,
    })),
  }
  await tryUnconsume(scaledOriginal, refundDbId, refundFiscalSign)
}

/**
 * POST /unconsume на inventory сервер. Если endpoint вернул 404
 * (не задеплоен ещё) — кладём операцию в pending_confirms для retry.
 */
async function tryUnconsume(
  original: OriginalContext,
  refundDbId: number,
  refundFiscalSign: string,
): Promise<void> {
  if (original.matchItems.length === 0) {
    await log.info('refund', 'match_items пуст — /unconsume пропущен')
    return
  }
  const items = original.matchItems
    .filter((mi) => mi.server_item_id != null)
    .map((mi) => ({ inv_item_id: mi.server_item_id!, quantity: mi.quantity }))
  if (items.length === 0) {
    await log.warn(
      'refund',
      'У всех match_items нет server_item_id (legacy excel-импорт). Остатки на сервере не возвращены.',
    )
    return
  }

  const cfg = await loadInventoryConfig()
  if (!cfg) {
    await log.warn('refund', 'Inventory не сконфигурирован — /unconsume пропущен')
    await queueUnconsumePending(items, refundDbId, refundFiscalSign, 'inventory-not-configured')
    return
  }
  const client = await getInventoryClient()
  if (!client) {
    await queueUnconsumePending(items, refundDbId, refundFiscalSign, 'inventory-client-null')
    return
  }

  try {
    const resp = await client.unconsume({
      items,
      refund_fiscal_sign: refundFiscalSign,
      idempotency_key: `refund-${refundDbId}`,
    })
    if (resp.ok) {
      await log.info('refund', `/unconsume OK — ${items.length} позиций возвращено в пул`)
      return
    }
    // ok=false но без throw — типа ALREADY_UNCONSUMED (тоже OK с точки зрения идемпотентности).
    await log.warn('refund', `/unconsume вернул code=${resp.code}`, resp)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // Если 404 (endpoint не задеплоен) — кладём в pending, retry на старте app.
    const isNotFound = msg.includes('404') || (e as { status?: number }).status === 404
    if (isNotFound) {
      await log.warn(
        'refund',
        '/unconsume endpoint не задеплоен на сервере. Положил в pending для retry.',
      )
      await queueUnconsumePending(items, refundDbId, refundFiscalSign, 'endpoint-not-deployed')
    } else {
      await log.error('refund', `/unconsume threw: ${msg}`)
      await queueUnconsumePending(items, refundDbId, refundFiscalSign, msg)
    }
  }
}

/**
 * Положить операцию unconsume в inv_pending_confirms.
 * Используется когда сервер недоступен или endpoint ещё не задеплоен.
 *
 * NB: текущая схема inv_pending_confirms заточена под reservation_id,
 * но мы переиспользуем op_type='unconsume' добавленный миграцией 008.
 * В качестве «reservation_id» пишем синтетический ключ — для уникальности.
 */
async function queueUnconsumePending(
  items: Array<{ inv_item_id: number; quantity: number }>,
  refundDbId: number,
  refundFiscalSign: string,
  reason: string,
): Promise<void> {
  const db = await getDb()
  const ts = now()
  // Один INSERT на каждую позицию — так проще обрабатывать retry.
  for (const it of items) {
    const syntheticKey = `unconsume-${refundDbId}-${it.inv_item_id}`
    try {
      await db.execute(
        `INSERT OR IGNORE INTO inv_pending_confirms
           (reservation_id, ms_receipt_id, fiscal_sign, status, attempts,
            last_error, created_at, updated_at, op_type)
         VALUES ($1, $2, $3, 'fiscal-ok', 0, $4, $5, $5, 'unconsume')`,
        [syntheticKey, `refund-${refundDbId}`, refundFiscalSign, reason, ts],
      )
    } catch (e) {
      await log.warn(
        'refund',
        `Не удалось записать unconsume в pending: ${e instanceof Error ? e.message : String(e)}`,
        { item: it },
      )
    }
  }
}

/** Печать refund-чека на термопринтер (с шапкой «ВОЗВРАТ»). */
async function maybePrintRefundReceipt(
  original: OriginalContext,
  originalReceipt: JsonRpcReceipt,
  fiscal: FiscalReceiptInfo,
  refundCash: number,
  refundCard: number,
  isTest: boolean,
  /**
   * Items[] которые УШЛИ в ОФД как refund (для full = все из оригинала,
   * для partial = только выбранные с пересчитанным qty). На печать кассиру
   * показываем именно их — то что физически возвращается клиенту.
   */
  refundItemsForPrint?: JsonRpcItem[],
  /** true → шапка «ЧАСТИЧНЫЙ ВОЗВРАТ» вместо «ВОЗВРАТ ТОВАРА». */
  isPartial: boolean = false,
): Promise<void> {
  try {
    const enabled = (await getSetting(SettingKey.PrinterAutoPrint)) === 'true'
    if (!enabled) {
      await log.info('refund', 'Печать пропущена: авто-печать выключена в Настройках')
      return
    }
    const printerName = await getSetting(SettingKey.PrinterName)
    if (!printerName) {
      await log.warn('refund', 'Печать пропущена: принтер не выбран')
      return
    }

    const data = await buildRefundReceiptData(
      original,
      originalReceipt,
      fiscal,
      refundCash,
      refundCard,
      isTest,
      refundItemsForPrint,
      isPartial,
    )
    const jobId = await printFiscalReceipt(printerName, data)
    await log.info('refund', `Refund-чек отправлен на печать (job #${jobId})`, {
      printer: printerName,
      isTest,
    })
  } catch (err) {
    // Печать не должна валить refund — фискальный refund уже в ОФД.
    await log.error('refund', 'Ошибка печати refund-чека', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function buildRefundReceiptData(
  original: OriginalContext,
  originalReceipt: JsonRpcReceipt,
  fiscal: FiscalReceiptInfo,
  refundCash: number,
  refundCard: number,
  isTest: boolean,
  refundItemsForPrint?: JsonRpcItem[],
  isPartial: boolean = false,
): Promise<ReceiptData> {
  const [name, address, phone, inn] = await Promise.all([
    getSetting(SettingKey.CompanyName),
    getSetting(SettingKey.CompanyAddress),
    getSetting(SettingKey.CompanyPhone),
    getSetting(SettingKey.CompanyInn),
  ])
  const cashier = (await getSetting(SettingKey.MoyskladEmployeeName)) ?? ''

  // Если переданы refundItemsForPrint (partial mode) — печатаем их.
  // Иначе fallback на originalReceipt.Items (full mode / legacy callers).
  const itemsSource: JsonRpcItem[] = refundItemsForPrint ?? originalReceipt.Items

  const items: ReceiptItem[] = itemsSource.map((it: JsonRpcItem) => ({
    name: it.Name,
    class_code: it.spic,
    qty_str: formatQtyForPrint(it.Amount),
    price_str: formatTiyinForPrint(it.Price),
    discount_str: it.Discount > 0 ? formatTiyinForPrint(it.Discount) : '',
    vat_str: formatTiyinForPrint(it.VAT),
    vat_percent: it.VATPercent ?? 0,
  }))

  const totalTiyin = itemsSource.reduce(
    (s, it) => s + it.Price - it.Discount,
    0,
  )
  const totalVatTiyin = itemsSource.reduce((s, it) => s + it.VAT, 0)

  // Для partial префиксом «ЧАСТИЧНО» в reference — кассиру видно из шапки
  // что это не полный возврат, без изменения Rust-кода printer.rs.
  const refRefPrefix = isPartial ? 'ЧАСТИЧНО · ' : ''
  return {
    is_copy: false,
    is_test: isTest,
    is_refund: true,
    original_receipt_ref: `${refRefPrefix}${original.fr.receipt_seq} от ${formatPrintDate(original.fr.fiscal_datetime)}`,
    company: {
      name: name || '',
      address: address || '',
      phone: phone || '',
      inn: inn || '',
    },
    receipt_seq: fiscal.ReceiptSeq,
    date_str: formatPrintDate(fiscal.DateTime),
    items,
    total_str: formatTiyinForPrint(totalTiyin),
    total_vat_str: formatTiyinForPrint(totalVatTiyin),
    cash_str: formatTiyinForPrint(refundCash),
    card_str: formatTiyinForPrint(refundCard),
    // Тип карты для печати — берём из оригинального чека (был выбран кассиром
    // при первичной фискализации). Печатается только если в refund реально
    // есть карточная часть (refundCard > 0) и оригинал имел сохранённый тип.
    // Для legacy-чеков до миграции 009 card_kind=null → строка не печатается.
    karta_turi: refundCard > 0 ? (original.fr.card_kind ?? '') : '',
    cashier,
    terminal_id: fiscal.TerminalID,
    fiscal_sign: fiscal.FiscalSign,
    virtual_kassa: fiscal.DateTime,
    qr_url: fiscal.QRCodeURL,
  }
}

function formatTestDateTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  )
}

/**
 * Helper для UI: дать дефолтные суммы возврата = как было оплачено в оригинале.
 *
 * Используется в Refund.tsx чтобы при открытии страницы поля cash/card
 * сразу заполнились правильными значениями.
 */
export async function getDefaultRefundAmounts(
  originalFiscalId: number,
): Promise<{ cash: number; card: number; qr: number }> {
  // Если refund уже есть на этот fiscal_receipts.id — берём ровно его суммы
  // (но в UI всё равно поля будут disabled — повторный refund невозможен).
  // Не глотаем ошибки молча: при БД-locked логируем, чтобы знать о проблеме.
  // Возвращаем null — это безопасный fallback (поля заполнятся из ms_receipt
  // ниже). Безопасность гарантирует processRefund — там check без .catch.
  let refund = null
  try {
    refund = await getRefundByOriginalFiscalId(originalFiscalId)
  } catch (e) {
    await log
      .warn(
        'refund',
        `getRefundByOriginalFiscalId упал в getDefaultRefundAmounts: ` +
          (e instanceof Error ? e.message : String(e)),
        { originalFiscalId },
      )
      .catch(() => {})
  }
  // Только для ПОЛНОГО возврата: после частичного следующий частичный
  // делится по оплате продажи, а не по суммам прошлого возврата.
  if (refund && refund.is_partial === 0) {
    return {
      cash: refund.refund_cash_tiyin,
      card: refund.refund_card_tiyin,
      qr: refund.refund_qr_tiyin,
    }
  }
  const db = await getDb()
  const rows = await db.select<{ request_json: string }[]>(
    `SELECT request_json FROM fiscal_receipts WHERE id = $1 LIMIT 1`,
    [originalFiscalId],
  )
  if (!rows[0]) return { cash: 0, card: 0, qr: 0 }
  try {
    const receipt = parseRequest(rows[0].request_json)
    return { cash: receipt.ReceivedCash, card: receipt.ReceivedCard, qr: 0 }
  } catch {
    return { cash: 0, card: 0, qr: 0 }
  }
}
