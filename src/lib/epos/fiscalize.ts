import {
  createMatch,
  getFiscalReceiptByMsId,
  getFiscalReceiptBySign,
  insertFiscalReceipt,
  setMsReceiptStatus,
  upsertMsReceipt,
  getSetting,
  SettingKey,
} from '@/lib/db'
import { log } from '@/lib/log'
import type { BuildMatchResult, HolisticLine, MatchCandidate } from '@/lib/matcher/types'

/**
 * Унифицированный список «фискальных строк» из BuildMatchResult.
 *
 * - mode='classic'  → flat MatchCandidate'ы из всех positions
 * - mode='holistic' → holistic.lines напрямую
 *
 * Это позволяет коду фискализации/печати/реserve не знать про режим:
 * структура MatchCandidate и HolisticLine идентична (esfItem, quantity,
 * priceTiyin, discountTiyin, vatTiyin).
 */
type FiscalLine = MatchCandidate | HolisticLine

function getEffectiveLines(build: BuildMatchResult): FiscalLine[] {
  if (build.mode === 'holistic' && build.holistic) {
    return build.holistic.lines
  }
  return build.positions.flatMap((pm) => pm.candidates)
}

/**
 * План чека, каким его оформил кассир в Pospoint («Автоввод»): убранные строки
 * исчезают, у остальных — его количество и сумма. Товаров, которые он добавил
 * сам, здесь нет: в нашем справочнике их не найти, о них пишет keepIssued.
 */
function linesAsIssued(lines: FiscalLine[], actual: PreActual | undefined): FiscalLine[] {
  if (!actual?.itemsChanged) return lines
  return actual.lines.flatMap((a) => {
    const line = lines[a.index]
    if (!line) return []
    const pct = line.esfItem.vat_percent
    return [
      {
        ...line,
        quantity: a.amount,
        priceTiyin: a.gross,
        discountTiyin: a.discount,
        vatTiyin: pct > 0 ? Math.round(((a.gross - a.discount) * pct) / (100 + pct)) : 0,
      },
    ]
  })
}

/** С прихода уходит то же самое количество — резерв можно не менять. */
function sameStock(a: FiscalLine[], b: FiscalLine[]): boolean {
  const sum = (lines: FiscalLine[]) => {
    const by = new Map<number, number>()
    for (const l of lines) by.set(l.esfItem.id, (by.get(l.esfItem.id) ?? 0) + l.quantity)
    return by
  }
  const x = sum(a)
  const y = sum(b)
  return x.size === y.size && [...x].every(([id, q]) => y.get(id) === q)
}

/** Подбор с суммой того, что оформлено на деле, — её пишем в matches. */
function buildAsIssued(build: BuildMatchResult, lines: FiscalLine[]): BuildMatchResult {
  const total = lines.reduce((s, c) => s + c.priceTiyin - c.discountTiyin, 0)
  return {
    ...build,
    matchedTotalTiyin: total,
    totalDiffTiyin: build.totalDiffTiyin + total - build.matchedTotalTiyin,
  }
}

/** Строка для ленты — из плана или из того, что реально ушло в ОФД. */
export interface PrintLine {
  name: string
  classCode: string
  /** Тысячные. */
  quantity: number
  priceTiyin: number
  discountTiyin: number
  vatTiyin: number
  vatPercent: number
}

function printLinesOfBuild(build: BuildMatchResult): PrintLine[] {
  return getEffectiveLines(build).map((c) => ({
    name: c.esfItem.name,
    classCode: c.esfItem.class_code,
    quantity: c.quantity,
    priceTiyin: c.priceTiyin,
    discountTiyin: c.discountTiyin,
    vatTiyin: c.vatTiyin,
    vatPercent: c.esfItem.vat_percent,
  }))
}

function printLinesOfStored(items: StoredReceiptItem[]): PrintLine[] {
  return items.map((i) => ({
    name: i.Name,
    classCode: i.SPIC,
    quantity: i.Amount,
    priceTiyin: i.Price,
    discountTiyin: i.Discount,
    vatTiyin: i.VAT,
    vatPercent: i.VATPercent,
  }))
}

/** То, чем довести продажу Pospoint, если ответ пришёл не сразу (см. журнал попыток). */
interface PospointSaleSnapshot {
  build: BuildMatchResult
  /** ms_receipts.id, если чек открыт из документа МойСклад. */
  msReceiptId?: number
  receivedCash: number
  receivedCard: number
  cardKind?: 'fiz' | 'corp'
  excludePaymentTiyin: number
}

/** Что именно пытались пробить: товары, количество, суммы, оплата. */
function saleFingerprint(
  lines: FiscalLine[],
  receivedCash: number,
  receivedCard: number,
  cardKind: 'fiz' | 'corp' | undefined,
): string {
  return inputFingerprint({
    lines: lines.map((l) => [l.esfItem.id, l.quantity, l.priceTiyin, l.discountTiyin]),
    receivedCash,
    receivedCard,
    cardKind: cardKind ?? null,
  })
}
import {
  applyItemsUpdate,
  deletePendingByReservations,
  getInventoryClient,
  loadInventoryConfig,
  markFiscalOk,
  recordReserved,
  type ReservationInfo,
} from '@/lib/inventory'
import {
  formatPrintDate,
  formatQtyForPrint,
  formatTiyinForPrint,
  printFiscalReceipt,
  type ReceiptData,
} from '@/lib/printer'
import {
  JsonRpcEposClient,
  formatGoTime,
  type JsonRpcExtraInfo,
  type JsonRpcReceipt,
  type JsonRpcFiscalAnswer,
} from './jsonrpc-client'
import {
  FiscalDriveClient,
  FISCAL_DRIVE_DEFAULT_URL,
  isFdsSendAllFirstError,
  mapFdsFiscalAnswer,
  type FiscalDriveFiscalAnswer,
  type FiscalDriveItem,
  type FiscalDriveReceipt,
} from './fiscal-drive-client'
import { kickFdsSync, sendPendingToOfd, type PendingSendResult } from './fds-sync'
import {
  clearPendingAttempt,
  detectPospointScheme,
  findMarkedLines,
  fiscalizePospoint,
  getPendingAttempt,
  getPospointClient,
  inputFingerprint,
  isPospointShiftClosed,
  isPrintedByPospoint,
  mapPospointAnswer,
  PospointOutcomeUnknownError,
  resolvePendingAttempt,
  runPospointForeground,
  updatePendingAttempt,
  storedItemsOf,
  type StoredReceiptItem,
} from './pospoint'
import { displayFiscalSign, isPospointSign, pospointSignOf } from './pospoint-autoinput'
import { MarkCodesNeededError, marksComplete, withMarkCodes, type MarkCodes } from './marking'
import type { PreActual } from './pospoint-prereceipt'
import type { PospointScheme } from './pospoint-client'
import type { FiscalReceiptInfo } from './types'

export interface FiscalizeOptions {
  /** Использовать `fastSale` (без печати чека) — только для legacy /uzpos. */
  fast?: boolean
  staffName?: string
  clientTin?: string
  clientPinfl?: string
  cardType?: 1 | 2
  /**
   * Явные суммы оплаты в тийинах — «Чек по сумме», где кассир вводит их сам.
   * Если заданы, выигрывают у `payment`.
   */
  receivedCash?: number
  receivedCard?: number
  /**
   * Сколько покупатель заплатил наличными и картой — для чека по отгрузке.
   *
   * Берётся из связанных платежей отгрузки (см. `moysklad/demand-payment.ts`).
   * Здесь только доли: сумма чека — из подбора (после наценки, НДС и
   * округления), и делится она между наличными и картой в той же
   * пропорции. Так сумма позиций всегда равна сумме оплат.
   */
  payment?: { cashTiyin: number; cardTiyin: number }
  msReceiptId?: number
  /**
   * Тип банковской карты. Уходит В ОФД (в кабинете soliq это поле
   * «Банк картаси тури»: Корпоратив / Шахсий) и печатается на ленте.
   *
   * ⚠️ До 0.11.20 отправлялся только у FiscalDrive, а у EPOS Communicator
   * лишь печатался — из-за чего ОФД проставлял «Шахсий» ВСЕМ чекам, и
   * бухгалтер правил каждый корпоративный чек вручную в кабинете.
   *
   * - `'fiz'`  → лента: «Karta turi: Jismoniy shaxs»
   * - `'corp'` → лента: «Karta turi: Korporativ»
   * - `undefined` → строка не печатается
   *
   * Выбирается кассиром в Receipt.tsx через модалку перед фискализацией,
   * только когда есть карточная оплата (`receivedCard > 0`).
   */
  cardKind?: 'fiz' | 'corp'
  /**
   * Сколько из документа НЕ пробито (тийины): Click, Payme и неоплаченный
   * остаток отгрузки. На расчёт оплаты не влияет — только сохраняется в
   * `fiscal_receipts.excluded_payment_tiyin` для отчёта «что ушло мимо ОФД».
   */
  excludePaymentTiyin?: number
  /** Коды маркировки по строкам чека. Спрашивает у кассира сам fiscalize(). */
  markCodes?: MarkCodes
  /**
   * Без печати чека — когда фоновая проверка сохраняет чек Pospoint, который
   * пробит раньше, а покупатель давно ушёл.
   */
  silent?: boolean
}

export interface FiscalizeResult {
  fiscal: FiscalReceiptInfo
  fiscalReceiptDbId: number
  matchDbId: number | null
  /**
   * Сохранён чек ПРОШЛОЙ попытки этого документа (Pospoint успел его пробить),
   * а не текущий подбор — экран должен сказать об этом кассиру.
   */
  recoveredPrior?: boolean
  /** Чек оформлен и напечатан в Pospoint (схема «Автоввод»): нашей ленты нет. */
  printedByPospoint?: boolean
  /** Сказать кассиру: в Pospoint чек оформлен не так, как отправляла касса. */
  warning?: string
}

/**
 * Главная функция фискализации.
 *
 * Авто-определяет протокол по URL Communicator:
 *   • URL содержит `/rpc/api` → новый JSON-RPC 2.0 (Api.SendSaleReceipt)
 *   • иначе → legacy /uzpos (sale/fastSale)
 *
 * Все денежные значения и количество приходят уже в правильных единицах
 * (тийины и тысячные).
 */
export async function fiscalize(
  build: BuildMatchResult,
  opts: FiscalizeOptions = {},
): Promise<FiscalizeResult> {
  // Pospoint: операции с кассой строго по одной (двойной клик, фоновое
  // доведение). Другие бэкенды не трогаем — у Communicator нет таймаутов,
  // и зависший чек там не должен держать следующий.
  if ((await getSetting(SettingKey.FiscalBackend)) === 'pospoint') {
    // Коды маркировки спрашиваем, отпустив кассу: пока кассир сканирует, ничего
    // не зарезервировано и не отправлено, а проверка кода идёт через Pospoint.
    return withMarkCodes(opts.silent, (markCodes) =>
      runPospointForeground(() => fiscalizeImpl(build, markCodes ? { ...opts, markCodes } : opts)),
    )
  }
  return fiscalizeImpl(build, opts)
}

/**
 * Сохранить продажу Pospoint, которая пробита, но не сохранена: исход был
 * неизвестен, а кассир документ не повторил. Зовёт фоновая проверка. Чек
 * берётся из журнала (план и оплата той попытки), в ОФД ничего не уходит,
 * лента не печатается.
 */
export async function completePospointSale(payCheckNumber: string): Promise<FiscalizeResult | null> {
  // В тестовом режиме fiscalize ничего не сохраняет — настоящий чек так не довести.
  if ((await getSetting(SettingKey.TestMode)) === 'true') {
    throw new Error('Включён тестовый режим — сохранить пробитый чек нельзя. Выключите тестовый режим.')
  }
  const pending = await getPendingAttempt(payCheckNumber)
  const snap = pending?.kind === 'sale' ? (pending.snapshot as PospointSaleSnapshot | null) : null
  if (!snap?.build) return null
  return fiscalize(snap.build, {
    msReceiptId: snap.msReceiptId,
    receivedCash: snap.receivedCash,
    receivedCard: snap.receivedCard,
    cardKind: snap.cardKind,
    excludePaymentTiyin: snap.excludePaymentTiyin,
    silent: true,
  })
}

async function fiscalizeImpl(
  build: BuildMatchResult,
  opts: FiscalizeOptions,
): Promise<FiscalizeResult> {
  const eposUrl =
    (await getSetting(SettingKey.EposCommunicatorUrl)) ??
    'http://localhost:3448/rpc/api'
  // EposToken больше не используется (legacy /uzpos удалён). Для JSON-RPC
  // токен не нужен. Поле в Settings оставлено только для обратной
  // совместимости БД старых установок и UI его не показывает.

  let effectiveLines = getEffectiveLines(build)
  if (effectiveLines.length === 0) {
    throw new Error('Нечего отправлять в Communicator: пустой план')
  }

  // ── Defense-in-depth: уже фискализирован? ──────────────────────────
  // UI (Receipt.tsx) уже дизейблит кнопку, но если кассир обойдёт UI
  // (старая вкладка, гонка двойного клика) — здесь жёстко блокируем
  // ДО отправки в Communicator. Двойная фискализация = двойной чек в
  // ОФД + двойное списание остатков + дубль в ГНК.
  if (opts.msReceiptId) {
    const existing = await getFiscalReceiptByMsId(opts.msReceiptId).catch(
      () => null,
    )
    if (existing) {
      throw new AlreadyFiscalizedError(
        existing.fiscal_sign,
        existing.receipt_seq,
      )
    }
  }
  // matchedTotal — сумма к оплате (с учётом скидок если они применены).
  // = sum(priceTiyin - discountTiyin). Совпадает с rd.sum если включена
  // discountForExactSum и хватает запаса по себестоимости.
  // В holistic-режиме — это totalTiyin плана (по конструкции = receipt.sum).
  let matchedTotal = effectiveLines.reduce(
    (s, c) => s + c.priceTiyin - c.discountTiyin,
    0,
  )

  // Тип оплаты — из связанных платежей отгрузки (opts.payment), сумма — из
  // подбора (matchedTotal, после наценки+НДС+округления). Так чек в EPOS/ОФД
  // сходится: сумма позиций = сумма оплат. Явные суммы (opts.receivedCash /
  // receivedCard, «Чек по сумме») выигрывают.
  //
  // Без оплаты не пробиваем. Раньше пустая оплата молча превращалась в
  // «всё наличными» — для розницы это было почти всегда верно, а у
  // отгрузки без платежей так в ОФД ушёл бы выдуманный тип оплаты.
  const hasExplicit = opts.receivedCash != null || opts.receivedCard != null
  if (!hasExplicit && !opts.payment) {
    throw new Error('Не указана оплата чека: к отгрузке не привязаны платежи')
  }
  const auto = opts.payment ? splitPayment(opts.payment, matchedTotal) : null
  // Финальная страховка: в фискальные бэкенды НИКОГДА не должно уйти
  // отрицательное значение — FiscalDrive ждёт беззнаковое и отвергает чек
  // целиком, а EPOS может принять молча и записать в ОФД неверную оплату.
  // Клампим и авто-расчёт, и явное переопределение из UI.
  let receivedCash = Math.max(0, opts.receivedCash ?? auto?.receivedCash ?? 0)
  let receivedCard = Math.max(0, opts.receivedCard ?? auto?.receivedCard ?? 0)
  let cardKind = opts.cardKind
  let excludePayment = Math.max(0, opts.excludePaymentTiyin ?? 0)

  // ── Тестовый режим (сухой прогон) ────────────────────────────
  // UI отрабатывает «как будто» фискализация прошла, но в Communicator
  // ничего не уходит, остатки не списываются, fiscal_receipt не создаётся.
  // ПЕЧАТЬ всё равно идёт (если включена авто-печать) — иначе тестовый
  // режим бесполезен для проверки шаблона чека и реквизитов. На ленте
  // вместо «Asli» будет «ТЕСТ — НЕ ФИСКАЛЬНЫЙ ЧЕК», подвал тоже
  // переключается на пометку «ничего не отправлено в ОФД».
  const testMode = (await getSetting(SettingKey.TestMode)) === 'true'
  if (testMode) {
    await log.info(
      'fiscalize',
      'ТЕСТОВЫЙ РЕЖИМ: пропускаю отправку в EPOS Communicator',
      {
        receipt: build.receipt.name,
        items: build.positions.length,
        matchedTotalTiyin: matchedTotal,
      },
    )
    const fakeFiscal: FiscalReceiptInfo = {
      TerminalID: 'TEST-MODE',
      ReceiptSeq: 'TEST',
      FiscalSign: `TEST-${Date.now()}`,
      QRCodeURL: 'тестовый режим: чек НЕ отправлен в ОФД',
      DateTime: formatTestDateTime(new Date()),
      AppletVersion: 'TEST',
    }
    // Печать всё равно отправляем — она не имеет побочных эффектов в ОФД.
    if (!opts.silent) {
      await maybePrintReceipt(
        build,
        fakeFiscal,
        receivedCash,
        receivedCard,
        false,
        true,
        cardKind,
      )
    }
    return { fiscal: fakeFiscal, fiscalReceiptDbId: 0, matchDbId: null }
  }

  // Бэкенд читаем сразу — от него зависят и защита от дубля, и pre-flight.
  const fiscalBackend = (await getSetting(SettingKey.FiscalBackend)) ?? 'epos'

  // ── Pospoint: прошлая попытка этого документа с неизвестным исходом ──
  // Номер документа (payCheckNumber) защищает от второго чека в ОФД, но
  // сохранить надо то, что РЕАЛЬНО пробито: если прошлая попытка нашлась в
  // Pospoint — берём её план и оплату из журнала, а не текущий подбор
  // (кассир мог пересобрать чек после сбоя).
  let pospointPayCheck = ''
  let pospointFp = ''
  let recovered:
    | { fiscal: FiscalReceiptInfo; requestJson: string; stored: StoredReceiptItem[]; warning?: string }
    | null = null
  // Резервы прошлой попытки, которые уже подтверждаются её чеком (упала
  // только запись в БД) — повтор подтверждает их же, а не резервирует заново.
  let priorReservations: ReservationInfo[] | null = null
  if (fiscalBackend !== 'pospoint' && build.receipt.id) {
    // Касса переключена с Pospoint, а по документу осталась попытка с
    // неизвестным исходом: он мог уже уйти в ОФД через Pospoint.
    const left = await getPendingAttempt(build.receipt.id).catch(() => null)
    if (left) {
      throw new Error(
        'По этому документу осталась попытка Pospoint с неизвестным исходом — он мог уже уйти в ОФД. ' +
          'Верните кассу на Pospoint и разберите попытку (Настройки → Pospoint) или обратитесь к администратору.',
      )
    }
  }
  if (fiscalBackend === 'pospoint') {
    if (!build.receipt.id) {
      throw new Error('Pospoint: у чека нет номера документа — без него не защититься от двойного пробития')
    }
    pospointPayCheck = build.receipt.id
    pospointFp = saleFingerprint(effectiveLines, receivedCash, receivedCard, cardKind)
    const prior = await resolvePendingAttempt(pospointPayCheck, 'sale')
    if (prior.status === 'found') {
      const snap = prior.pending.snapshot as PospointSaleSnapshot
      await log.warn(
        'fiscalize',
        `Pospoint: прошлая попытка чека ${build.receipt.name} пробита — сохраняю её, новый чек не отправляю`,
        {
          payCheckNumber: pospointPayCheck,
          fiscalSign: prior.answer.fiscalSign,
          planChanged: prior.pending.inputFp !== pospointFp,
        },
      )
      const { actual } = prior.pending
      build = snap.build
      effectiveLines = linesAsIssued(getEffectiveLines(build), actual)
      if (actual?.itemsChanged) build = buildAsIssued(build, effectiveLines)
      matchedTotal = effectiveLines.reduce((s, c) => s + c.priceTiyin - c.discountTiyin, 0)
      receivedCash = actual?.cash ?? snap.receivedCash
      receivedCard = actual?.card ?? snap.receivedCard
      cardKind = snap.cardKind
      excludePayment = snap.excludePaymentTiyin
      recovered = {
        fiscal: mapPospointAnswer(prior.answer),
        requestJson: prior.pending.requestJson,
        stored: storedItemsOf(prior.pending.requestJson),
        ...(prior.pending.warning ? { warning: prior.pending.warning } : {}),
      }
      priorReservations = (prior.pending.reservations as ReservationInfo[] | undefined) ?? null
      // Уже сохранён (например, фоновой проверкой) — второй раз не пишем.
      const dup = await getFiscalReceiptBySign(recovered.fiscal.FiscalSign).catch(() => null)
      if (dup) {
        await clearPendingAttempt(pospointPayCheck)
        throw new AlreadyFiscalizedError(dup.fiscal_sign, dup.receipt_seq)
      }
    }
  }

  // Схему Pospoint узнаём до резерва: в «Автовводе» чек ждёт кассира до
  // получаса, и резерв должен это пережить. Там же нет и защиты от второго чека
  // под тем же номером — проверяем сами: у чека без признака ключ — его номер.
  let pospointScheme: PospointScheme | undefined
  if (pospointPayCheck && !recovered) {
    pospointScheme = await detectPospointScheme(await getPospointClient())
    const own = await withDbRetry(() => getFiscalReceiptBySign(pospointSignOf(pospointPayCheck)))
    if (own) throw new AlreadyFiscalizedError(own.fiscal_sign, own.receipt_seq)
  }

  // ── Жёсткий guard: ИКПУ обязателен на ВСЁМ пути ──
  // Без MXIK ОФД не начисляет покупателю кешбэк и ГНК штрафует магазин
  // на 1% от суммы (постановление ВМ-255 от 12.05.2022 п.20 ч.5).
  // E-POS Mobile API: `spic` (ИКПУ) — обязательное поле (ошибка E-013).
  //
  // package_code НЕ проверяем — он опциональный (epos-mobile-api.md стр.140
  // помечает packageCode ❌, E-014 только при НЕВЕРНОМ коде). Раньше guard
  // зря блокировал товары с валидным ИКПУ но без кода упаковки. Подтверждено
  // эмпирически: фискализация работала без package_code.
  // Применяется ДО любой работы с сервером (резерв, fiscalize) — иначе
  // потратим время и вернём резерв обратно при failure.
  // Уже пробитый (recovered) чек не проверяем: он в ОФД, его надо сохранить.
  const noIkpuItems: string[] = []
  for (const c of recovered ? [] : effectiveLines) {
    if (!c.esfItem.class_code || c.esfItem.class_code.trim() === '') {
      noIkpuItems.push(c.esfItem.name)
    }
  }
  if (noIkpuItems.length > 0) {
    throw new Error(
      `Нельзя фискализировать: у ${noIkpuItems.length} товаров отсутствует ИКПУ. ` +
        `Дозаполните в mytoolbox админке → Inventory → Приходы. ` +
        `Товары: ${noIkpuItems.slice(0, 3).join(', ')}` +
        (noIkpuItems.length > 3 ? ` и ещё ${noIkpuItems.length - 3}` : ''),
    )
  }

  // ── Маркированный товар без кода маркировки не продаём ──
  // Проверяем здесь, а не на экране: так запрет не обойти ни одним путём. До
  // резерва — пока кассир сканирует, остатки свободны.
  if (pospointPayCheck && !recovered) await requireMarkCodes(effectiveLines, opts.markCodes)

  // 1-2. Сохранить ms_receipt и match.
  const { msReceiptId, matchDbId: plannedMatchId } = await persistMatch(build, effectiveLines, opts)
  let matchDbId = plannedMatchId

  // ── Multi-shop: атомарная резервация на сервере ДО EPOS ──────────────
  // Если включён remote-режим (общий пул через mytoolbox), резервируем
  // все позиции на сервере. Это блокирует другие магазины от списания
  // тех же штук. Если 409 — кто-то опередил, кидаем ошибку для re-match.
  //
  // Pospoint при сбое разбирается долго (поиск чека, X-отчёт, отправка в
  // ОФД) — резерв держим 20 минут, а не 5, чтобы confirm не упёрся в
  // истёкший резерв. В схеме «Автоввод» чек оформляет кассир — 45 минут.
  //
  // Уже пробитый чек сохраняем при любом исходе резерва: он в ОФД, а
  // остатки админ поправит по 🚨 в логах.
  let reserveResult: { reservations: ReservationInfo[] } = { reservations: [] }
  if (priorReservations?.length) {
    reserveResult = { reservations: priorReservations }
  } else {
    try {
      reserveResult = await tryRemoteReserve(
        effectiveLines,
        build.receipt.id ?? msReceiptId.toString(),
        fiscalBackend === 'pospoint' ? (pospointScheme === 'auto' ? 2700 : 1200) : undefined,
      )
    } catch (e) {
      if (!recovered) throw e
      await reportStockNotTaken(recovered.fiscal.FiscalSign, effectiveLines, e)
    }
  }
  // ────────────────────────────────────────────────────────────────────

  await log.info('fiscalize', `Отправляю чек ${build.receipt.name} в EPOS`, {
    eposUrl,
    fiscalBackend,
    items: effectiveLines.length,
    mode: build.mode,
    total: matchedTotal,
    remoteReserved: reserveResult.reservations?.length ?? 0,
  })

  // 3. Pre-flight: версия Communicator в логи (только для epos бэкенда).
  // При fiscaldrive и pospoint пропускаем — стучаться на :3448 незачем,
  // это дало бы лишний warning в логах.
  let communicatorVersion: string | null = null
  if (fiscalBackend !== 'fiscaldrive' && fiscalBackend !== 'pospoint') {
    communicatorVersion = await getCommunicatorVersionCached(eposUrl)
  }

  // 4. Фискализация — выбираем бэкенд по настройке FiscalBackend:
  //   'epos'        → JSON-RPC на :3448/rpc/api (Api.SendSaleReceipt)
  //   'fiscaldrive' → REST на :3449 (GetTXID → RegisterTXID)
  //   'pospoint'    → Pospoint на :6461 (registerSaleFull)

  let fiscal: FiscalReceiptInfo
  let requestJson: string
  // Pospoint: строки ровно как ушли в ОФД (цена за единицу целыми сумами) —
  // их и печатаем.
  let printStored: StoredReceiptItem[] | null = null
  // Pospoint вернул уже пробитый раньше чек (14824 или поиск после сбоя).
  let sentRecovered = false
  let warning: string | undefined
  // «Автоввод»: кассир поменял состав чека в Pospoint.
  let changed: PreActual | undefined
  try {
    let result: {
      fiscal: FiscalReceiptInfo
      requestJson: string
      stored?: StoredReceiptItem[]
      recovered?: boolean
      paid?: { cash: number; card: number }
      warning?: string
      actual?: PreActual
    }
    if (recovered) {
      result = recovered
    } else if (fiscalBackend === 'fiscaldrive') {
      const fdsBaseUrl =
        (await getSetting(SettingKey.FiscalDriveBaseUrl)) ?? FISCAL_DRIVE_DEFAULT_URL
      const factoryId = await getSetting(SettingKey.FiscalDriveFactoryId)
      if (!factoryId) {
        throw new Error(
          'FiscalDriveService: FactoryID не задан. ' +
          'Откройте Настройки → «FactoryID фискального модуля» и введите серийник ФМ.',
        )
      }
      result = await fiscalizeFiscalDrive(
        fdsBaseUrl,
        factoryId,
        effectiveLines,
        receivedCash,
        receivedCard,
        cardKind,
      )
    } else if (fiscalBackend === 'pospoint') {
      // Номер документа защищает от двойного пробития: повтор под тем же
      // номером Pospoint не пробьёт, а вернёт 14824 — и мы заберём первый чек.
      const snapshot: PospointSaleSnapshot = {
        build,
        msReceiptId: opts.msReceiptId,
        receivedCash,
        receivedCard,
        cardKind,
        excludePaymentTiyin: excludePayment,
      }
      result = await fiscalizePospoint({
        lines: effectiveLines.map((l, i) => {
          const markCodes = opts.markCodes?.[i]
          return markCodes?.length ? { ...l, markCodes } : l
        }),
        receivedCash,
        receivedCard,
        cardKind,
        payCheckNumber: pospointPayCheck,
        inputFp: pospointFp,
        snapshot,
        scheme: pospointScheme,
      })
    } else {
      result = await fiscalizeJsonRpc(
        eposUrl,
        effectiveLines,
        receivedCash,
        receivedCard,
        cardKind,
      )
    }
    fiscal = result.fiscal
    requestJson = result.requestJson
    printStored = result.stored ?? null
    sentRecovered = !recovered && !!result.recovered
    // Кассир поменял оплату в Pospoint — дальше считаем, как оплачено на деле.
    if (result.paid) {
      receivedCash = result.paid.cash
      receivedCard = result.paid.card
    }
    warning = result.warning
    if (result.actual?.itemsChanged) changed = result.actual
  } catch (eposErr) {
    // Расширенный лог: всё что нужно понять «почему чек не пробился».
    // Сохраняется в БД, видно в Логах, можно прислать саппорту E-POS.
    const errMsg = eposErr instanceof Error ? eposErr.message : String(eposErr)
    const errStack = eposErr instanceof Error ? eposErr.stack : undefined
    const eposExtra = eposErr as { code?: number; data?: unknown }
    // Исход неизвестен — чек мог уйти в ОФД; попытка ждёт в журнале.
    const unknownOutcome = eposErr instanceof PospointOutcomeUnknownError
    await log.error(
      'fiscalize',
      unknownOutcome
        ? `Pospoint: неизвестно, пробит ли чек ${build.receipt.name} — повтор сначала проверит: ${errMsg}`
        : `❌ Чек НЕ пробился: ${errMsg}`,
      {
        eposUrl,
        communicatorVersion,
        jsonRpcCode: eposExtra.code,
        jsonRpcData: eposExtra.data,
        errorMessage: errMsg,
        errorStack: errStack,
        itemsCount: effectiveLines.length,
        matcherMode: build.mode,
        matchedTotalTiyin: matchedTotal,
        receivedCash,
        receivedCard,
        // Первые 3 товара с их ИКПУ — для проверки данных
        sampleItems: effectiveLines.slice(0, 3).map((c) => ({
          name: c.esfItem.name,
          class_code: c.esfItem.class_code,
          package_code: c.esfItem.package_code,
          vat_percent: c.esfItem.vat_percent,
          priceTiyin: c.priceTiyin,
        })),
      },
    )

    // EPOS не выдал FiscalSign — отпускаем резерв.
    await releaseRemote(reserveResult.reservations, 'epos-failed').catch(() => {})

    // Смена не открыта — Communicator вернул ERROR_ZREPORT_IS_NOT_OPEN
    // (jsonRpcCode 36909). Подменяем на типизированную ошибку, чтобы UI
    // показал понятное «откройте смену», а не сырой код.
    const dataStr =
      typeof eposExtra.data === 'string'
        ? eposExtra.data
        : JSON.stringify(eposExtra.data ?? '')
    if (isShiftClosedError(errMsg, dataStr, eposExtra.code) || isPospointShiftClosed(eposErr)) {
      throw new ShiftNotOpenError()
    }
    // Фискальная карта не отозвалась — см. isCardNotConnectedError.
    if (isCardNotConnectedError(errMsg, dataStr)) {
      throw new CardNotConnectedError()
    }
    throw eposErr
  }

  // Чек под этим номером пробит раньше и, возможно, уже сохранён (двойной
  // клик, повтор после сбоя записи без журнала) — второй раз не списываем
  // остатки и не пишем.
  if (sentRecovered) {
    const dup = await getFiscalReceiptBySign(fiscal.FiscalSign).catch(() => null)
    if (dup) {
      await releaseRemote(reserveResult.reservations, 'already-fiscalized').catch(() => {})
      await clearPendingAttempt(pospointPayCheck).catch(() => {})
      throw new AlreadyFiscalizedError(dup.fiscal_sign, dup.receipt_seq)
    }
  }

  await log.info('fiscalize', `Чек фискализирован: ${fiscal.FiscalSign}`, {
    terminalId: fiscal.TerminalID,
    receiptSeq: fiscal.ReceiptSeq,
    qr: fiscal.QRCodeURL,
  })

  // Кассир поменял состав чека в Pospoint: подбор и остатки — по тому, что ушло
  // в ОФД. Резерв плана отпускаем и берём заново на настоящие количества —
  // если они другие: при одной лишь скидке прежний резерв верен.
  if (changed) {
    const planned = effectiveLines
    effectiveLines = linesAsIssued(effectiveLines, changed)
    build = buildAsIssued(build, effectiveLines)
    matchDbId = (await withDbRetry(() => persistMatch(build, effectiveLines, { ...opts, msReceiptId }))).matchDbId
    if (reserveResult.reservations.length === 0 || !sameStock(planned, effectiveLines)) {
      await releaseRemote(reserveResult.reservations, 'changed-in-pospoint').catch(() => {})
      reserveResult = { reservations: [] }
      if (effectiveLines.length > 0) {
        try {
          reserveResult = await withDbRetry(() =>
            tryRemoteReserve(effectiveLines, build.receipt.id ?? msReceiptId.toString(), 1200),
          )
        } catch (e) {
          await reportStockNotTaken(fiscal.FiscalSign, effectiveLines, e)
        }
      }
    }
  }

  // 4. Confirm резерв → server переводит qty_reserved → qty_consumed.
  // Server is authoritative. SSE придёт обратно и обновит локальный кэш.
  if (reserveResult.reservations.length > 0) {
    // Pospoint: резервы — в журнал ДО confirm. Упадёт запись чека в БД —
    // повтор подтвердит эти же резервы (идемпотентно), а не спишет снова.
    if (pospointPayCheck && !priorReservations?.length) {
      await withDbRetry(() =>
        updatePendingAttempt(pospointPayCheck, { reservations: reserveResult.reservations }),
      ).catch((e) =>
        log.error('fiscalize', 'Pospoint: не записал резервы в журнал — при сбое записи чека остатки могут списаться дважды', {
          error: e instanceof Error ? e.message : String(e),
        }),
      )
    }
    await confirmRemote(reserveResult.reservations, fiscal.FiscalSign)
  }

  // 5. Сохранить fiscal_receipt (включая card_kind для refund/reprint flow
  // и excluded_payment_tiyin для аудита Click/Payme).
  const insertRow = (): ReturnType<typeof insertFiscalReceipt> => insertFiscalReceipt({
    ms_receipt_id: msReceiptId,
    match_id: matchDbId,
    terminal_id: fiscal.TerminalID,
    receipt_seq: fiscal.ReceiptSeq,
    fiscal_sign: fiscal.FiscalSign,
    qr_code_url: fiscal.QRCodeURL,
    fiscal_datetime: fiscal.DateTime,
    applet_version: fiscal.AppletVersion ?? null,
    request_json: requestJson,
    response_json: JSON.stringify(fiscal),
    // card_kind пишем только если оплата картой реально была. Для cash-only
    // чеков и тестового режима — null (строка «Karta turi» не печатается).
    card_kind: receivedCard > 0 ? (cardKind ?? null) : null,
    excluded_payment_tiyin: excludePayment,
    // Попадают в search_text: кассир ищет чек по номеру и по названиям из
    // МойСклад («дрель»), а не по подменённым ИКПУ-именам, ушедшим в ОФД.
    ms_name: build.receipt.name ?? null,
    ms_item_names: build.positions.map((p) => p.source.name),
  })
  // Чек уже в ОФД: у Pospoint запись повторяем (БД бывает занята фоновым
  // синком), и даже если не выйдет — попытка остаётся в журнале, повтор
  // документа сохранит этот же чек.
  const fiscalReceiptDbId = pospointPayCheck ? await withDbRetry(insertRow) : await insertRow()

  // Чек сохранён — попытка Pospoint больше не нужна. Снимаем только теперь:
  // упади запись в БД, повтор найдёт чек в Pospoint и сохранит его план.
  if (pospointPayCheck) {
    await clearPendingAttempt(pospointPayCheck).catch((e) =>
      log.warn('fiscalize', `Pospoint: не снял попытку из журнала: ${e instanceof Error ? e.message : String(e)}`),
    )
  }

  // 6. Статус.
  await setMsReceiptStatus(msReceiptId, 'fiscalized')

  // 7. Авто-печать на термопринтер, если включено в Settings.
  // Печать НЕ должна валить фискализацию — чек уже в ОФД, лента это
  // просто удобство для покупателя. Любая ошибка идёт в логи.
  // Чек «Автоввода» печатает Pospoint — у нас для него нет ни признака, ни QR.
  const printedByPospoint = isPrintedByPospoint(requestJson) || isPospointSign(fiscal.FiscalSign)
  if (!opts.silent && !printedByPospoint) {
    await maybePrintReceipt(
      build,
      fiscal,
      receivedCash,
      receivedCard,
      false,
      false,
      cardKind,
      printStored?.length ? printLinesOfStored(printStored) : undefined,
    )
  }

  return {
    fiscal,
    fiscalReceiptDbId,
    matchDbId,
    ...(recovered ? { recoveredPrior: true } : {}),
    ...(printedByPospoint ? { printedByPospoint: true } : {}),
    ...(warning ? { warning } : {}),
  }
}

/** Нет кодов у маркированных строк — MarkCodesNeededError, их спросят у кассира. */
async function requireMarkCodes(lines: FiscalLine[], codes: MarkCodes | undefined): Promise<void> {
  const marked = await findMarkedLines(
    await getPospointClient(),
    lines.map((l, index) => ({
      index,
      name: l.esfItem.name,
      mxik: l.esfItem.class_code,
      packageCode: l.esfItem.package_code,
      quantity: l.quantity,
    })),
    'sale',
  )
  if (marked.length && !marksComplete(marked, codes)) throw new MarkCodesNeededError({ kind: 'sale', lines: marked })
}

/** Чек уже в ОФД, а остатки под него не списались — поправит админ. */
async function reportStockNotTaken(fiscalSign: string, lines: FiscalLine[], e: unknown): Promise<void> {
  await log.error(
    'fiscalize',
    `🚨 Pospoint: чек ${fiscalSign} пробит, но списать остатки на сервере не удалось — поправьте приходы вручную`,
    {
      error: e instanceof Error ? e.message : String(e),
      items: lines.map((c) => ({ id: c.esfItem.server_item_id, name: c.esfItem.name, qty: c.quantity })),
    },
  )
}

/** Повтор для занятой базы и сбоя сети: 3 попытки, пауза 0.5 и 1 с. */
async function withDbRetry<T>(fn: () => Promise<T>): Promise<T> {
  let last: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fn()
    } catch (e) {
      last = e
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 500))
    }
  }
  throw last
}

/**
 * Смена ККМ недоступна — распознаём формулировки ОБОИХ протоколов.
 *
 * EPOS Communicator: `ERROR_ZREPORT_IS_NOT_OPEN`, jsonRpcCode 36909.
 * FiscalDriveService: HTTP 500 с телом `{"Reason":"9023 - ZREPORT_IS_ALREADY_CLOSED"}`.
 *
 * Раньше распознавался только вариант EPOS, из-за чего кассир на
 * FiscalDrive видел сырой дамп `applet0400.SWError` вместо понятного
 * «откройте смену» с кнопкой. На проде это стоило 8 непробитых чеков
 * подряд за одно утро — кассир не понимал, что делать.
 *
 * Смысл у обеих формулировок один: смена не открыта (закрыта), лечится
 * открытием новой — поэтому и ошибка одна на оба случая.
 */
export function isShiftClosedError(
  message: string,
  data: string,
  code?: number,
): boolean {
  if (code === 36909) return true
  const haystack = `${message} ${data}`
  return (
    /ZREPORT_IS_NOT_OPEN/i.test(haystack) ||
    /ZREPORT_IS_ALREADY_CLOSED/i.test(haystack)
  )
}

/**
 * Смена ККМ не открыта. Communicator отвечает ERROR_ZREPORT_IS_NOT_OPEN
 * (jsonRpcCode 36909) на любой sale/refund при закрытой смене. UI ловит
 * и показывает «Откройте смену» + кнопку в раздел Смена, вместо сырого кода.
 */
export class ShiftNotOpenError extends Error {
  constructor() {
    super(
      'Смена ККМ не открыта. Откройте смену в разделе «Смена» перед фискализацией.',
    )
    this.name = 'ShiftNotOpenError'
  }
}

/**
 * Версия Communicator для диагностики — ОДИН раз за запуск приложения.
 *
 * Api.Status возвращает в том числе TerminalID и TotalFilesSent, то есть
 * читает данные с физического фискального модуля. Раньше мы звали его
 * перед КАЖДОЙ продажей — и трогали карту дважды на чек: сначала зондом
 * ради строчки в логе, потом собственно продажей.
 *
 * Зонд остался с 0.10.9, когда мы отлаживали legacy-протокол; его польза
 * давно исчерпана, а на кассе с капризным USB-модулем он вдвое расширял
 * окно, в котором карта может не отозваться («cannot connect card»).
 * Держим кеш на весь запуск: диагностика сохраняется, карту перед
 * продажей больше не дёргаем.
 */
let cachedCommunicatorVersion: string | null = null

export function resetCommunicatorVersionCache(): void {
  cachedCommunicatorVersion = null
}

async function getCommunicatorVersionCached(eposUrl: string): Promise<string | null> {
  if (cachedCommunicatorVersion !== null) return cachedCommunicatorVersion
  try {
    const probe = new JsonRpcEposClient({ url: eposUrl })
    const status = await probe.status()
    cachedCommunicatorVersion = JSON.stringify(status).slice(0, 200)
    await log.info('fiscalize', `Communicator status: ${cachedCommunicatorVersion}`, {
      eposUrl,
    })
    return cachedCommunicatorVersion
  } catch (verErr) {
    const msg = verErr instanceof Error ? verErr.message : String(verErr)
    await log.warn(
      'fiscalize',
      `Не удалось получить статус Communicator (продолжаем sale): ${msg}`,
      { eposUrl },
    )
    // Не кешируем неудачу — на следующем чеке попробуем снова.
    return null
  }
}

/**
 * Communicator не смог достучаться до физической фискальной карты
 * («cannot connect card», jsonRpcCode 65534).
 *
 * Ловим ПО ТЕКСТУ, а не по коду: 65534 — это 0xFFFE, дежурный «прочая
 * ошибка» у Communicator, под ним приезжает что угодно. Совпадение по коду
 * подменило бы понятным сообщением про карту любую постороннюю ошибку.
 *
 * Отказ перемежающийся: на Дон бозори за неделю 13 срывов, и каждый раз
 * следующая же попытка проходила (12:25 не пробился — 12:28 пробился).
 * Причина вне программы: USB-модуль теряет связь. Но кассиру про это
 * ничего не сообщалось — он видел английский техтекст и не понимал, что
 * достаточно нажать «Фискализировать» ещё раз.
 *
 * FiscalDriveService говорит о том же другими словами: смарт-карточный
 * `SCARD_W_UNRESPONSIVE_CARD` / `SCARD_W_REMOVED_CARD` и «no card found».
 * Без них кассир Хазрати Имом видел «Техническая ошибка …» и не получал
 * автоматического повтора.
 */
export function isCardNotConnectedError(message: string, data: string): boolean {
  return /cannot\s+connect\s+card|SCARD_W_UNRESPONSIVE_CARD|SCARD_W_REMOVED_CARD|no\s+card\s+found/i.test(
    `${message} ${data}`,
  )
}

/**
 * Фискальный модуль (FiscalDriveService) не регистрирует чек: в ОФД давно не
 * уходили старые чеки. Касса уже попыталась их отправить и не смогла —
 * обычно нет интернета. Чек в ОФД не ушёл, повтор безопасен.
 */
export class FiscalDriveSendFirstError extends Error {
  readonly userFacing = true
  constructor(detail?: string) {
    super(
      'Фискальный модуль не принимает чеки: в ОФД больше двух суток не уходили ' +
        'старые чеки. Касса пыталась отправить их сама' +
        (detail ? ` (${detail})` : '') +
        ' — проверьте интернет и нажмите «Фискализировать» ещё раз. ' +
        'Чек в ОФД не ушёл, дубля не будет.',
    )
    this.name = 'FiscalDriveSendFirstError'
  }
}

/**
 * Фискальная карта не отвечает. Чек в ОФД НЕ ушёл — Communicator обрывается
 * до отправки, — поэтому повтор безопасен и дублем не станет.
 */
export class CardNotConnectedError extends Error {
  constructor() {
    super(
      'Фискальная карта не отвечает. Нажмите «Фискализировать» ещё раз — ' +
        'чек в ОФД не ушёл, дубля не будет. Если повторяется несколько раз ' +
        'подряд — проверьте USB-модуль ККМ и перезапустите EPOS Communicator.',
    )
    this.name = 'CardNotConnectedError'
  }
}

/**
 * Чек уже был фискализирован ранее. Бросается defense-in-depth guard'ом
 * в `fiscalize()` если кассир обошёл UI-блокировку (старая вкладка,
 * двойной клик). UI ловит и показывает «уже фискализирован FiscalSign…».
 */
export class AlreadyFiscalizedError extends Error {
  constructor(
    public readonly fiscalSign: string,
    public readonly receiptSeq: string,
  ) {
    super(
      `Чек уже фискализирован (FiscalSign ${displayFiscalSign(fiscalSign)}, чек № ${receiptSeq || '—'}). ` +
        `Повторная фискализация запрещена.`,
    )
    this.name = 'AlreadyFiscalizedError'
  }
}

/**
 * Сервер вернул ошибку Postgres-инварианта `inv_items_check` (qty_consumed +
 * qty_reserved <= qty_received). Это значит локальный кэш справочника
 * рассинхронизирован с сервером — фактического остатка меньше чем мы думали.
 *
 * Отличается от `InventoryConflictError` тем что сервер не вернул `failed[]` —
 * мы не знаем какой конкретно товар «застрял». Но мы знаем все `inv_item_id`'ы
 * которые были в reserve-запросе (`suspectInvItemIds`) — один из них точно
 * виноват. UI может добавить весь набор в excluded, чтобы не зацикливаться
 * на тех же товарах при следующем подборе.
 */
export class InventoryStaleError extends Error {
  /**
   * inv_item_id'ы, которые были в reserve-запросе. Хотя бы один из них
   * стал недоступен на сервере. UI добавляет ВЕСЬ список в excludedServerIds —
   * консервативно, но гарантированно разрывает цикл «matcher → те же
   * товары → inv_items_check → matcher → те же товары».
   */
  constructor(public readonly suspectInvItemIds: number[] = []) {
    super(
      'Остатки на сервере изменились. Обновляем справочник и пересобираем чек…',
    )
    this.name = 'InventoryStaleError'
  }
}

/**
 * Многошаговая ошибка: «не хватило остатков на сервере».
 * UI ловит её и показывает «товар закончился, перематчите».
 */
export class InventoryConflictError extends Error {
  constructor(public readonly failed: Array<{ inv_item_id: number; available: number; requested: number }>) {
    super(
      `Недостаточно остатков на ${failed.length} позициях — кто-то опередил. ` +
        `Перезагрузите подбор и попробуйте снова.`,
    )
    this.name = 'InventoryConflictError'
  }
}

/**
 * Резервируем все позиции чека на сервере атомарно ДО фискализации.
 *
 * Remote-режим обязателен — другого пути в 0.10+ не существует. Если
 * inventory server не сконфигурирован, кидается понятная ошибка
 * (`InventoryNotConfiguredError`) — кассир увидит «настройте сервер».
 *
 * Если в кандидатах есть строка с `server_item_id = NULL` — она была
 * импортирована локально до миграции. Кидаем ошибку с подсказкой
 * сделать миграцию через Catalog → «Перенести в общий пул».
 *
 * При 409 от сервера (`INSUFFICIENT_STOCK`) — `InventoryConflictError`
 * с failed item_ids; UI ловит и автоматически перематчивает.
 */
async function tryRemoteReserve(
  effectiveLines: FiscalLine[],
  ms_receipt_id: string,
  ttlSeconds?: number,
): Promise<{ reservations: ReservationInfo[] }> {
  const cfg = await loadInventoryConfig()
  if (!cfg) {
    throw new InventoryNotConfiguredError(
      'Inventory сервер не настроен. Откройте Настройки и подключитесь.',
    )
  }

  const client = await getInventoryClient()
  if (!client) {
    throw new InventoryNotConfiguredError(
      'Inventory клиент не инициализирован. Откройте Настройки.',
    )
  }

  // Собираем (server_item_id, quantity) пары. Локальные строки без
  // server_item_id блокируют — миграция через Catalog обязательна.
  // В holistic-режиме строки могут «дублироваться» по esfItem (если фаза 2 DP
  // подобрала несколько штук одного SKU + фаза 1 тоже взяла тот же SKU) —
  // server.reserve атомарно складывает их по inv_item_id, конфликта нет.
  const items: { inv_item_id: number; quantity: number }[] = []
  for (const c of effectiveLines) {
    const sid = c.esfItem.server_item_id
    if (sid == null) {
      throw new Error(
        `Приход «${c.esfItem.name}» импортирован локально (старый Excel-импорт). ` +
          `Откройте Справочник → «Перенести в общий пул» чтобы включить в общий пул.`,
      )
    }
    items.push({ inv_item_id: sid, quantity: c.quantity })
  }

  // ── PREFLIGHT: проверяем что серверный кэш совпадает с нашим планом ────
  //
  // Зачем: cashier 19:14 (Хонабод) получал «Остатки изменились» в 70%
  // случаев потому что локальный кэш отставал от сервера (другой магазин
  // забрал товар, SSE не догнал). Решение: ДО reserve запросить свежее
  // состояние именно тех items которые мы собираемся резервировать. Если
  // хоть один insufficient — конвертируем в InventoryConflictError БЕЗ
  // reserve-запроса. UI сделает exclude + rematch.
  //
  // Цена: +1 GET (~80мс на быстром Wi-Fi). Экономим time-to-rollback на
  // сервере + retry на клиенте. Net win.
  try {
    const itemIds = items.map((it) => it.inv_item_id)
    // ВАЖНО: backend listItems пока не поддерживает фильтр ?ids=. Запрашиваем
    // ВЕСЬ пул (limit=5000, как PAGE_LIMIT в админке mytoolbox), потом
    // фильтруем по itemIds локально. У реальных магазинов 100-500 items,
    // получение 5000 — несколько KB, ~80мс. Когда backend подучится фильтру
    // `?ids=1,2,3` — изменить здесь и убрать локальный filter.
    const fresh = await client.listItems({ limit: 5000 })
    const freshById = new Map<number, { qty_received: number; qty_consumed: number; qty_reserved: number }>()
    const itemIdsSet = new Set(itemIds)
    for (const f of fresh.items) {
      if (itemIdsSet.has(f.id)) {
        freshById.set(f.id, {
          qty_received: f.qty_received,
          qty_consumed: f.qty_consumed,
          qty_reserved: f.qty_reserved,
        })
      }
    }

    // Best-effort: записываем свежую доступность в локальный кэш ВСЕГДА
    // после успешного fetch, независимо от того будет conflict или нет.
    // Это устраняет рассинхрон «получили preflight-данные но не записали их»
    // и обеспечивает что следующий matcher/rematch увидит актуальные остатки.
    // applyItemsUpdate ожидает { id, available } — вычисляем available из
    // qty_received − qty_consumed − qty_reserved.
    //
    // ВАЖНО: обновляем только товары текущего резерва (freshById), а НЕ весь
    // fresh.items (до 5000 строк). applyItemsUpdate делает по одному
    // await db.execute на строку — тысячи SQLite-запросов на каждую
    // фискализацию слишком дорого. freshById содержит ≤ нескольких десятков
    // строк (только items из текущего плана + их insufficiency-кандидаты).
    try {
      const cacheUpdates = Array.from(freshById.entries()).map(([id, f]) => ({
        id,
        available: f.qty_received - f.qty_consumed - f.qty_reserved,
      }))
      await applyItemsUpdate(cacheUpdates)
    } catch (cacheErr) {
      await log
        .warn(
          'fiscalize',
          `preflight: applyItemsUpdate упал — кэш не обновлён: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`,
        )
        .catch(() => {})
      // Не прерываем — цель preflight это проверка, не запись.
    }

    // АГРЕГИРУЕМ запрошенное кол-во по inv_item_id ПЕРЕД проверкой. Один и тот
    // же приход может стоять в нескольких строках плана (holistic/classic
    // переиспользуют SKU на разные позиции), а server.reserve складывает их
    // атомарно по inv_item_id. Если проверять построчно — переаллокация
    // (4+4 > 7 при available=7) проходит мимо preflight: `7≥4`✓ дважды → reserve
    // падает на Postgres-инварианте → InventoryStaleError → цикл «зацикливается».
    // Суммируем и сравниваем кумулятив с остатком — это ловит переаллокацию как
    // чистый InventoryConflictError (UI сделает exclude + sync + rematch).
    const requestedById = new Map<number, number>()
    for (const it of items) {
      requestedById.set(
        it.inv_item_id,
        (requestedById.get(it.inv_item_id) ?? 0) + it.quantity,
      )
    }
    const insufficient: Array<{ inv_item_id: number; available: number; requested: number }> = []
    for (const [invItemId, requested] of requestedById) {
      const f = freshById.get(invItemId)
      if (!f) continue // не нашли в свежем — пропускаем, пусть reserve сам решает
      const available = f.qty_received - f.qty_consumed - f.qty_reserved
      if (available < requested) {
        insufficient.push({ inv_item_id: invItemId, available, requested })
      }
    }
    if (insufficient.length > 0) {
      // Локальный кэш отстал — сразу выкидываем conflict БЕЗ reserve-запроса.
      // UI добавит failed ids в excludedServerIds и попробует пересобрать чек
      // с другими товарами.
      await log
        .info(
          'fiscalize',
          `preflight: ${insufficient.length} items insufficient на сервере — пропускаем reserve`,
          { insufficient },
        )
        .catch(() => {})
      throw new InventoryConflictError(insufficient.map((i) => ({
        inv_item_id: i.inv_item_id,
        requested: i.requested,
        available: i.available,
      })))
    }
  } catch (e) {
    // Если listItems упал по сети — не блокируем reserve. Падение GET'а не
    // должно тормозить флоу; reserve сам выловит проблему через 409 или 500.
    // НО: если это InventoryConflictError от нас — пробрасываем дальше.
    if (e instanceof InventoryConflictError) throw e
    const msg = e instanceof Error ? e.message : String(e)
    await log
      .warn('fiscalize', `preflight listItems упал: ${msg} — продолжаем без preflight`)
      .catch(() => {})
  }

  const request = { ms_receipt_id, items, ...(ttlSeconds ? { ttl_seconds: ttlSeconds } : {}) }
  let resp
  try {
    resp = await client.reserve(request)
    // По документу остался активный резерв прошлой попытки (не дошёл
    // release после сбоя). Сервер тогда отвечает «повтором» — одним id без
    // списка резервов, и, возможно, под другой подбор. Отпускаем такие
    // резервы по одному и резервируем заново: кассир пробивает этот документ
    // сейчас, прошлая попытка закончилась.
    for (let i = 0; i < 30 && isReserveReplay(resp); i++) {
      const staleId = resp.reservation_id
      await log.warn('fiscalize', 'Остался резерв прошлой попытки этого документа — отпускаю и резервирую заново', {
        ms_receipt_id,
        staleId,
      })
      await client.release({ reservation_ids: [staleId], reason: 'stale-retry' })
      await deletePendingByReservations([staleId]).catch(() => {})
      resp = await client.reserve(request)
    }
    if (isReserveReplay(resp)) {
      throw new Error('Не удалось снять старые резервы остатков по этому документу — повторите через несколько минут.')
    }
  } catch (e) {
    // Сервер может вернуть Postgres-инвариант inv_items_check (qty_consumed +
    // qty_reserved <= qty_received) сырым текстом если сам не успел проверить
    // available и UPDATE упал на constraint. Это значит локальный кэш
    // справочника разъехался с сервером. Конвертируем в InventoryStaleError
    // — UI сделает forceFull sync + перематчит.
    const msg = e instanceof Error ? e.message : String(e)
    if (/inv_items_check|violates check constraint/i.test(msg)) {
      // Передаём все inv_item_id'ы из reserve-запроса. UI добавит их в exclude
      // чтобы пересборка не выбрала те же позиции и не упёрлась в ту же
      // ошибку (см. Receipt.tsx InventoryStaleError handler).
      throw new InventoryStaleError(items.map((it) => it.inv_item_id))
    }
    throw e
  }
  if (!resp.ok) {
    throw new InventoryConflictError(resp.failed)
  }

  // Записываем pending-confirms ДО EPOS — на случай падения программы
  // между reserve и EPOS, или между EPOS и confirm.
  for (const r of resp.reservations) {
    await recordReserved(r.reservation_id, ms_receipt_id).catch((e) => {
      log.warn('fiscalize', `recordReserved failed: ${e?.message ?? e}`).catch(() => {})
    })
  }
  return { reservations: resp.reservations }
}

/** Ответ reserve «такая резервация уже есть» — без списка резервов. */
function isReserveReplay(resp: unknown): resp is { ok: true; idempotent_replay: true; reservation_id: string } {
  const r = resp as { ok?: boolean; idempotent_replay?: boolean; reservations?: unknown; reservation_id?: unknown } | null
  return !!r && r.ok === true && !Array.isArray(r.reservations) && typeof r.reservation_id === 'string'
}

/** Inventory server не сконфигурирован — UI показывает с deep-link на Настройки. */
export class InventoryNotConfiguredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InventoryNotConfiguredError'
  }
}

/**
 * После успеха EPOS: confirm на сервере + удаление pending-записей.
 * Если confirm не дошёл — оставляем как 'fiscal-ok' в pending для retry
 * на следующем старте программы. Чек уже в ОФД, фискализация состоялась.
 */
async function confirmRemote(reservations: ReservationInfo[], fiscal_sign: string): Promise<void> {
  const ids = reservations.map((r) => r.reservation_id)
  // Сначала помечаем 'fiscal-ok' с подписью — чтобы retry-механизм знал
  // что эти резервации УЖЕ в ОФД и подтверждение обязательно.
  await markFiscalOk(ids, fiscal_sign).catch((e) =>
    log.warn('fiscalize', `markFiscalOk failed: ${e?.message ?? e}`).catch(() => {}),
  )

  const client = await getInventoryClient()
  if (!client) return

  try {
    const resp = await client.confirm({ reservation_ids: ids, fiscal_sign })
    if (resp.ok) {
      await deletePendingByReservations(ids).catch(() => {})
      // Best-effort: сервер вернул обновлённые остатки после confirm —
      // применяем их в локальный кэш чтобы магазин сразу видел свои продажи.
      if (resp.items && resp.items.length > 0) {
        try {
          await applyItemsUpdate(
            resp.items.map((it) => ({
              id: it.id,
              available: it.available,
            })),
          )
        } catch (cacheErr) {
          await log
            .warn(
              'fiscalize',
              `confirm: applyItemsUpdate упал: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`,
            )
            .catch(() => {})
        }
      }
    } else {
      // Это плохой сценарий: фискальный чек в ОФД, но сервер inventory отказал.
      // Оставляем pending — админ разберёт. retry-механизм попробует ещё раз.
      await log.error('fiscalize', `Чек пробит, а остаток на сервере не списан (code=${resp.code})`, resp)
    }
  } catch (e) {
    // Сетевая ошибка — pending остаётся со status='fiscal-ok'. На старте
    // программы retry.runInventoryHousekeeping() переотправит.
    const msg = e instanceof Error ? e.message : String(e)
    await log.warn('fiscalize', `Inventory confirm threw: ${msg}`)
  }
}

/** Отпустить резервации (EPOS не выдал FiscalSign). Best-effort, не throw. */
async function releaseRemote(
  reservations: ReservationInfo[],
  reason: string,
): Promise<void> {
  const client = await getInventoryClient()
  if (!client) return
  const ids = reservations.map((r) => r.reservation_id)
  try {
    await client.release({ reservation_ids: ids, reason })
    await deletePendingByReservations(ids).catch(() => {})
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await log.warn('fiscalize', `Inventory release threw: ${msg}`)
    // pending запись останется — на старте retry попробует освободить.
  }
}

/**
 * Разделить сумму чека между наличными и картой в той же пропорции, в какой
 * платил покупатель.
 *
 * Сумма чека — из подбора (после наценки, НДС и округления), а не сумма
 * платежей: иначе сумма позиций не совпала бы с суммой оплат, и
 * Communicator/ОФД отвергли бы чек как несбалансированный.
 *
 *   - только наличные → всё в `ReceivedCash`;
 *   - только карта → всё в `ReceivedCard`;
 *   - смешанная → пропорция, остаток округления уходит в карту, чтобы части
 *     сошлись с суммой тийин в тийин.
 *
 * Пример: платили 100 000 наличными и 50 000 картой, подбор на 180 000 →
 * наличными 120 000, картой 60 000.
 *
 * Вызывающий гарантирует, что оплата есть (см. `paymentBlocker`). Если обе
 * доли нулевые, возвращаем наличные — безопаснее, чем отрицательные числа,
 * но до сюда такой случай доходить не должен.
 */
export function splitPayment(
  payment: { cashTiyin: number; cardTiyin: number },
  matchedTotal: number,
): { receivedCash: number; receivedCard: number } {
  // МойСклад изредка отдаёт отрицательные копейки — фискальные бэкенды
  // ждут беззнаковое, поэтому режем в ноль и вход, и выход.
  const cash = Math.max(0, payment.cashTiyin || 0)
  const card = Math.max(0, payment.cardTiyin || 0)
  const total = Math.max(0, matchedTotal)
  if (card === 0) return { receivedCash: total, receivedCard: 0 }
  if (cash === 0) return { receivedCash: 0, receivedCard: total }
  const receivedCash = Math.min(total, Math.max(0, Math.round((total * cash) / (cash + card))))
  return { receivedCash, receivedCard: total - receivedCash }
}

/**
 * Формат DateTime в стиле YYYYMMDDHHMMSS — как у реальных фискальных ответов.
 * Используется только в тестовом режиме, чтобы UI History корректно
 * парсил «фейковый» чек (если он туда попадёт).
 */
function formatTestDateTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  )
}

/**
 * Если в настройках включена авто-печать и выбран принтер — собрать
 * полные данные чека (реквизиты компании, позиции, итоги, фискальные
 * данные) и отправить на термопринтер. Ошибки логируются, но наверх
 * не пробрасываются: чек уже в ОФД, лента — это удобство для покупателя.
 *
 * Используется и при первой фискализации, и при перепечати из Истории.
 */
export async function maybePrintReceipt(
  build: BuildMatchResult,
  fiscal: FiscalReceiptInfo,
  receivedCash: number,
  receivedCard: number,
  isCopy: boolean,
  isTest: boolean = false,
  cardKind?: 'fiz' | 'corp',
  lines?: PrintLine[],
): Promise<void> {
  try {
    const enabled = (await getSetting(SettingKey.PrinterAutoPrint)) === 'true'
    if (!enabled) {
      await log.info(
        'fiscalize',
        'Печать пропущена: авто-печать выключена в Настройках → Печать чека',
      )
      return
    }
    const printerName = await getSetting(SettingKey.PrinterName)
    if (!printerName) {
      await log.warn(
        'fiscalize',
        'Печать пропущена: авто-печать включена, но принтер не выбран',
      )
      return
    }

    const data = await buildReceiptData(
      build,
      fiscal,
      receivedCash,
      receivedCard,
      isCopy,
      isTest,
      cardKind,
      lines,
    )
    const jobId = await printFiscalReceipt(printerName, data)
    await log.info('fiscalize', `Чек отправлен на печать (job #${jobId})`, {
      printer: printerName,
      isCopy,
      isTest,
    })
  } catch (err) {
    await log.error('fiscalize', 'Ошибка печати чека', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Собрать ReceiptData для термопринтера из match + ответа Communicator + Settings.
 * Все денежные значения форматируются в строки «1 234.56» под печать.
 */
async function buildReceiptData(
  build: BuildMatchResult,
  fiscal: FiscalReceiptInfo,
  receivedCash: number,
  receivedCard: number,
  isCopy: boolean,
  isTest: boolean,
  cardKind?: 'fiz' | 'corp',
  linesOverride?: PrintLine[],
): Promise<ReceiptData> {
  const company = await readCompanySettings()
  const cashier = (await getSetting(SettingKey.MoyskladEmployeeName)) ?? ''
  const lines = linesOverride ?? printLinesOfBuild(build)

  // Все позиции — после подмены, по продажным ценам, со скидкой если есть.
  // На ленте: Price = до скидки, Discount = размер скидки (показывается
  // отдельной строкой на принтере если > 0).
  const items = lines.map((c) => ({
    name: c.name,
    class_code: c.classCode,
    qty_str: formatQtyForPrint(c.quantity),
    price_str: formatTiyinForPrint(c.priceTiyin),
    // Пустая строка если скидки нет — Rust пропустит строку «Skidka».
    discount_str:
      c.discountTiyin > 0 ? formatTiyinForPrint(c.discountTiyin) : '',
    vat_str: formatTiyinForPrint(c.vatTiyin),
    vat_percent: c.vatPercent,
  }))

  // Итог = сумма (price - discount) по всем строкам — то что покупатель
  // реально платит и что должно совпасть с receivedCash + receivedCard.
  const totalTiyin = lines.reduce(
    (s, c) => s + c.priceTiyin - c.discountTiyin,
    0,
  )
  const totalVatTiyin = lines.reduce((s, c) => s + c.vatTiyin, 0)

  return {
    is_copy: isCopy,
    is_test: isTest,
    company: {
      name: company.name || '',
      address: company.address || '',
      phone: company.phone || '',
      inn: company.inn || '',
    },
    receipt_seq: fiscal.ReceiptSeq,
    date_str: formatPrintDate(fiscal.DateTime),
    items,
    total_str: formatTiyinForPrint(totalTiyin),
    total_vat_str: formatTiyinForPrint(totalVatTiyin),
    cash_str: formatTiyinForPrint(receivedCash),
    card_str: formatTiyinForPrint(receivedCard),
    // Печатается «Karta turi: …» только если кассир выбрал тип в модалке
    // и оплата картой реально была. Если receivedCard=0 — Rust всё равно
    // не вставит строку (доп. defensive check) благодаря пустому karta_turi.
    karta_turi: receivedCard > 0 ? (cardKind ?? '') : '',
    cashier,
    terminal_id: fiscal.TerminalID,
    fiscal_sign: fiscal.FiscalSign,
    virtual_kassa: fiscal.DateTime,
    qr_url: fiscal.QRCodeURL,
  }
}


// ── Реализация для FiscalDriveService REST :3449 ────────────────────────────

/**
 * Повторить вызов FiscalDriveService один раз, если не отозвалась карта.
 * Вызывающий отвечает за то, что повтор безопасен (GetTXID — чек только
 * пишется в БД сервиса; RegisterTXID — идемпотентен по TXID).
 */
async function withCardRetry<T>(call: () => Promise<T>, step: string): Promise<T> {
  try {
    return await call()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (!isCardNotConnectedError(msg, '')) throw e
    await log.warn('fiscalize', `FiscalDrive ${step}: карта не отозвалась — повторяю через 1.5 сек`)
    await new Promise((r) => setTimeout(r, 1500))
    return call()
  }
}

/**
 * Зарегистрировать чек в ФМ, сняв блокировку 9031, если она есть.
 *
 * 9031 (`SEND_ALL_RECEIPTS_FIRST`): ФМ не примет чек, пока в ОФД не уйдут
 * старые. Отправляем их и повторяем регистрацию того же TXID — это
 * безопасно, ФМ вернёт результат первой регистрации, дубля не будет.
 */
export async function registerWithRecovery(
  client: FiscalDriveClient,
  factoryId: string,
  txid: number,
): Promise<FiscalDriveFiscalAnswer> {
  try {
    return await withCardRetry(() => client.registerReceiptTXID(factoryId, txid), 'RegisterTXID')
  } catch (first) {
    const firstMsg = first instanceof Error ? first.message : String(first)
    if (!isFdsSendAllFirstError(firstMsg)) throw first

    await log.warn('fiscalize', 'ФМ требует отправить старые чеки (9031) — отправляю и повторяю', {
      factoryId,
      txid,
    })
    let sent: PendingSendResult
    try {
      sent = await sendPendingToOfd(client, factoryId)
    } catch (syncErr) {
      const syncMsg = syncErr instanceof Error ? syncErr.message : String(syncErr)
      await log.error('fiscalize', `Не удалось отправить накопленные чеки в ОФД: ${syncMsg}`, {
        factoryId,
        txid,
      })
      throw new FiscalDriveSendFirstError('ОФД не ответил')
    }
    await log.info('fiscalize', `Отправлено в ОФД: чеков ${sent.receipts}, Z-отчётов ${sent.zReports}`)

    try {
      return await client.registerReceiptTXID(factoryId, txid)
    } catch (second) {
      const secondMsg = second instanceof Error ? second.message : String(second)
      if (!isFdsSendAllFirstError(secondMsg)) throw second
      await log.error('fiscalize', `ФМ по-прежнему блокирован (9031) после отправки ${sent.receipts} чеков`, {
        factoryId,
        txid,
      })
      throw new FiscalDriveSendFirstError(`отправлено ${sent.receipts}, но модуль всё ещё ждёт`)
    }
  }
}

/**
 * Двухшаговая фискализация через FiscalDriveService:
 *   1. GetTXID — записать JSON-чек в БД FDS, получить TXID
 *   2. RegisterTXID — подписать ФМ, получить FiscalSign+QR
 *
 * Retry-safe: при сбоя сети на шаге 2 — повторный RegisterTXID вернёт
 * тот же ответ без дубликата (ФМ идемпотентен по TXID).
 *
 * Отличия payload от JSON-RPC:
 *   - SPIC (uppercase) вместо spic (lowercase)
 *   - Units (ед. измерения) — НЕ отправляем: по спецификации поле
 *     необязательное, а неверное значение портит налоговый отчёт
 *   - ExtraInfo.CardType вместо отдельного поля в Communicator
 *   - Operation=0 (продажа) и Type=0 (обычный чек) явно
 */
async function fiscalizeFiscalDrive(
  baseUrl: string,
  factoryId: string,
  effectiveLines: FiscalLine[],
  receivedCash: number,
  receivedCard: number,
  cardKind?: 'fiz' | 'corp',
): Promise<{ fiscal: FiscalReceiptInfo; requestJson: string }> {
  const items: FiscalDriveItem[] = effectiveLines.map((c) => ({
    Name: c.esfItem.name,
    Barcode: c.esfItem.barcode ?? '0',
    SPIC: c.esfItem.class_code,
    PackageCode: c.esfItem.package_code || '',
    OwnerType: (c.esfItem.owner_type ?? 0) as 0 | 1 | 2,
    Amount: c.quantity,
    Price: c.priceTiyin,
    Discount: c.discountTiyin,
    Other: 0,
    VATPercent: c.esfItem.vat_percent,
    VAT: c.vatTiyin,
  }))

  // cardKind → ExtraInfo.CardType (1=корп, 2=личная)
  // 'corp'=1, 'fiz'=2 — обратный маппинг от нашего enum
  const cardTypeMap: Record<'fiz' | 'corp', 1 | 2> = { corp: 1, fiz: 2 }
  const extraInfo =
    receivedCard > 0 && cardKind
      ? { CardType: cardTypeMap[cardKind] }
      : undefined

  const receipt: FiscalDriveReceipt = {
    Time: formatGoTime(new Date()),
    ReceivedCash: receivedCash,
    ReceivedCard: receivedCard,
    Type: 0,
    Operation: 0,
    Items: items,
    ExtraInfo: extraInfo,
  }

  const requestJson = JSON.stringify({ factoryId, receipt })

  await log.info('fiscalize', 'Отправляю FiscalDrive GetTXID', {
    baseUrl,
    factoryId,
    itemsCount: items.length,
    request: receipt,
  })

  const client = new FiscalDriveClient({ baseUrl })
  let txid: number
  try {
    // GetTXID только кладёт чек в БД сервиса — подписи и отправки ещё нет,
    // поэтому при сбое карты один повтор безопасен.
    txid = await withCardRetry(() => client.getReceiptTXID(factoryId, receipt), 'GetTXID')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await log.error('fiscalize', `FiscalDrive GetTXID ошибка: ${msg}`, {
      baseUrl,
      factoryId,
      request: receipt,
    })
    if (isCardNotConnectedError(msg, '')) throw new CardNotConnectedError()
    throw e
  }

  await log.info('fiscalize', `FiscalDrive GetTXID успешно, TXID=${txid}`, { factoryId })

  let answer
  try {
    answer = await registerWithRecovery(client, factoryId, txid)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await log.error('fiscalize', `FiscalDrive RegisterTXID ошибка (TXID=${txid}): ${msg}`, {
      baseUrl,
      factoryId,
      txid,
    })
    // Смена не открыта — через ОБЩУЮ проверку, а не через собственное
    // выражение.
    //
    // Здесь стоял свой регексп `/zreport.*not.*open|shift.*not|смена/`, и он
    // не ловил реальный ответ FDS «9023 - ZREPORT_IS_ALREADY_CLOSED»: после
    // ZREPORT он ждал «not ... open», а пришло «is already closed». Кассир
    // Хазрати Имом вместо понятного «откройте смену» получал простыню с
    // Go-стеком. `isShiftClosedError` знает обе формулировки — и EPOS, и FDS.
    if (isShiftClosedError(msg, '')) {
      throw new ShiftNotOpenError()
    }
    // Карта не отозвалась и на повторе — понятное сообщение вместо Go-текста.
    if (isCardNotConnectedError(msg, '')) {
      throw new CardNotConnectedError()
    }
    throw e
  }

  await log.info('fiscalize', `FiscalDrive RegisterTXID успешно: ${answer.FiscalSign}`, {
    response: answer,
  })

  // Сразу отправляем чек в ОФД, не задерживая кассира: иначе чеки копятся
  // в ФМ, и через двое суток он блокирует продажи (см. fds-sync.ts).
  kickFdsSync()

  return { fiscal: mapFdsFiscalAnswer(answer), requestJson }
}

// ── Реализация для нового JSON-RPC :3448/rpc/api ──────────────────────

async function fiscalizeJsonRpc(
  url: string,
  effectiveLines: FiscalLine[],
  receivedCash: number,
  receivedCard: number,
  cardKind?: 'fiz' | 'corp',
): Promise<{ fiscal: FiscalReceiptInfo; requestJson: string }> {
  // Guard ИКПУ перенесён на верхний уровень `fiscalize()` (см. там же,
  // он срабатывает ДО резервации). Здесь — точка построения JSON-RPC payload.
  // effectiveLines содержит либо все candidates из всех positions (classic),
  // либо holistic.lines напрямую — формат идентичный.

  const items = effectiveLines.map((c) => ({
    Price: c.priceTiyin,           // продажная сумма ДО скидки за всё quantity
    Discount: c.discountTiyin,     // размер скидки в тийинах (0 если без скидки)
    Barcode: c.esfItem.barcode ?? '0',
    Amount: c.quantity,
    // VAT уже пересчитан в matcher с учётом скидки = (price-discount) × % / (100+%)
    VAT: c.vatTiyin,
    Name: c.esfItem.name,
    Other: 0,
    // 🎯 ИМЯ ПОЛЕЙ ПОДТВЕРЖДЕНО реальной фискализацией с TerminalID
    // VG343420011189 в 0.10.12: spic = MXIK, packageCode = код упаковки.
    // Источник имени `spic`: docs.epos.uz/ru/mobile-api/receipts-sale.
    // НЕ менять без проверки — иначе MXIK перестанет доходить до ОФД.
    spic: c.esfItem.class_code,
    // package_code опционален: если его нет — шлём '' (E-POS трактует
    // отсутствие как «не задано», E-014 только при НЕВЕРНОМ коде).
    // null/undefined в JSON мог бы сериализоваться как `null` —
    // нормализуем к пустой строке.
    packageCode: c.esfItem.package_code || '',
    VATPercent: c.esfItem.vat_percent,
    OwnerType: c.esfItem.owner_type,
  }))

  // Тип банковской карты → ОФД (в кабинете soliq это «Банк картаси тури»).
  // Раньше выбор кассира только печатался на ленте, а в ОФД уходило пусто —
  // и налоговая проставляла «Шахсий» ВСЕМ чекам, включая корпоративные.
  // Бухгалтер правил каждый такой чек руками в кабинете. Шлём только когда
  // карточная оплата реально была: для чисто наличного чека поле не имеет
  // смысла. Ключ дублируем в двух написаниях — точное имя для JSON-RPC не
  // задокументировано, а лишний ключ Communicator игнорирует.
  const cardTypeMapRpc: Record<'fiz' | 'corp', 1 | 2> = { corp: 1, fiz: 2 }
  const extraInfoRpc: JsonRpcExtraInfo | undefined =
    receivedCard > 0 && cardKind ? { cardType: cardTypeMapRpc[cardKind] } : undefined

  const receipt: JsonRpcReceipt = {
    // Go-style "2026-05-01 15:30:00" с ПРОБЕЛОМ. ISO с T парсер
    // Communicator не понимает: "cannot parse \"T05:47:34\" as \" \"".
    // Локальное время (а не UTC) — Communicator работает в TZ терминала.
    Time: formatGoTime(new Date()),
    Items: items,
    ReceivedCash: receivedCash,
    ReceivedCard: receivedCard,
    ...(extraInfoRpc
      ? { ExtraInfo: extraInfoRpc, extraInfo: extraInfoRpc }
      : {}),
  }

  const client = new JsonRpcEposClient({ url })
  const requestJson = JSON.stringify({
    jsonrpc: '2.0',
    method: 'Api.SendSaleReceipt',
    params: { Receipt: receipt },
  })

  // Полный дамп ЗАПРОСА в логи — без этого ошибки от Communicator
  // («illegal argument» и т.п.) непонятно к какому полю относятся.
  await log.info('fiscalize', 'Отправляю Api.SendSaleReceipt в Communicator', {
    url,
    request: receipt,
    itemsCount: receipt.Items.length,
  })

  let answer
  try {
    answer = await sendSaleWithCardRetry(client, receipt, url)
  } catch (e) {
    // При ошибке тоже дампим всё — request + текст ошибки + любой data из JSON-RPC.
    const eposError = e as { code?: number; data?: unknown; message?: string }
    await log.error('fiscalize', 'JSON-RPC EPOS вернул ошибку', {
      error: e instanceof Error ? e.message : String(e),
      url,
      jsonRpcCode: eposError.code,
      jsonRpcData: eposError.data,
      request: receipt,
      requestJson,
    })
    throw e
  }

  // Успех — полный ответ тоже в логи на уровне info, чтобы потом
  // можно было сравнить с тем что уехало в ОФД.
  await log.info('fiscalize', 'JSON-RPC EPOS успешно ответил', {
    response: answer,
  })

  const fiscal: FiscalReceiptInfo = {
    TerminalID: answer.TerminalID,
    ReceiptSeq: answer.ReceiptSeq,
    DateTime: typeof answer.DateTime === 'string'
      ? answer.DateTime
      : new Date(answer.DateTime).toISOString(),
    FiscalSign: answer.FiscalSign,
    AppletVersion: answer.AppletVersion,
    QRCodeURL: answer.QRCodeURL,
  }
  return { fiscal, requestJson }
}

/** Пауза перед повтором: карте нужно время отпустить занятый канал. */
const CARD_RETRY_DELAY_MS = 1_500

/**
 * Отправка продажи с ОДНИМ автоповтором при «cannot connect card».
 *
 * Повторяем ТОЛЬКО эту ошибку и ТОЛЬКО один раз. Обоснование безопасности:
 * фискальную подпись ставит сама карта, поэтому «не смог подключиться к
 * карте» означает, что подписывать было нечем и в ОФД не ушло ничего —
 * дубля повтор не создаст. Косвенно это подтверждает и практика: кассиры
 * Дон бозори неделю жали повтор руками по 2–4 раза, и за 300 чеков номера
 * идут подряд, без единого дубля.
 *
 * Любая другая ошибка пробрасывается сразу: вслепую повторять фискализацию
 * нельзя — там, где ответ потерялся уже ПОСЛЕ отправки в ОФД, повтор дал бы
 * второй чек на ту же покупку.
 *
 * Повтор идёт ДО releaseRemote в вызывающем catch — резерв на складе всё
 * это время держится, поэтому второй попытке не с кем гоняться за остатком.
 */
export async function sendSaleWithCardRetry(
  client: JsonRpcEposClient,
  receipt: JsonRpcReceipt,
  url: string,
): Promise<JsonRpcFiscalAnswer> {
  try {
    return await client.sendSaleReceipt(receipt)
  } catch (e) {
    const err = e as { code?: number; data?: unknown; message?: string }
    const dataStr = typeof err.data === 'string' ? err.data : JSON.stringify(err.data ?? '')
    if (!isCardNotConnectedError(err.message ?? String(e), dataStr)) throw e

    await log.warn(
      'fiscalize',
      'Карта не отозвалась — повторяю отправку один раз через 1.5 сек',
      { url },
    )
    await new Promise((resolve) => setTimeout(resolve, CARD_RETRY_DELAY_MS))

    const answer = await client.sendSaleReceipt(receipt)
    // Явный след в телеметрии: сколько чеков спас автоповтор и не растёт ли
    // частота — рост означает, что USB-модуль на кассе пора менять.
    await log.error(
      'fiscalize',
      'Карта не отозвалась с первого раза, но автоповтор прошёл — проверьте USB-модуль ККМ',
      { url, fiscalSign: answer.FiscalSign },
    )
    return answer
  }
}

// ── Helpers ────────────────────────────────────────────────────────

async function persistMatch(
  build: BuildMatchResult,
  effectiveLines: FiscalLine[],
  opts: FiscalizeOptions,
): Promise<{ msReceiptId: number; matchDbId: number | null }> {
  let msReceiptId: number
  if (opts.msReceiptId) {
    msReceiptId = opts.msReceiptId
  } else {
    msReceiptId = await upsertMsReceipt({
      ms_id: build.receipt.id,
      ms_name: build.receipt.name,
      ms_moment: 0,
      ms_sum_tiyin: build.receipt.sum,
      raw_json: JSON.stringify(build.receipt),
      fetched_at: Math.floor(Date.now() / 1000),
    })
  }

  // В match_items сохраняем сумму К ОПЛАТЕ (price - discount) — то что
  // покупатель реально заплатил по этой позиции. discount как отдельное
  // поле в схеме БД сейчас нет, но это фиксируется в request_json.
  // В holistic-режиме сохраняем именно фискальные строки (holistic.lines)
  // — они и есть то, что ушло в ОФД.
  const matchItems = effectiveLines.map((c) => ({
    esf_item_id: c.esfItem.id,
    quantity: c.quantity,
    price_tiyin: c.priceTiyin - c.discountTiyin,
    vat_tiyin: c.vatTiyin,
  }))

  // В holistic-режиме strategy на уровне match — это 'price-bucket' по сути
  // (подбор по цене с подменой ИКПУ), хотя реально это глобальный coin-change.
  // Чтобы не плодить новый enum в БД, помечаем как 'price-bucket' для
  // отчётности (см. MatchStrategy). UI знает истинный режим через
  // build.mode и показывает «holistic».
  const strategyForDb =
    build.mode === 'holistic' ? 'price-bucket' : build.overallStrategy

  const matchDbId =
    matchItems.length > 0
      ? await createMatch({
          ms_receipt_id: msReceiptId,
          strategy: strategyForDb,
          total_tiyin: build.matchedTotalTiyin,
          diff_tiyin: build.totalDiffTiyin,
          items: matchItems,
        })
      : null

  return { msReceiptId, matchDbId }
}

interface CompanySettings {
  name: string
  inn: string
  address: string
  phone: string | null
}

async function readCompanySettings(): Promise<CompanySettings> {
  const name = await getSetting(SettingKey.CompanyName)
  const inn = await getSetting(SettingKey.CompanyInn)
  const address = await getSetting(SettingKey.CompanyAddress)
  const phone = await getSetting(SettingKey.CompanyPhone)

  if (!name || !inn || !address) {
    throw new Error(
      'Реквизиты компании не заполнены (для legacy /uzpos API). Откройте «Настройки».',
    )
  }
  return { name, inn, address, phone }
}
