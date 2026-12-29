// Фискализация через Pospoint: перевод нашего чека в их формат, отправка с
// защитой от двойного пробития, возврат, X/Z-отчёт и понятные кассиру ошибки.
//
// Наш чек (подбор) хранит строки как «сумма за всё количество до скидки» в
// тийинах. Pospoint ждёт цену ЗА ЕДИНИЦУ в сумах и скидку суммой на строку.
// Цену за единицу округляем вверх до ЦЕЛОГО сума (на ленте нет тийинов, и
// касса не теряет тийин на неточном двоичном представлении), излишек — в
// скидку строки: сумма чека совпадает до тийина. Проверено на 4 845 реальных
// чеках: ни одного нарушения правил кассы ни для продажи, ни для возврата.
//
// В fiscal_receipts.request_json кладём и то, что ушло в Pospoint (без
// ключа кассы), и тот же чек в нашем общем виде (`receipt`, как у
// FiscalDriveService) — его читают История, возвраты и синк продаж.
//
// Неизвестный исход (нет ответа, обрыв, сбой ФМ) не значит «не пробит»:
// попытка остаётся в журнале (SettingKey.PospointPending), и следующий
// запуск того же документа сначала спрашивает Pospoint, пробит ли он.
//
// Схема «Автоввод» (Pospoint с декабря 2026) — отдельный путь: чек оформляет
// кассир в окне Pospoint, признака в ответе нет. Узнаём её перед каждым чеком
// (detectPospointScheme). Отправка — sendByCashier: сначала предчеком
// (registerPreReceipt), его судьбу Pospoint говорит сам (getPreReceiptStatus), а
// состав и оплату сохраняем, как оформил кассир (keepIssued). Нет этих методов
// (переходный режим) — старым методом (registerByCashier); тогда неизвестный исход
// разбирает кассир, а касса сверяет его ответ с X-отчётом (pospointEvidence,
// pospoint-settle.ts).

import { getSetting, setSetting, SettingKey } from '@/lib/db'
import { log } from '@/lib/log'
import { formatGoTime, type JsonRpcZReportInfo } from './jsonrpc-client'
import {
  isPospointMethodGone,
  isPospointOutcomeUnknown,
  POSPOINT_CASHIER_TIMEOUT_MS,
  POSPOINT_PRE_POLL_MS,
  POSPOINT_TEST_KEY,
  PospointBadResponseError,
  PospointClient,
  PospointError,
  PospointNoAnswerError,
  PospointUnavailableError,
  preReceiptStateOf,
  type PospointPreRefundItem,
  type PospointPreRefundParams,
  type PospointPreResult,
  type PospointPreSaleItem,
  type PospointPreSaleParams,
  type PospointReceiptAnswer,
  type PospointRefundItem,
  type PospointRefundParams,
  type PospointSaleItem,
  type PospointSaleParams,
  type PospointScheme,
  type PospointWaitOptions,
  type PospointXReport,
  type PospointZReport,
} from './pospoint-client'
import { marksNeeded, type MarkLine } from './marking'
import type { FiscalReceiptInfo } from './types'
import {
  AUTO_INPUT_SWITCH,
  diagnosisTexts,
  getLastPospointDiagnosis,
  isPospointNewScheme,
  setPospointNewScheme,
} from './pospoint-probe'
import {
  beginPospointWait,
  endPospointWait,
  isPospointSign,
  notifyPospointUi,
  openPospointResolve,
  payCheckOfPospointSign,
  pospointSignOf,
  postponePospointWait,
} from './pospoint-autoinput'
import { PAY_TOLERANCE_TIYIN, preReceiptSkus, readPreActual, type PreActual, type PreSent } from './pospoint-prereceipt'

// ── Ошибки ────────────────────────────────────────────────────────────────

/** Ошибка, текст которой показываем кассиру как есть (см. error-message.ts). */
export class PospointUserError extends Error {
  readonly userFacing = true
  constructor(
    message: string,
    readonly codes: number[] = [],
  ) {
    super(message)
    this.name = 'PospointUserError'
  }
}

/**
 * Пробит ли чек — неизвестно. Попытка остаётся в журнале; повтор того же
 * документа сначала спросит Pospoint и второй чек не пробьёт.
 */
export class PospointOutcomeUnknownError extends PospointUserError {
  readonly outcomeUnknown = true
  constructor(
    message: string,
    codes: number[] = [],
    /** ФМ, судя по X-отчёту, мог подписать чек без записи в Pospoint. */
    readonly fmMaySigned = false,
    /**
     * Номер документа, исход которого Pospoint сказать не может («Автоввод»):
     * оформлен ли чек, смотрит кассир — для него открывается окно разбора.
     */
    readonly manualFor: string | null = null,
  ) {
    super(message, codes)
    this.name = 'PospointOutcomeUnknownError'
  }
}

// ── Версия апплета ФМ ─────────────────────────────────────────────────────

/**
 * Одни и те же коды ФМ значат разное на апплетах 3 и 4 (36912, 36913, 36897).
 * Версию узнаёт фоновая проверка (checkFmStatus); null — ещё не знаем.
 */
let knownApplet: string | null = null

export function setPospointApplet(v: string | null | undefined): void {
  if (v) knownApplet = String(v)
}

function isApplet4(): boolean | null {
  return knownApplet ? /^0?4/.test(knownApplet) : null
}

// ── Строка чека ───────────────────────────────────────────────────────────

/** То, что нужно от строки подбора (MatchCandidate и HolisticLine подходят как есть). */
export interface PospointLine {
  esfItem: {
    id: number
    server_item_id: number | null
    name: string
    class_code: string
    package_code: string | null
    owner_type: number | null
    vat_percent: number
    barcode: string | null
  }
  /** Тысячные: 1000 = 1 шт. */
  quantity: number
  /** Сумма строки до скидки, тийины. */
  priceTiyin: number
  discountTiyin: number
  /** Коды маркировки отсканированных штук. */
  markCodes?: string[]
}

export interface PospointUnit {
  packageCode: number
  unit: string
}

/** Строка в нашем общем виде — как у FiscalDriveService (см. request-json.ts). */
export interface StoredReceiptItem {
  Name: string
  SPIC: string
  Amount: number
  Price: number
  Discount: number
  VAT: number
  VATPercent: number
  Barcode: string
  PackageCode: string
  OwnerType: 0 | 1 | 2
  /** Коды маркировки проданных или возвращённых штук. */
  Labels?: string[]
}

const VALID_TAX = [0, 6, 12]

function vatIncluded(totalTiyin: number, percent: number): number {
  if (percent <= 0) return 0
  return Math.round((totalTiyin * percent) / (100 + percent))
}

function ownerTypeOf(v: number | null | undefined): 0 | 1 | 2 {
  return v === 1 || v === 2 ? v : 0
}

function barcodeOf(v: string | null | undefined): string | undefined {
  const b = (v ?? '').trim()
  return b && b !== '0' ? b : undefined
}

/**
 * Строка подбора → позиция Pospoint + та же строка в нашем общем виде.
 *
 * Цена за единицу — вверх до целого сума, излишек уходит в скидку:
 * price × amount − discount равно сумме строки до тийина.
 */
export function toPospointItem(line: PospointLine, unit: PospointUnit): {
  item: PospointSaleItem
  stored: StoredReceiptItem
} {
  const { esfItem } = line
  const name = esfItem.name
  const q = line.quantity
  if (!(q > 0)) throw new PospointUserError(`У товара «${name}» количество ${q / 1000} — так пробить нельзя.`)
  if (!VALID_TAX.includes(esfItem.vat_percent)) {
    throw new PospointUserError(
      `У товара «${name}» ставка НДС ${esfItem.vat_percent}% — Pospoint принимает только 0, 6 или 12 %.`,
    )
  }
  if (!/^\d{17}$/.test(esfItem.class_code ?? '')) {
    throw new PospointUserError(
      `У товара «${name}» ИКПУ «${esfItem.class_code ?? ''}» — нужно 17 цифр. Исправьте приход в админке.`,
    )
  }
  if (!(line.priceTiyin > 0)) throw new PospointUserError(`У товара «${name}» нулевая цена — так пробить нельзя.`)
  if (line.discountTiyin < 0 || line.discountTiyin > line.priceTiyin) {
    throw new PospointUserError(`У товара «${name}» скидка больше цены строки — так пробить нельзя.`)
  }

  let unitTiyin: number
  let grossTiyin: number
  if (q % 1000 === 0) {
    const pcs = q / 1000
    unitTiyin = Math.ceil(line.priceTiyin / (pcs * 100)) * 100
    grossTiyin = unitTiyin * pcs
  } else {
    // Весовой товар: цена за единицу тоже целыми сумами; сумму строки
    // округляем вниз — она всё равно не меньше суммы подбора.
    unitTiyin = Math.ceil((line.priceTiyin * 1000) / q / 100) * 100
    grossTiyin = Math.floor((unitTiyin * q) / 1000)
  }
  const discountTiyin = line.discountTiyin + (grossTiyin - line.priceTiyin)
  const barcode = barcodeOf(esfItem.barcode)

  const item: PospointSaleItem = {
    name,
    unit: unit.unit,
    packageCode: unit.packageCode,
    mxik: esfItem.class_code,
    ownerType: ownerTypeOf(esfItem.owner_type),
    amount: q / 1000,
    price: unitTiyin / 100,
    taxPercent: esfItem.vat_percent,
    ...(discountTiyin > 0 ? { discount: discountTiyin / 100 } : {}),
    ...(barcode ? { barcode } : {}),
    ...(line.markCodes?.length ? { mkCode: line.markCodes } : {}),
  }
  const stored: StoredReceiptItem = {
    Name: name,
    SPIC: esfItem.class_code,
    Amount: q,
    Price: grossTiyin,
    Discount: discountTiyin,
    VAT: vatIncluded(grossTiyin - discountTiyin, esfItem.vat_percent),
    VATPercent: esfItem.vat_percent,
    Barcode: barcode ?? '0',
    PackageCode: String(unit.packageCode || ''),
    OwnerType: ownerTypeOf(esfItem.owner_type),
    ...(line.markCodes?.length ? { Labels: line.markCodes } : {}),
  }
  return { item, stored }
}

const CARD_TYPE: Record<'fiz' | 'corp', 1 | 2> = { corp: 1, fiz: 2 }

export interface PospointSaleBuild {
  params: PospointSaleParams
  /** Для fiscal_receipts.request_json — без ключа кассы. */
  requestJson: string
  /** Строки в нашем общем виде — то, что реально ушло в ОФД (для печати). */
  stored: StoredReceiptItem[]
}

/** Собрать продажу. Суммы оплаты — тийины, как во всей программе. */
export function buildPospointSale(input: {
  lines: PospointLine[]
  unitOf: (line: PospointLine) => PospointUnit
  receivedCash: number
  receivedCard: number
  cardKind?: 'fiz' | 'corp'
  payCheckNumber: string
  now?: Date
}): PospointSaleBuild {
  const converted = input.lines.map((l) => toPospointItem(l, input.unitOf(l)))
  const total = converted.reduce((s, c) => s + c.stored.Price - c.stored.Discount, 0)
  const paid = input.receivedCash + input.receivedCard
  if (Math.abs(total - paid) > 1) {
    throw new Error(`Pospoint: сумма позиций ${total} ≠ оплате ${paid} (тийины) — чек не отправлен`)
  }
  const params: PospointSaleParams = {
    items: converted.map((c) => c.item),
    byCash: input.receivedCash / 100,
    byCard: input.receivedCard / 100,
    type: 'SALE',
    payCheckNumber: input.payCheckNumber,
    print: false,
    ...(converted.some((c) => c.item.mkCode) ? { mkDetailed: true } : {}),
    ...(input.receivedCard > 0 && input.cardKind ? { cardType: CARD_TYPE[input.cardKind] } : {}),
  }
  const stored = converted.map((c) => c.stored)
  const requestJson = JSON.stringify({
    backend: 'pospoint',
    method: 'registerSaleFull',
    payCheckNumber: input.payCheckNumber,
    params,
    receipt: {
      Time: formatGoTime(input.now ?? new Date()),
      ReceivedCash: input.receivedCash,
      ReceivedCard: input.receivedCard,
      Items: stored,
    },
  })
  return { params, requestJson, stored }
}

/** Та же продажа предчеком: у строк — наш артикул, печатает Pospoint сам. */
function preSaleOf(built: PospointSaleBuild, lines: PospointLine[]): { params: PospointPreSaleParams; requestJson: string } {
  const skus = preReceiptSkus(lines.map((l) => l.esfItem))
  const { items, byCash, byCard, payCheckNumber, cardType, mkDetailed } = built.params
  const params: PospointPreSaleParams = {
    payCheckNumber,
    type: 'SALE',
    items: items.map((it, i): PospointPreSaleItem => ({ sku: skus[i]!, ...it })),
    byCash,
    byCard,
    ...(cardType ? { cardType } : {}),
    ...(mkDetailed ? { mkDetailed } : {}),
  }
  return { params, requestJson: withMethod(built.requestJson, 'sendPreReceipt', params) }
}

/** request_json той же операции, но отправленной другим методом. */
function withMethod(requestJson: string, method: string, params: object): string {
  return JSON.stringify({ ...(JSON.parse(requestJson) as object), method, params })
}

/** «20260516095418» — как хранится fiscal_datetime у других бэкендов. */
export function formatFiscalDateTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  )
}

export function mapPospointAnswer(a: PospointReceiptAnswer): FiscalReceiptInfo {
  return {
    TerminalID: a.fmNo ?? '',
    // Номер чека Pospoint — по нему же потом делается возврат. 0 — номера не
    // знаем: у предчека вместо него номер чека ФМ (по нему чек ищут на soliq.uz,
    // а возвращают по нашему номеру документа), у чека, который кассир
    // подтвердил сам, — пусто.
    ReceiptSeq: a.id > 0 ? String(a.id) : a.preReceipt && a.fmReceiptSeq ? String(a.fmReceiptSeq) : '',
    DateTime: formatFiscalDateTime(a.time ? new Date(a.time) : new Date()),
    FiscalSign: a.fiscalSign ?? '',
    QRCodeURL: a.url ?? '',
    // Сырой ответ кассы — в response_json, для сверки (kkmNo, время и т.п.).
    Raw: a,
  }
}

/** Через какую программу пробит чек — по формату его request_json. */
export function fiscalFormatOf(requestJson: string): 'pospoint' | 'fiscaldrive' | 'epos' | 'unknown' {
  try {
    const p = JSON.parse(requestJson) as { backend?: string; factoryId?: unknown; params?: { Receipt?: unknown } }
    if (p.backend === 'pospoint') return 'pospoint'
    if (p.factoryId !== undefined) return 'fiscaldrive'
    if (p.params?.Receipt) return 'epos'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

function parseStored(requestJson: string): {
  method?: string
  payCheckNumber?: string
  params?: Omit<PospointSaleParams, 'items'> & { items?: Array<PospointSaleItem & { sku?: string }> }
  receipt?: { ReceivedCash?: number; ReceivedCard?: number; Items?: StoredReceiptItem[] }
} {
  try {
    return JSON.parse(requestJson) as ReturnType<typeof parseStored>
  } catch {
    return {}
  }
}

/** Чек печатает сам Pospoint («Автоввод»): нашу ленту не печатаем. */
export function isPrintedByPospoint(requestJson: string): boolean {
  if (fiscalFormatOf(requestJson) !== 'pospoint') return false
  const { method, params } = parseStored(requestJson)
  return method === 'sendPreReceipt' || method === 'sendRefundPreReceipt' || params?.print === true
}

/** Строки, которые реально ушли в ОФД, — из сохранённого request_json. */
export function storedItemsOf(requestJson: string): StoredReceiptItem[] {
  return parseStored(requestJson).receipt?.Items ?? []
}

// ── Единицы измерения ─────────────────────────────────────────────────────

interface UnitsCacheEntry {
  at: number
  packages: Array<{ code: number; name: string }>
  /** Справочник не знает этот ИКПУ — повторяем не чаще раза в сутки. */
  miss?: boolean
  /** Больше 0 — товар маркированный, без кода маркировки его не пробить. */
  label?: number
}
interface UnitsCache {
  [mxik: string]: UnitsCacheEntry
}

/** Справочник tasnif меняется редко — обновляем раз в месяц, промахи — раз в сутки. */
const UNITS_TTL_SEC = 30 * 24 * 3600
const UNITS_MISS_TTL_SEC = 24 * 3600
/** Маркировку вводят по новым группам товаров — признак фоном перечитываем раз в сутки. */
export const LABEL_REFRESH_SEC = 24 * 3600

async function loadUnitsCache(): Promise<UnitsCache> {
  try {
    const raw = await getSetting(SettingKey.PospointUnitsCache)
    return raw ? (JSON.parse(raw) as UnitsCache) : {}
  } catch {
    return {}
  }
}

/**
 * Дотянуть из справочника единицы для ИКПУ, которых нет в кэше. Берём только
 * точное совпадение ИКПУ — чужие единицы хуже, чем никаких. Ошибки справочника
 * не роняют продажу: останется запасной вариант (см. pickUnit).
 */
export async function ensureUnits(
  client: PospointClient,
  mxiks: string[],
  opts: {
    maxFetch?: number
    timeoutMs?: number
    stopOnOutage?: boolean
    /** Дотянуть и признак маркировки: в записях до 0.15 его нет. */
    labels?: boolean
    /** Перечитать записи старше этого. */
    maxAgeSec?: number
    /** Перечитать, даже если запись свежая. */
    force?: boolean
    onError?: (e: unknown) => void
  } = {},
): Promise<UnitsCache> {
  const cache = await loadUnitsCache()
  const now = Math.floor(Date.now() / 1000)
  const stale = (e: UnitsCacheEntry | undefined) =>
    !e ||
    opts.force ||
    now - e.at > Math.min(e.miss ? UNITS_MISS_TTL_SEC : UNITS_TTL_SEC, opts.maxAgeSec ?? Infinity) ||
    (!!opts.labels && e.label === undefined)
  const missing = [...new Set(mxiks)].filter((m) => m && stale(cache[m]))
  let changed = false
  for (const mxik of missing.slice(0, opts.maxFetch ?? missing.length)) {
    try {
      const found = await client.getMxikInfo(mxik, opts.timeoutMs)
      const entry = found.find((f) => f.mxik === mxik)
      const prev = cache[mxik]
      if (!entry?.packages?.length && prev?.packages.length && !opts.force) {
        // Справочник промолчал о том, что уже знал: единицы и признак не теряем.
        cache[mxik] = { ...prev, at: now, label: entry?.label ?? prev.label ?? 0 }
        changed = true
        continue
      }
      cache[mxik] = entry?.packages?.length
        ? {
            at: now,
            packages: entry.packages.map((p) => ({ code: p.code, name: (p.nameRu ?? p.nameLat ?? p.nameUz ?? '').trim() })),
            label: entry.label ?? 0,
          }
        : { at: now, packages: [], miss: true, label: entry?.label ?? 0 }
      changed = true
    } catch (e) {
      opts.onError?.(e)
      if (opts.stopOnOutage && (e instanceof PospointUnavailableError || e instanceof PospointNoAnswerError)) break
    }
  }
  if (changed) {
    await setSetting(SettingKey.PospointUnitsCache, JSON.stringify(cache)).catch(() => {})
  }
  return cache
}

/**
 * Единица для строки. Код — наш (из прихода), название — из справочника.
 * Нет кода — берём из справочника («шт», если вариантов несколько). Совсем
 * ничего — код 0 и «шт»: такой чек ОФД примет, но без единицы измерения,
 * и бухгалтер правит его руками на soliq.uz — поэтому об этом пишем error.
 *
 * `strict` — для «Автоввода»: Pospoint сам сверяет единицу со справочником и чужую
 * не примет (14825), поэтому вместо неё берём единицу из справочника.
 */
export function pickUnit(
  cache: UnitsCache,
  mxik: string,
  packageCode: string | null,
  strict = false,
): PospointUnit & { note?: string; bad?: boolean } {
  const packages = cache[mxik]?.packages ?? []
  const code = Number.parseInt((packageCode ?? '').trim(), 10)
  if (Number.isFinite(code) && code > 0) {
    const name = packages.find((p) => p.code === code)?.name
    if (name) return { packageCode: code, unit: name }
    if (strict && packages.length) {
      const u = packages.find((p) => p.name.toLowerCase() === 'шт') ?? packages[0]!
      return {
        packageCode: u.code,
        unit: u.name || 'шт',
        note: `код единицы ${code} не из справочника для этого ИКПУ — взят ${u.code}`,
        bad: true,
      }
    }
    return packages.length
      ? { packageCode: code, unit: 'шт', note: `код единицы ${code} не из справочника для этого ИКПУ`, bad: true }
      : { packageCode: code, unit: 'шт', note: `нет названия единицы для кода ${code}` }
  }
  const byName = packages.find((p) => p.name.toLowerCase() === 'шт') ?? packages[0]
  if (byName) {
    return { packageCode: byName.code, unit: byName.name || 'шт', note: 'код единицы взят из справочника' }
  }
  return { packageCode: 0, unit: 'шт', note: 'нет кода единицы — в ОФД уйдёт без единицы измерения', bad: true }
}

/**
 * Какие строки маркированные (`marks` — сколько кодов нужно). Признак — из
 * справочника Pospoint. Справочник не ответил, а раньше про этот ИКПУ не
 * спрашивали — ошибка: наугад маркированный товар мог бы уйти без кода.
 */
export async function findMarkedLines(
  client: PospointClient,
  lines: Array<{ index: number; name: string; mxik: string; packageCode: string | null; quantity: number }>,
  op: 'sale' | 'refund',
): Promise<MarkLine[]> {
  let cause: unknown
  const cache = await ensureUnits(
    client,
    lines.map((l) => l.mxik),
    { timeoutMs: 8_000, stopOnOutage: true, labels: true, onError: (e) => (cause = e) },
  )
  const marked: MarkLine[] = []
  const unknown: string[] = []
  for (const { index, name, mxik, packageCode, quantity } of lines) {
    const label = cache[mxik]?.label
    if (label === undefined) unknown.push(name)
    else if (label > 0) {
      marked.push({ index, name, mxik, packageCode: pickUnit(cache, mxik, packageCode, true).packageCode, need: marksNeeded(quantity) })
    }
  }
  if (!unknown.length) return marked
  // Pospoint выключен или не принял ключ — кассиру нужна эта причина, а не её следствие.
  if (cause instanceof PospointUnavailableError || (cause instanceof PospointError && cause.has(14800, -10, -12, -555))) {
    throw toUserError(cause, op)
  }
  await log.error('fiscalize', 'Pospoint: справочник не сказал, маркированный ли товар, — чек или возврат остановлен', {
    op,
    items: unknown,
    error: cause instanceof Error ? cause.message : String(cause),
  })
  throw new PospointUserError(
    `Не удалось узнать, нужен ли код маркировки: ${unknown.map((n) => `«${n}»`).join(', ')}. ` +
      `${op === 'sale' ? 'Чек не пробит' : 'Возврат не оформлен'}. Проверьте интернет и нажмите ещё раз.`,
  )
}

/** Плохие единицы — error на сервер, не чаще раза в сутки на ИКПУ. */
const unitErrorAt = new Map<string, number>()

async function reportUnitProblems(problems: Array<{ name: string; mxik: string; note: string }>): Promise<void> {
  const now = Date.now()
  const fresh = problems.filter((p) => now - (unitErrorAt.get(p.mxik) ?? 0) > 24 * 3600 * 1000)
  if (!fresh.length) return
  for (const p of fresh) unitErrorAt.set(p.mxik, now)
  await log.error('fiscalize', 'Pospoint: у товаров нет верной единицы измерения — дозаполните код упаковки в приходах', {
    items: fresh,
  })
}

// ── Настройки и клиент ────────────────────────────────────────────────────

export async function getPospointClient(opts: { background?: boolean } = {}): Promise<PospointClient> {
  const key = ((await getSetting(SettingKey.PospointKey)) ?? '').trim()
  if (!key) {
    throw new PospointUserError('Не задан ключ кассы Pospoint. Настройки → Pospoint → «Ключ кассы».')
  }
  if (key === POSPOINT_TEST_KEY) {
    // Тестовый ключ из документации: касса отвечает случайными данными, в
    // ФМ и ОФД ничего не уходит — а мы считали бы чек пробитым.
    throw new PospointUserError(
      'Указан тестовый ключ Pospoint из документации — с ним чеки не фискализируются. Вставьте ключ этой кассы, выданный Pospoint.',
    )
  }
  const baseUrl = (await getSetting(SettingKey.PospointUrl)) ?? undefined
  return new PospointClient({ baseUrl, key, background: opts.background })
}

// ── Схема приёма чеков ────────────────────────────────────────────────────

/**
 * По какой схеме Pospoint принимает чеки сейчас. Обновление Pospoint меняет её
 * без предупреждения, поэтому спрашиваем перед каждым чеком. Не узнали — берём
 * последнюю известную, а её нет — старую. Смену схемы пишем в журнал на сервер.
 */
export async function detectPospointScheme(client: PospointClient): Promise<PospointScheme> {
  const saved = await getSetting(SettingKey.PospointScheme).catch(() => null)
  const seen = await client.detectScheme()
  setPospointNewScheme((seen ?? saved) === 'auto')
  if (!seen) return saved === 'auto' ? 'auto' : 'old'
  if (seen !== saved) {
    await setSetting(SettingKey.PospointScheme, seen).catch(() => {})
    await log.info(
      'pospoint.status',
      seen === 'auto'
        ? 'Pospoint работает по новой схеме «Автоввод»: чек оформляет кассир в окне Pospoint'
        : 'Pospoint работает по старой схеме: чек пробивает сам',
      { event: 'scheme', scheme: seen },
    )
  }
  return seen
}

// ── Фискальный модуль передан Pospoint ────────────────────────────────────

/**
 * Кассир уже работал с ФМ через Pospoint (чек, смена, «Проверить
 * подключение») — значит, старая программа выключена. До этого фоновая
 * проверка ФМ не трогает: сразу после переключения им ещё может владеть
 * старая программа, а checkFmStatus на апплете 4 привязывает ФМ к кассе.
 * Сбрасывается при каждом переключении программы (Настройки).
 */
export async function isPospointFmHandedOver(): Promise<boolean> {
  return (await getSetting(SettingKey.PospointFmHandedOver).catch(() => null)) === 'true'
}

export async function markPospointFmHandedOver(): Promise<void> {
  if (await isPospointFmHandedOver()) return
  await setSetting(SettingKey.PospointFmHandedOver, 'true').catch(() => {})
}

// ── Журнал попыток с неизвестным исходом ──────────────────────────────────

export interface PendingAttempt {
  kind: 'sale' | 'refund'
  /** Отпечаток того, что пытались пробить (строки + оплата) — заметить подмену. */
  inputFp: string
  requestJson: string
  /** Всё, что нужно, чтобы довести попытку до конца (план чека / строки возврата). */
  snapshot: unknown
  at: number
  /** X-отчёт сдвинулся без записи в Pospoint — снимать только вручную. */
  fmMaySigned?: boolean
  /** Когда фоновая проверка последний раз сообщала о попытке. */
  reportedAt?: number
  /**
   * Резервы остатков, которые подтверждаются этим чеком. Пишутся ДО confirm:
   * упадёт запись чека в БД — повтор подтвердит эти же резервы (confirm по
   * резерву идемпотентен), а не спишет остатки второй раз.
   */
  reservations?: Array<{ reservation_id: string }>
  /** Отправлен по схеме «Автоввод»: старого поиска по номеру нет. */
  autoInput?: boolean
  /** Отправлен предчеком (sendPreReceipt): его судьбу Pospoint скажет сам. */
  pre?: boolean
  /** Предчек оформлен: состав и оплата, как сделал кассир (см. keepIssued). */
  actual?: PreActual
  /** Что сказать кассиру о расхождении, когда чек сохранится. */
  warning?: string
  /** Счётчики смены до отправки — по ним сверяем, оформлен ли чек. */
  before?: XSnap
  /**
   * «Автоввод»: ответ Pospoint (или кассир подтвердил чек сам). Второй раз
   * спросить нельзя, поэтому пишем сразу: упадёт запись чека в базу или
   * программу закроют — чек сохранится отсюда.
   */
  answer?: PospointReceiptAnswer
}

// Записи журнала сами не истекают: каждая — либо чек в ОФД, которого у нас
// нет, либо документ, заблокированный до сверки. Снимает их только разбор
// (кассир, фоновая проверка) или администратор.
type Journal = Record<string, PendingAttempt>

async function loadJournal(): Promise<Journal> {
  try {
    const raw = await getSetting(SettingKey.PospointPending)
    return raw ? (JSON.parse(raw) as Journal) : {}
  } catch {
    return {}
  }
}

async function saveJournal(j: Journal): Promise<void> {
  await setSetting(SettingKey.PospointPending, JSON.stringify(j))
  notifyPospointUi()
}

export async function getPendingAttempt(payCheckNumber: string): Promise<PendingAttempt | null> {
  return (await loadJournal())[payCheckNumber] ?? null
}

export async function listPendingAttempts(): Promise<Array<[string, PendingAttempt]>> {
  return Object.entries(await loadJournal())
}

/**
 * Журнал — одна настройка, и правится он «прочитал → изменил → записал».
 * Правки идут строго по одной: иначе фоновая проверка, отметив свою запись,
 * затёрла бы попытку, которую кассир записал между её чтением и записью.
 */
let journalTail: Promise<unknown> = Promise.resolve()

function mutateJournal(change: (j: Journal) => boolean): Promise<void> {
  const run = async () => {
    const j = await loadJournal()
    if (change(j)) await saveJournal(j)
  }
  const next = journalTail.then(run, run)
  journalTail = next.catch(() => {})
  return next
}

export function setPendingAttempt(payCheckNumber: string, a: PendingAttempt): Promise<void> {
  return mutateJournal((j) => {
    j[payCheckNumber] = a
    return true
  })
}

export function updatePendingAttempt(payCheckNumber: string, patch: Partial<PendingAttempt>): Promise<void> {
  return mutateJournal((j) => {
    if (!j[payCheckNumber]) return false
    j[payCheckNumber] = { ...j[payCheckNumber]!, ...patch }
    return true
  })
}

export function clearPendingAttempt(payCheckNumber: string): Promise<void> {
  return mutateJournal((j) => {
    if (!(payCheckNumber in j)) return false
    delete j[payCheckNumber]
    return true
  })
}

/**
 * Пока кассир пробивает чек или возврат, фоновая проверка журнала молчит:
 * иначе она сочла бы «найденной, но не сохранённой» попытку, которую
 * кассир как раз сохраняет, или сняла бы запись посреди разбора сбоя.
 */
let foreground = 0
let lockTail: Promise<void> = Promise.resolve()

/**
 * Операции с кассой (чек, возврат, их доведение из журнала) идут строго по
 * одной: двойной клик или фоновое доведение во время чека кассира иначе
 * разобрали бы одну попытку дважды — второй резерв, ложная тревога.
 */
export async function runPospointForeground<T>(fn: () => Promise<T>): Promise<T> {
  foreground++
  const prev = lockTail
  let release!: () => void
  lockTail = new Promise<void>((r) => (release = r))
  try {
    await prev
    return await fn()
  } catch (e) {
    // Исход скажет только кассир — сразу открываем окно разбора, где бы он ни был.
    if (e instanceof PospointOutcomeUnknownError && e.manualFor) openPospointResolve(e.manualFor)
    throw e
  } finally {
    release()
    foreground--
  }
}

export function isPospointForegroundBusy(): boolean {
  return foreground > 0
}

/** Отпечаток попытки: строки и оплата, без времени и прочего шума. */
export function inputFingerprint(parts: unknown): string {
  return JSON.stringify(parts)
}

/**
 * Перед новой попыткой документа — разобраться с прошлой, исход которой
 * неизвестен: пробита — вернуть её (сохранять надо её, а не новый план);
 * не пробита — снять из журнала; проверить нельзя — не пускать дальше.
 */
export async function resolvePendingAttempt(
  payCheckNumber: string,
  kind: 'sale' | 'refund',
): Promise<{ status: 'none' } | { status: 'found'; answer: PospointReceiptAnswer; pending: PendingAttempt }> {
  // Ключ проверяем сразу — до резерва остатков и прочей работы.
  const client = await getPospointClient()
  const pending = await getPendingAttempt(payCheckNumber)
  if (!pending || pending.kind !== kind) return { status: 'none' }
  const look = await findOutcome(client, payCheckNumber, pending)
  if (look.status === 'found') return look
  if (look.status === 'cleared') return { status: 'none' }
  if (look.status === 'unknown') {
    throw new PospointOutcomeUnknownError(
      'Прошлая попытка пробить этот документ осталась без ответа, а проверить её сейчас не удалось. Повторите позже — второй чек не пробьётся.',
    )
  }
  if (look.status === 'waiting') throw stillInPospoint(payCheckNumber, kind)
  if (look.status === 'manual') {
    throw new PospointOutcomeUnknownError(
      'Прошлый чек по этому документу отправлен в Pospoint, и неизвестно, оформлен ли он. Посмотрите в Pospoint и ответьте в окне «Оформлен ли чек?».',
      [],
      !!pending.fmMaySigned,
      payCheckNumber,
    )
  }
  if (pending.fmMaySigned) {
    throw new PospointOutcomeUnknownError(
      'Прошлая попытка могла быть подписана фискальным модулем без записи в Pospoint. Пока администратор не сверит чек, пробивать этот документ нельзя (Настройки → Pospoint → незавершённые попытки).',
      [],
      true,
    )
  }
  await clearPendingAttempt(payCheckNumber)
  return { status: 'none' }
}

// ── Отправка с защитой от двойного пробития ───────────────────────────────

type Operation = 'sale' | 'refund' | 'shift'

/** Что стало с попыткой, исход которой был неизвестен. */
export type AttemptOutcome =
  /** Пробита: ответ и попытка — уже с тем, что оформил кассир. */
  | { status: 'found'; answer: PospointReceiptAnswer; pending: PendingAttempt }
  /** Старая схема: под этим номером чека нет. Был ли он подписан — см. fmMaySigned. */
  | { status: 'absent' }
  /** Предчек отклонён или его точно нет — запись из журнала снята. */
  | { status: 'cleared' }
  /** Предчек открыт в Pospoint: кассир его ещё не оформил. */
  | { status: 'waiting' }
  /** Pospoint сказать не может — посмотреть должен кассир. */
  | { status: 'manual' }
  /** Касса не ответила — проверим позже. */
  | { status: 'unknown' }

/**
 * Узнать у Pospoint судьбу попытки. Для «Автоввода» — статусом предчека; для
 * старой схемы — поиском чека по номеру.
 */
export async function findOutcome(
  client: PospointClient,
  payCheckNumber: string,
  pending: PendingAttempt,
  tries = 3,
): Promise<AttemptOutcome> {
  if (pending.answer) return { status: 'found', answer: pending.answer, pending }
  if (pending.autoInput) {
    const r = await checkPreReceipt(client, payCheckNumber, pending)
    if (r.status !== 'unsupported') return r
  }
  const look = await lookupReceipt(client, payCheckNumber, tries)
  if (look.status === 'found') return { status: 'found', answer: look.receipt, pending }
  if (look.status === 'unknown') return { status: 'unknown' }
  if (look.status === 'unsupported') {
    if (pending.autoInput) return { status: 'manual' }
    // Чек ушёл, когда схему узнать не вышло, а она уже новая: он мог стать предчеком.
    const r = await checkPreReceipt(client, payCheckNumber, pending)
    return r.status === 'unsupported' ? { status: 'manual' } : r
  }
  // Ушёл по схеме «Автоввод», а Pospoint откатили: «не найден» ничего не доказывает.
  return { status: pending.autoInput ? 'manual' : 'absent' }
}

/** Судьба предчека по словам Pospoint; оформлен — состав и оплата уже в журнале. */
async function checkPreReceipt(
  client: PospointClient,
  payCheckNumber: string,
  pending: PendingAttempt,
): Promise<Exclude<AttemptOutcome, { status: 'absent' }> | { status: 'unsupported' }> {
  const st = await preReceiptState(client, payCheckNumber)
  switch (st.kind) {
    case 'issued': {
      const op = pending.kind
      const r = await keepIssued({ client, op, payCheckNumber, attempt: pending, result: st.result, time: pending.at })
      return { status: 'found', answer: r.answer, pending: r.attempt }
    }
    case 'waiting':
    case 'unsupported':
    case 'unknown':
      return { status: st.kind }
    case 'rejected':
      await clearPendingAttempt(payCheckNumber)
      return { status: 'cleared' }
    case 'absent': {
      // «Нет такого предчека» — ещё не «не пробит»: при входе по паролю Pospoint
      // стирает старые чеки. Не пробит — если и в смене ничего не прибавилось.
      if (pending.pre && !pending.fmMaySigned) {
        const { delta } = await pospointEvidence(client, pending)
        if (delta?.count === 0) {
          await clearPendingAttempt(payCheckNumber)
          return { status: 'cleared' }
        }
      }
      return { status: 'manual' }
    }
  }
}

/**
 * Пробит ли чек под этим номером. 'unknown' — касса не ответила на поиск,
 * 'unsupported' — поиска больше нет (схема «Автоввод»).
 */
async function lookupReceipt(
  client: PospointClient,
  payCheckNumber: string,
  tries = 3,
): Promise<
  | { status: 'found'; receipt: PospointReceiptAnswer }
  | { status: 'absent' }
  | { status: 'unknown' }
  | { status: 'unsupported' }
> {
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const r = await client.getReceiptByPayCheckNumber(payCheckNumber)
      return r ? { status: 'found', receipt: r } : { status: 'absent' }
    } catch (e) {
      // Чек есть, но без признака — сохранить нельзя, это тоже «не знаем».
      if (e instanceof PospointBadResponseError) return { status: 'unknown' }
      if (isPospointMethodGone(e)) return { status: 'unsupported' }
      if (attempt < tries - 1) await new Promise((res) => setTimeout(res, 1000 * (attempt * 2 + 1)))
    }
  }
  return { status: 'unknown' }
}

/** Снимок счётчиков смены: X-отчёт, 'closed' — смена не открыта, null — не узнали. */
export type XSnap =
  | {
      saleCount: number
      refundCount: number
      lastReceiptSeq: number
      /** Суммы смены, тийины; когда открыта и чей ФМ — для сверки «Автоввода». */
      saleCash?: number
      saleCard?: number
      refundCash?: number
      refundCard?: number
      openTime?: number
      terminalId?: string
    }
  | 'closed'
  | null

async function xSnapshot(client: PospointClient): Promise<XSnap> {
  try {
    const x = await client.getXReport()
    // Пустая смена: Pospoint отдаёт 0 (или не отдаёт поле) — сводим к 0,
    // иначе «нет поля» и «0» сравнивались бы как сдвиг счётчиков.
    return {
      saleCount: x.saleCount ?? 0,
      refundCount: x.refundCount ?? 0,
      lastReceiptSeq: x.lastReceiptSeq ?? 0,
      saleCash: x.saleCashTotal ?? 0,
      saleCard: x.saleCardTotal ?? 0,
      refundCash: x.refundCashTotal ?? 0,
      refundCard: x.refundCardTotal ?? 0,
      ...(x.openTime ? { openTime: x.openTime } : {}),
      ...(x.terminalId ? { terminalId: x.terminalId } : {}),
    }
  } catch (e) {
    return isPospointShiftClosed(e) ? 'closed' : null
  }
}

/**
 * Пауза после открытия смены. Pospoint открывает смену сам на первом чеке, и
 * если открытие и чек попадают в одну секунду, ФМ отвергает чек с 36888
 * «время чека в прошлом» (время чека должно быть позже открытия смены).
 */
export const SHIFT_OPEN_SETTLE_MS = 1_500

/**
 * Смена закрыта — открываем её сами и ждём, пока время уйдёт за секунду
 * открытия; только потом отправляем чек. Возвращает снимок счётчиков, с
 * которым сравнивать после сбоя.
 *
 * В схеме «Автоввод» чек пробивает сам Pospoint и смену откроет сам, поэтому
 * неудача чек не останавливает.
 */
async function prepareShift(client: PospointClient, source: 'fiscalize' | 'refund', auto = false): Promise<XSnap> {
  const before = await xSnapshot(client)
  if (before !== 'closed') return before
  await log.info(source, 'Pospoint: смена закрыта — открываю её перед чеком')
  try {
    await client.openZReport()
  } catch (e) {
    // Смену мог успеть открыть кто-то ещё (кассир в самом Pospoint) — проверяем.
    const now = await xSnapshot(client)
    if (now === 'closed' || now === null) {
      if (auto) {
        await log.warn(source, 'Pospoint: смену открыть не удалось — Pospoint откроет её сам на чеке', {
          error: e instanceof Error ? e.message : String(e),
        })
        return now
      }
      throw new PospointUserError(
        `Смена в Pospoint закрыта, и открыть её не удалось: ${toUserError(e, 'shift').message} Чек не пробит — откройте смену в разделе «Смена» и повторите.`,
        e instanceof PospointError ? e.codes : [],
      )
    }
  }
  await new Promise((res) => setTimeout(res, SHIFT_OPEN_SETTLE_MS))
  return xSnapshot(client)
}

/**
 * Снимок после сбоя — с повтором: ФМ, только что не ответивший на чек, часто
 * отвечает через пару секунд, а «сравнить не по чему» блокирует документ до
 * сверки человеком.
 */
async function xSnapshotAfterFailure(client: PospointClient): Promise<XSnap> {
  for (let attempt = 0; ; attempt++) {
    const snap = await xSnapshot(client)
    if (snap !== null || attempt >= 2) return snap
    await new Promise((res) => setTimeout(res, 1500))
  }
}

/**
 * Касса ответила только «ФМ не найден» (USB-ридер отключён): подписать чек
 * было нечем, значит он точно не пробит.
 */
function isFmAbsent(e: unknown): boolean {
  return e instanceof PospointError && e.errors.every((x) => x.code === 4240 || x.code === 4100)
}

/**
 * Сдвинулись ли счётчики смены: true / false, null — сравнить не по чему.
 *
 * Смена была закрыта: Pospoint открывает её сам на первом чеке, даже если
 * чек ФМ отверг, — поэтому «смена открылась» не значит «чек подписан».
 * Смотрим только счётчики. lastReceiptSeq у пустой смены Pospoint отдаёт 0,
 * а не пустое значение: прежняя проверка `!== null` принимала этот 0 за
 * подписанный чек и блокировала документ до сверки (Хонабод 20.11,
 * Донбозор 21.11 — оба раза первый чек дня с ошибкой 36888).
 */
export function xMoved(before: XSnap, after: XSnap, op: 'sale' | 'refund'): boolean | null {
  if (before === null || after === null) return null
  if (before === 'closed') {
    if (after === 'closed') return false
    return (op === 'sale' ? after.saleCount : after.refundCount) > 0 || after.lastReceiptSeq > 0
  }
  if (after === 'closed') return null
  const key = op === 'sale' ? 'saleCount' : 'refundCount'
  return after[key] !== before[key] || after.lastReceiptSeq !== before.lastReceiptSeq
}

/**
 * Отправить в ОФД накопленное (ФМ не принимает чеки, пока не уйдут старые).
 * Останавливаемся, как только отправка не продвигается, — иначе кассир ждал
 * бы десятки вызовов по две минуты.
 */
export async function flushOfd(client: PospointClient, maxRounds = 3): Promise<number> {
  let sent = 0
  let prevUnsent = Number.POSITIVE_INFINITY
  for (let round = 0; round < maxRounds; round++) {
    const r = await client.syncWithOfd()
    const s = r.sentCount ?? 0
    const u = r.unsentCount ?? 0
    sent += s
    if (!u || !s || u >= prevUnsent) break
    prevUnsent = u
  }
  return sent
}

export interface SendResult {
  answer: PospointReceiptAnswer
  /** Чек взят поиском по номеру (14824 или исход был неизвестен), а не прямым ответом. */
  recovered: boolean
}

/**
 * Отправить чек и разобраться с любым исходом по правилам Pospoint:
 *   - 14824 «уже пробит» → берём чек поиском по номеру;
 *   - ответа нет, обрыв, непонятный ответ или код ФМ → поиск: нашёлся —
 *     успех; нет — сверяем X-отчёт (ФМ мог подписать чек, не записав
 *     номер); счётчики не сдвинулись — чек точно не пробит, поправимое
 *     (память ФМ, синхронизация) лечим и повторяем один раз;
 *   - остальное → понятное кассиру сообщение.
 */
export async function sendWithRecovery(
  client: PospointClient,
  op: 'sale' | 'refund',
  payCheckNumber: string,
  call: () => Promise<PospointReceiptAnswer>,
  opts: { before?: XSnap } = {},
  attempt = 0,
): Promise<SendResult> {
  const source = op === 'sale' ? 'fiscalize' : 'refund'
  const what = op === 'sale' ? 'чек' : 'возврат'
  try {
    return { answer: await call(), recovered: false }
  } catch (e) {
    const codes = e instanceof PospointError ? e.codes : []
    const msg = e instanceof Error ? e.message : String(e)

    // Чека продажи у кассы нет — это ответ, а не сбой: искать нечего.
    if (op === 'refund' && e instanceof PospointError && e.has(36872)) throw toUserError(e, op)

    if (e instanceof PospointError && e.has(14824)) {
      const found = await lookupReceipt(client, payCheckNumber)
      if (found.status === 'found') {
        await log.warn(source, `Pospoint: ${what} ${payCheckNumber} уже был пробит раньше — беру его данные`, {
          receipt: found.receipt,
        })
        return { answer: found.receipt, recovered: true }
      }
      if (found.status === 'unsupported') throw askCashier(payCheckNumber, e, op, true)
      if (found.status === 'absent') {
        await log.error(source, `🚨 Pospoint: ${what} ${payCheckNumber} «уже пробит» (14824), но поиск его не находит`)
      }
      // Касса сказала «уже пробит» — значит, чек есть. Если позже поиск его
      // не найдёт (Pospoint стирает базу при входе), это не «не пробит»:
      // документ блокируется до сверки (fmMaySigned).
      throw new PospointOutcomeUnknownError(
        found.status === 'absent'
          ? 'Pospoint считает этот чек уже пробитым, но не находит его. Не пробивайте снова — сверьте последний чек в программе Pospoint и сообщите администратору.'
          : 'Pospoint считает этот чек уже пробитым, а проверить его сейчас не удалось. Повторите позже — второй раз под тем же номером чек не пробьётся.',
        codes,
        true,
      )
    }

    if (isPospointOutcomeUnknown(e)) {
      const found = await lookupReceipt(client, payCheckNumber)
      if (found.status === 'found') {
        await log.warn(source, `Pospoint: ответа не было, но ${what} ${payCheckNumber} пробит — беру его данные`, {
          error: msg,
          receipt: found.receipt,
        })
        return { answer: found.receipt, recovered: true }
      }
      if (found.status === 'unsupported') {
        // Схему перед чеком узнать не вышло, а она уже новая. Ответ с номером
        // и без признака — чек оформлен; нет ответа — скажет только кассир.
        if (e instanceof PospointBadResponseError && e.unsigned) {
          return { answer: { ...e.unsigned, fiscalSign: pospointSignOf(payCheckNumber) }, recovered: false }
        }
        throw askCashier(payCheckNumber, e, op)
      }
      if (found.status === 'unknown') {
        // Поиск не ответил — всё равно сверяем счётчики смены. Сдвинулись или
        // сравнить не по чему — ФМ мог подписать чек; тогда «не найден» при
        // следующем разборе не докажет, что чека нет (см. resolvePendingAttempt).
        const maySigned = isFmAbsent(e)
          ? false
          : xMoved(opts.before ?? null, await xSnapshotAfterFailure(client), op) !== false
        throw new PospointOutcomeUnknownError(
          'Pospoint не ответил, и проверить, пробит ли чек, не удалось. Повторите позже — под тем же номером второй чек не пробьётся.',
          codes,
          maySigned,
        )
      }
      // По номеру не нашёлся. ФМ мог подписать чек, а Pospoint — не записать
      // номер (документация: «до повтора сверьте getXReport»). Без ФМ подписать
      // было нечем — тогда и сверять нечего: X-отчёт без него не читается, и
      // «сравнить не по чему» зря заблокировало бы документ.
      if (isFmAbsent(e)) throw toUserError(e, op)
      const after = await xSnapshotAfterFailure(client)
      if (xMoved(opts.before ?? null, after, op) !== false) {
        await log.error(
          source,
          `🚨 Pospoint: ${what} ${payCheckNumber} мог быть подписан фискальным модулем без записи в Pospoint — повтор заблокирован`,
          { error: msg, before: opts.before ?? null, after },
        )
        throw new PospointOutcomeUnknownError(
          'Фискальный модуль мог подписать чек, но Pospoint его не записал. Не пробивайте снова: сверьте последний чек в программе Pospoint и сообщите администратору.',
          codes,
          true,
        )
      }
      // Точно не пробит. Поправимое лечим и пробуем ещё раз.
      if (attempt === 0 && e instanceof PospointError && e.has(36888, 36916)) {
        // «Время чека в прошлом»: чаще всего чек попал в ту же секунду, что
        // и открытие смены. Через пару секунд проходит; если часы компьютера
        // и правда отстают — повтор получит ту же ошибку и кассир увидит её.
        await log.warn(source, `Pospoint: ФМ ответил «время чека в прошлом» (${codes.join(', ')}) — повторяю через 2 сек`)
        await new Promise((res) => setTimeout(res, 2_000))
        return sendWithRecovery(client, op, payCheckNumber, call, { before: await xSnapshot(client) }, attempt + 1)
      }
      if (attempt === 0 && e instanceof PospointError) {
        const unsent = e.has(36886, 36889, 37105) || (e.has(36913) && (op === 'sale' || isApplet4() !== false))
        if (unsent) {
          let sent = 0
          try {
            sent = await flushOfd(client, 3)
          } catch (fe) {
            await log.error(source, '🚨 Pospoint: ФМ ждёт отправки старых чеков в ОФД, а отправить их не удалось — продажи стоят', {
              error: fe instanceof Error ? fe.message : String(fe),
            })
            throw toUserError(e, op)
          }
          if (sent === 0) {
            await log.error(source, '🚨 Pospoint: ФМ ждёт отправки старых чеков, но в ОФД ничего не уходит — продажи стоят')
            throw toUserError(e, op)
          }
          await log.warn(source, `Pospoint: ФМ ждал отправки старых чеков — отправлено ${sent}, повторяю`)
          return sendWithRecovery(client, op, payCheckNumber, call, { before: await xSnapshot(client) }, attempt + 1)
        }
        if (e.has(37008)) {
          await client.syncFmState().catch(() => null)
          await log.warn(source, 'Pospoint: ФМ требовал синхронизации — синхронизировал, повторяю')
          return sendWithRecovery(client, op, payCheckNumber, call, { before: await xSnapshot(client) }, attempt + 1)
        }
      }
      if (attempt > 0 && e instanceof PospointError && e.has(36886, 36889, 37105)) {
        await log.error(source, '🚨 Pospoint: ФМ не принимает чеки и после отправки старых — продажи стоят')
      }
      throw toUserError(e, op)
    }

    throw toUserError(e, op)
  }
}

// ── Схема «Автоввод»: чек оформляет кассир ────────────────────────────────

/** Суммы и число строк отправленного чека — из его request_json. */
export function attemptTotals(requestJson: string): { cash: number; card: number; lines: number } {
  const r = parseStored(requestJson).receipt as
    | { ReceivedCash?: number; ReceivedCard?: number; Items?: unknown[] }
    | undefined
  return { cash: r?.ReceivedCash ?? 0, card: r?.ReceivedCard ?? 0, lines: r?.Items?.length ?? 0 }
}

/** «Pospoint не подтвердил чек»: скажет только кассир, посмотрев в Pospoint. */
function askCashier(payCheckNumber: string, e: unknown, op: 'sale' | 'refund', fmMaySigned = false): PospointOutcomeUnknownError {
  const what = op === 'sale' ? 'чек' : 'возврат'
  const said =
    e instanceof PospointError
      ? ` Pospoint ответил: «${e.errors.map((x) => x.message || `ошибка ${x.code}`).join('; ')}».`
      : ''
  return new PospointOutcomeUnknownError(
    `Неизвестно, оформлен ли ${what} в Pospoint.${said} Посмотрите в Pospoint и ответьте в окне «Оформлен ли ${what}?» — до этого заново не пробивайте.`,
    e instanceof PospointError ? e.codes : [],
    fmMaySigned,
    payCheckNumber,
  )
}

/** Предчек остался в Pospoint: кассир оформит его там или отклонит. */
function stillInPospoint(payCheckNumber: string, op: 'sale' | 'refund'): PospointOutcomeUnknownError {
  const what = op === 'sale' ? 'Чек' : 'Возврат'
  return new PospointOutcomeUnknownError(
    `${what} ещё не оформлен: он ждёт в Pospoint, в разделе «Предчеки». Оформите его там или отклоните — программа узнает об этом сама.`,
    [],
    false,
    payCheckNumber,
  )
}

/**
 * Быстрее кассир чек не оформит. Отказ за это время — Pospoint отверг сам
 * запрос; тот же код позже мог прийти уже по открытому предчеку, который
 * кассир поправит и оплатит.
 */
const REJECT_AT_ONCE_MS = 5_000

/**
 * Код значит «запрос не годится»: неверный ключ, выключенный режим, нет ФМ,
 * закрыта смена, ошибка в самом чеке, нет чека продажи для возврата.
 */
function isRejectCode(e: PospointError, op: 'sale' | 'refund'): boolean {
  if (isFmAbsent(e)) return true
  const known = [-32600, -32602, -32700, -10, -12, -14, -555, 36909, 14825, 14826, ...(op === 'refund' ? [36872, 14829] : [])]
  return e.codes.every((c) => known.includes(c) || (c >= 14800 && c <= 14823))
}

// ── «Автоввод»: предчек ───────────────────────────────────────────────────

type PreState =
  | { kind: 'issued'; result: PospointPreResult }
  | { kind: 'waiting' }
  | { kind: 'rejected' }
  | { kind: 'absent' }
  /** Pospoint не знает предчеков: старая версия или переходный режим. */
  | { kind: 'unsupported' }
  | { kind: 'unknown'; error: unknown }

async function preReceiptState(client: PospointClient, payCheckNumber: string): Promise<PreState> {
  try {
    return preStateOf(await client.getPreReceiptStatus(payCheckNumber))
  } catch (e) {
    const kind = preReceiptStateOf(e)
    if (kind) return { kind }
    return isPospointMethodGone(e) ? { kind: 'unsupported' } : { kind: 'unknown', error: e }
  }
}

function preStateOf(result: PospointPreResult): PreState {
  if (result.status === 'ISSUED') return { kind: 'issued', result }
  return { kind: result.status === 'WAITING' ? 'waiting' : 'rejected' }
}

/** Понятный отказ на чек, и тем же кодом Pospoint ответил на вопрос о нём. */
function sameRefusal(sent: unknown, asked: unknown, op: 'sale' | 'refund'): boolean {
  return (
    sent instanceof PospointError &&
    asked instanceof PospointError &&
    isRejectCode(sent, op) &&
    asked.codes.some((c) => sent.codes.includes(c))
  )
}

/** Пауза, которую прерывает «Не ждать». */
function sleepUnlessStopped(ms: number, signal: AbortSignal | null): Promise<void> {
  return new Promise((res) => {
    if (signal?.aborted) return res()
    const t = setTimeout(res, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      res()
    })
  })
}

/**
 * Открыть предчек и дождаться, пока кассир его оформит.
 *
 * Pospoint держит запрос, пока кассир работает с чеком; без его действий через
 * 90 секунд отвечает «ждёт» — дальше спрашиваем статус. Любой сбой тоже решает
 * статус: предчека нет — чек не пробит, оформлен — сохраняем, ждёт — ждём и мы.
 * «Не пробит» говорим, только когда это сказал Pospoint или запрос не ушёл.
 */
async function registerPreReceipt(input: {
  client: PospointClient
  op: 'sale' | 'refund'
  payCheckNumber: string
  attempt: PendingAttempt
  send: (wait: PospointWaitOptions) => Promise<PospointPreResult>
}): Promise<PospointPreResult> {
  const { client, op, payCheckNumber, attempt } = input
  const totals = attemptTotals(attempt.requestJson)
  let signal: AbortSignal | null = null
  const startedAt = Date.now()
  try {
    let error: unknown = null
    // Pospoint сразу после отказа сказал, что предчека нет: кассир его не видел.
    let neverOpened = false
    let state: PreState
    try {
      state = preStateOf(
        await input.send({
          onSend: () => (signal = beginPospointWait({ kind: op, payCheckNumber, ...totals, since: Date.now() })),
        }),
      )
    } catch (e) {
      // Запрос не ушёл или метода нет — предчека точно нет.
      if (e instanceof PospointUnavailableError || isPospointMethodGone(e)) throw e
      error = e
      const kind = preReceiptStateOf(e)
      state = kind && kind !== 'absent' ? { kind } : await preReceiptState(client, payCheckNumber)
      if ((state.kind === 'absent' || state.kind === 'rejected') && !(e instanceof PospointError)) {
        // Ответа не было: запрос мог ещё обрабатываться (а «отклонён» — остаться
        // от прошлой попытки) — смотрим второй раз.
        await sleepUnlessStopped(3_000, null)
        state = await preReceiptState(client, payCheckNumber)
      }
      // На статус Pospoint отвечает тем же отказом (неверный ключ, выключенный
      // режим) — он не принял ни то, ни другое, предчека нет.
      if (state.kind === 'unknown' && sameRefusal(e, state.error, op)) state = { kind: 'absent' }
      neverOpened = state.kind === 'absent'
    }

    while (state.kind === 'waiting' || state.kind === 'unknown') {
      const stop = signal as AbortSignal | null
      if (stop?.aborted || Date.now() - startedAt > POSPOINT_CASHIER_TIMEOUT_MS) {
        throw state.kind === 'waiting' ? stillInPospoint(payCheckNumber, op) : askCashier(payCheckNumber, error, op)
      }
      if (state.kind === 'waiting') postponePospointWait()
      await sleepUnlessStopped(POSPOINT_PRE_POLL_MS, stop)
      state = await preReceiptState(client, payCheckNumber)
    }

    if (state.kind === 'issued') return state.result
    if (state.kind === 'rejected') {
      throw new PospointUserError(
        op === 'sale'
          ? 'Чек отклонён в Pospoint — он не пробит. Если покупка в силе, нажмите ещё раз.'
          : 'Возврат отклонён в Pospoint — он не оформлен. Если нужен, оформите ещё раз.',
        [14828],
      )
    }
    // Pospoint сказал «уже оформлен», а предчека не находит; перестал понимать
    // предчеки посреди чека; понятного отказа не было, а отчёт смены не подтверждает,
    // что чеков не прибавилось (вход по паролю стирает базу Pospoint), — решает кассир.
    const claimed = error instanceof PospointError && error.has(14824)
    if (claimed || state.kind === 'unsupported') throw askCashier(payCheckNumber, error, op, claimed)
    // Код отказа верен, только пока предчек не открывался: потом кассир мог
    // поправить чек и оплатить его.
    const refused = neverOpened && error instanceof PospointError && isRejectCode(error, op)
    if (!refused && xMoved(attempt.before ?? null, await xSnapshot(client), op) !== false) {
      throw askCashier(payCheckNumber, error, op)
    }
    throw toUserError(error, op)
  } finally {
    endPospointWait()
  }
}

/** Отправленные строки: суммы — из нашего вида чека, артикул — из запроса. */
function sentOf(requestJson: string): PreSent {
  const rj = parseStored(requestJson)
  return {
    cash: rj.receipt?.ReceivedCash ?? 0,
    card: rj.receipt?.ReceivedCard ?? 0,
    items: (rj.receipt?.Items ?? []).map((i, n) => {
      const sku = rj.params?.items?.[n]?.sku
      return { name: i.Name, amount: i.Amount, gross: i.Price, discount: i.Discount ?? 0, ...(sku ? { sku } : {}) }
    }),
  }
}

/** request_json с тем, что реально ушло в ОФД; что отправляли — остаётся в `pospoint`. */
function requestAsIssued(requestJson: string, actual: PreActual | undefined, result: PospointPreResult): string {
  const rj = parseStored(requestJson)
  // Ответ прочитать не вышло: чек — как отправляли, ответ — рядом, для сверки.
  if (!actual) return JSON.stringify({ ...rj, pospoint: { unread: result } })
  const was = rj.receipt?.Items ?? []
  const sent = rj.params?.items ?? []
  const Items = actual.itemsChanged
    ? actual.lines.map((l): StoredReceiptItem => {
        const base = was[l.index]
        const money = { Amount: l.amount, Price: l.gross, Discount: l.discount }
        return base
          ? { ...base, ...money, VAT: vatIncluded(l.gross - l.discount, base.VATPercent) }
          : { Name: l.name, SPIC: '', ...money, VAT: 0, VATPercent: 0, Barcode: '0', PackageCode: '', OwnerType: 0 }
      })
    : was
  const items = actual.lines.map((l) => ({
    ...(sent[l.index] ?? { name: l.name, ...(l.sku ? { sku: l.sku } : {}) }),
    amount: l.amount / 1000,
    price: Math.round((l.gross * 1000) / l.amount) / 100,
    discount: l.discount / 100,
  }))
  return JSON.stringify({
    ...rj,
    ...(actual.itemsChanged ? { params: { ...rj.params, items } } : {}),
    receipt: { ...rj.receipt, ReceivedCash: actual.cash, ReceivedCard: actual.card, Items },
    pospoint: {
      changed: !!result.changed,
      total: result.total,
      payments: result.payments,
      ...(actual.itemsChanged ? { sent: { items: sent, ReceivedCash: rj.receipt?.ReceivedCash, ReceivedCard: rj.receipt?.ReceivedCard } } : {}),
    },
  })
}

/** Чем оформленное расходится с отправленным — кассиру. Смена оплаты не в счёт. */
function issuedWarning(op: 'sale' | 'refund', actual: PreActual | undefined, sent: PreSent): string | undefined {
  const what = op === 'sale' ? 'чек' : 'возврат'
  if (!actual || actual.unread) {
    return `Pospoint оформил ${what}, но не сказал, что в нём изменено. Сохранено то, что отправляла касса. Сверьте с Pospoint и сообщите администратору.`
  }
  if (actual.itemsChanged) {
    return `В Pospoint ${what} изменили: товары, количество или цена не те, что отправляла касса. Сохранено так, как оформлено. Сообщите администратору.`
  }
  if (actual.debt > 0) {
    return `В Pospoint часть суммы оформлена в долг: ${(actual.debt / 100).toLocaleString('ru-RU')} сум. Сообщите администратору.`
  }
  if (actual.payMismatch) {
    return `В Pospoint оплата не сходится с суммой: ${what} на ${(actual.total / 100).toLocaleString('ru-RU')} сум. Сверьте наличные и карту в Pospoint и сообщите администратору.`
  }
  if (actual.incomplete && Math.abs(actual.total - sent.cash - sent.card) > PAY_TOLERANCE_TIYIN) {
    return `В Pospoint сумма получилась другая: ${(actual.total / 100).toLocaleString('ru-RU')} вместо ${((sent.cash + sent.card) / 100).toLocaleString('ru-RU')} сум. Сообщите администратору.`
  }
  return undefined
}

/**
 * Предчек оформлен: записать в журнал ответ и то, что оформил кассир, — сразу,
 * до всего остального. Дальше чек сохраняется отсюда, даже если программу закроют.
 */
async function keepIssued(input: {
  client: PospointClient
  op: 'sale' | 'refund'
  payCheckNumber: string
  attempt: PendingAttempt
  result: PospointPreResult
  /** Когда оформлен (epoch ms): Pospoint времени не присылает. */
  time: number
}): Promise<{ attempt: PendingAttempt; answer: PospointReceiptAnswer; paid?: { cash: number; card: number }; warning?: string }> {
  const { client, op, payCheckNumber, attempt, result } = input
  const source = op === 'sale' ? 'fiscalize' : 'refund'
  const what = op === 'sale' ? 'чек' : 'возврат'
  const sent = sentOf(attempt.requestJson)
  // Чек уже в ОФД: что бы ни случилось с разбором ответа, он должен сохраниться.
  let actual: PreActual | undefined
  let requestJson: string
  try {
    // Возврат части строки Pospoint считает сам — на округлении скидки расходимся на тийины.
    actual = readPreActual(sent, result, op === 'sale' ? 1 : 100)
    requestJson = requestAsIssued(attempt.requestJson, actual, result)
  } catch (pe) {
    actual = undefined
    requestJson = requestAsIssued(attempt.requestJson, undefined, result)
    await log.error(source, `🚨 Pospoint: ${what} ${payCheckNumber} оформлен, но ответ прочитать не удалось — сохраняю, как отправляли`, {
      error: pe instanceof Error ? pe.message : String(pe),
      result,
    })
  }
  const warning = issuedWarning(op, actual, sent)
  let answer: PospointReceiptAnswer = {
    id: 0,
    time: input.time,
    fiscalSign: pospointSignOf(payCheckNumber),
    ...(attempt.pre ? { preReceipt: true } : {}),
  }
  const done: PendingAttempt = {
    ...attempt,
    requestJson,
    ...(actual ? { actual } : {}),
    ...(warning ? { warning } : {}),
  }
  const keep = () =>
    updatePendingAttempt(payCheckNumber, { ...done, answer }).catch((je) =>
      log.error(source, `Pospoint: ${what} оформлен, но в журнал попыток не записан`, {
        payCheckNumber,
        error: je instanceof Error ? je.message : String(je),
      }),
    )
  await keep()

  // Номера ФМ и чека в ответе нет — берём из отчёта смены, если чек там один.
  const { delta, after } = await pospointEvidence(client, attempt)
  if (after && after !== 'closed') {
    answer = {
      ...answer,
      ...(after.terminalId ? { fmNo: after.terminalId } : {}),
      ...(isLastInShift(attempt, delta, after) && after.lastReceiptSeq ? { fmReceiptSeq: after.lastReceiptSeq } : {}),
    }
    await keep()
  }
  const paid =
    actual && (Math.abs(actual.cash - sent.cash) > 1 || Math.abs(actual.card - sent.card) > 1)
      ? { cash: actual.cash, card: actual.card }
      : undefined
  if (warning) {
    await log.error(source, `🚨 Pospoint: ${what} ${payCheckNumber} оформлен не так, как отправляла касса`, { sent, actual: result })
  } else if (paid) {
    await log.warn(source, `Pospoint: в ${op === 'sale' ? 'чеке' : 'возврате'} ${payCheckNumber} кассир поменял оплату — сохраняю, как оплачено`, {
      sent: { cash: sent.cash, card: sent.card },
      actual: paid,
    })
  }
  return { attempt: { ...done, answer }, answer, ...(paid ? { paid } : {}), ...(warning ? { warning } : {}) }
}

/**
 * Отправить чек по схеме «Автоввод». Сначала предчеком; не знает Pospoint такого
 * метода (переходный режим) — старым: предчек он откроет сам, но о судьбе чека
 * тогда скажет только ответ.
 */
async function sendByCashier(input: {
  client: PospointClient
  op: 'sale' | 'refund'
  payCheckNumber: string
  attempt: PendingAttempt
  sendPre: (wait: PospointWaitOptions) => Promise<PospointPreResult>
  sendOld: () => { requestJson: string; send: (wait: PospointWaitOptions) => Promise<PospointReceiptAnswer> }
}): Promise<{
  attempt: PendingAttempt
  answer: PospointReceiptAnswer
  paid?: { cash: number; card: number }
  warning?: string
}> {
  const { client, op, payCheckNumber, attempt } = input
  let result: PospointPreResult
  try {
    result = await registerPreReceipt({ client, op, payCheckNumber, attempt, send: input.sendPre })
  } catch (e) {
    if (!isPospointMethodGone(e)) throw e instanceof PospointUnavailableError ? toUserError(e, op) : e
    const old = input.sendOld()
    const again: PendingAttempt = { ...attempt, requestJson: old.requestJson }
    delete again.pre
    await setPendingAttempt(payCheckNumber, again)
    return registerByCashier({ client, op, payCheckNumber, attempt: again, send: old.send })
  }
  return keepIssued({ client, op, payCheckNumber, attempt, result, time: Date.now() })
}

// ── «Автоввод» старыми методами ───────────────────────────────────────────

export interface ShiftDelta {
  /** Сколько чеков (или возвратов) прибавилось в смене. */
  count: number
  /** На какую сумму, тийины. */
  cash: number
  card: number
}

/**
 * Что прибавилось в смене с момента отправки; null — сравнить нельзя (X-отчёта
 * нет или смену с тех пор закрыли).
 */
export function shiftDelta(before: XSnap | undefined, after: XSnap, op: 'sale' | 'refund', sentAt: number): ShiftDelta | null {
  // Смена закрыта сейчас — её счётчиков нет. Была закрыта и до отправки — это
  // не «ничего не пробито»: Pospoint мог открыть её на чеке, а вечером закрыть.
  if (!before || !after || after === 'closed') return null
  const pick = (x: Exclude<XSnap, 'closed' | null>) =>
    op === 'sale'
      ? { count: x.saleCount, cash: x.saleCash ?? 0, card: x.saleCard ?? 0 }
      : { count: x.refundCount, cash: x.refundCash ?? 0, card: x.refundCard ?? 0 }
  const now = pick(after)
  if (before === 'closed') {
    // Смену открыли уже ради другого чека (назавтра) — её счётчики не о нашем.
    if (after.openTime && after.openTime > sentAt + 60 * 60_000) return null
    return now
  }
  // Смена уже другая: открыта в другое время.
  if (before.openTime && after.openTime && Math.abs(before.openTime - after.openTime) > 60_000) return null
  const was = pick(before)
  const d = { count: now.count - was.count, cash: now.cash - was.cash, card: now.card - was.card }
  return d.count < 0 ? null : d
}

/** Что говорит X-отчёт о попытке, исход которой неизвестен. */
export async function pospointEvidence(
  client: PospointClient,
  pending: PendingAttempt,
): Promise<{ delta: ShiftDelta | null; after: XSnap }> {
  const after = await xSnapshot(client)
  return { delta: shiftDelta(pending.before, after, pending.kind, pending.at), after }
}

/**
 * Последний чек смены — наш: с отправки прибавился он один, считая и продажи, и
 * возвраты. Иначе номер последнего чека — чужой.
 */
function isLastInShift(pending: PendingAttempt, delta: ShiftDelta | null, after: XSnap): boolean {
  if (delta?.count !== 1) return false
  return shiftDelta(pending.before, after, pending.kind === 'sale' ? 'refund' : 'sale', pending.at)?.count === 0
}

/**
 * Дополнить попытку «Автоввода» тем, что вышло на деле. Ответ Pospoint не
 * говорит, что кассир поменял в чеке, но X-отчёт показывает, на сколько выросла
 * смена. Прибавился ровно один чек:
 *   - сумма та же, а наличные и карта другие — сохраняем, как оплачено;
 *   - сумма другая — состав чека в ОФД нам неизвестен: сохраняем наш, помечаем
 *     и говорим кассиру (`warning`).
 */
export function withShiftResult(
  attempt: PendingAttempt,
  answer: PospointReceiptAnswer,
  delta: ShiftDelta | null,
  after: XSnap,
): { attempt: PendingAttempt; paid?: { cash: number; card: number }; warning?: string } {
  const x = after && after !== 'closed' ? after : null
  const full: PospointReceiptAnswer = {
    ...answer,
    fmNo: answer.fmNo || x?.terminalId,
    ...(isLastInShift(attempt, delta, after) && x?.lastReceiptSeq ? { fmReceiptSeq: x.lastReceiptSeq } : {}),
  }
  const done: PendingAttempt = { ...attempt, answer: full }
  if (delta?.count !== 1) return { attempt: done }
  const ours = attemptTotals(attempt.requestJson)
  const actual = { cash: delta.cash, card: delta.card }
  const patch = (fields: object, receipt: object): string => {
    const rj = JSON.parse(attempt.requestJson) as { receipt?: object }
    return JSON.stringify({ ...rj, ...fields, receipt: { ...rj.receipt, ...receipt } })
  }
  if (Math.abs(actual.cash + actual.card - ours.cash - ours.card) > 1) {
    const sum = (t: number) => `${(t / 100).toLocaleString('ru-RU')} сум`
    return {
      attempt: { ...done, requestJson: patch({ pospointTotals: actual }, {}) },
      warning:
        `В Pospoint сумма получилась другая: ${sum(actual.cash + actual.card)} вместо ${sum(ours.cash + ours.card)}. ` +
        'У нас сохранена сумма, которую отправляла касса. Сообщите администратору.',
    }
  }
  if (Math.abs(actual.cash - ours.cash) <= 1) return { attempt: done }
  const snap = (attempt.snapshot ?? {}) as object
  return {
    attempt: {
      ...done,
      requestJson: patch({ paymentChangedInPospoint: true }, { ReceivedCash: actual.cash, ReceivedCard: actual.card }),
      snapshot:
        attempt.kind === 'sale'
          ? { ...snap, receivedCash: actual.cash, receivedCard: actual.card }
          : { ...snap, refundCash: actual.cash, refundCard: actual.card },
    },
    paid: actual,
  }
}

/** Попросить Pospoint напечатать чек самому (и так же записать в request_json). */
function printedByPospoint<T extends { params: { print?: boolean }; requestJson: string }>(built: T): T {
  const params = { ...built.params, print: true }
  return { ...built, params, requestJson: JSON.stringify({ ...(JSON.parse(built.requestJson) as object), params }) }
}

/**
 * Отправить чек по схеме «Автоввод» и дождаться, пока кассир его оформит.
 *
 * Поиска по номеру нет, поэтому «не пробит» утверждаем, только когда запрос не
 * ушёл или Pospoint отверг его сразу. Во всех остальных случаях предчек мог
 * остаться в Pospoint — попытка ждёт в журнале, а решает кассир.
 */
async function registerByCashier(input: {
  client: PospointClient
  op: 'sale' | 'refund'
  payCheckNumber: string
  attempt: PendingAttempt
  send: (wait: PospointWaitOptions) => Promise<PospointReceiptAnswer>
}): Promise<ReturnType<typeof withShiftResult> & { answer: PospointReceiptAnswer }> {
  const { client, op, payCheckNumber, attempt } = input
  const totals = attemptTotals(attempt.requestJson)
  let sentAt = Date.now()
  let answer: PospointReceiptAnswer
  try {
    answer = await input.send({
      onSend: () => {
        sentAt = Date.now()
        return beginPospointWait({ kind: op, payCheckNumber, ...totals, since: sentAt })
      },
    })
  } catch (e) {
    // Запрос не ушёл или метода нет — чека точно нет.
    if (e instanceof PospointUnavailableError || isPospointMethodGone(e)) throw toUserError(e, op)
    if (e instanceof PospointError && isRejectCode(e, op) && Date.now() - sentAt <= REJECT_AT_ONCE_MS) {
      if (xMoved(attempt.before ?? null, await xSnapshot(client), op) !== true) {
        const u = toUserError(e, op)
        throw u instanceof PospointUserError
          ? new PospointUserError(`${u.message} Если в Pospoint остался открытый предчек — удалите его.`, u.codes)
          : u
      }
    }
    throw askCashier(payCheckNumber, e, op, e instanceof PospointError && e.has(14824))
  } finally {
    endPospointWait()
  }
  return keepCashierAnswer({ client, op, payCheckNumber, attempt, answer })
}

/**
 * Чек оформлен кассиром: сохранить ответ и сверить с отчётом смены, что вышло.
 */
async function keepCashierAnswer(input: {
  client: PospointClient
  op: 'sale' | 'refund'
  payCheckNumber: string
  attempt: PendingAttempt
  answer: PospointReceiptAnswer
}): Promise<ReturnType<typeof withShiftResult> & { answer: PospointReceiptAnswer }> {
  const { client, op, payCheckNumber, attempt, answer } = input
  const source = op === 'sale' ? 'fiscalize' : 'refund'
  const what = op === 'sale' ? 'чек' : 'возврат'
  const totals = attemptTotals(attempt.requestJson)

  // Второй раз Pospoint не ответит — ответ сразу в журнал, до всего остального.
  const signed = { ...answer, fiscalSign: answer.fiscalSign || pospointSignOf(payCheckNumber) }
  const keep = (patch: Partial<PendingAttempt>) =>
    updatePendingAttempt(payCheckNumber, patch).catch((je) =>
      log.error(source, `Pospoint: ${what} оформлен, но в журнал попыток не записан`, {
        payCheckNumber,
        error: je instanceof Error ? je.message : String(je),
      }),
    )
  await keep({ answer: signed })

  const { delta, after } = await pospointEvidence(client, attempt)
  const result = withShiftResult(attempt, signed, delta, after)
  await keep(result.attempt)
  if (result.warning) {
    await log.error(source, `🚨 Pospoint: ${what} ${payCheckNumber} оформлен на другую сумму, чем отправляла касса`, {
      sent: totals,
      actual: delta,
    })
  } else if (result.paid) {
    await log.warn(source, `Pospoint: в ${op === 'sale' ? 'чеке' : 'возврате'} ${payCheckNumber} кассир поменял оплату — сохраняю, как оплачено`, {
      sent: totals,
      actual: delta,
    })
  } else if (delta && delta.count !== 1) {
    await log.warn(source, `Pospoint: ${what} ${payCheckNumber} оформлен, но в смене прибавилось чеков: ${delta.count}`, { delta })
  }
  return { ...result, answer: result.attempt.answer ?? signed }
}

/**
 * Перед чеком схему узнать не вышло, а она уже новая: чек ушёл как по старой,
 * но оформил его кассир. Дальше — как в «Автовводе», и схему запоминаем.
 */
async function keepLateCashierAnswer(input: Parameters<typeof keepCashierAnswer>[0]): ReturnType<typeof keepCashierAnswer> {
  const r = await keepCashierAnswer(input)
  await setSetting(SettingKey.PospointScheme, 'auto').catch(() => {})
  // Печатать мы Pospoint в этот раз не просили, а своей ленты без признака нет.
  const paper = 'Если Pospoint не напечатал чек, напечатайте его в Pospoint.'
  return { ...r, warning: r.warning ? `${r.warning} ${paper}` : paper }
}

/** «Товар» — причина: какие коды Pospoint не принял (mkDetailed). */
function mkErrorsOf(e: PospointError): string {
  const list = e.errors.flatMap((x) => {
    const l = (x.data as { mkErrorList?: Array<{ name?: string; error?: string }> } | undefined)?.mkErrorList
    return Array.isArray(l) ? l : []
  })
  return [...new Set(list.map((x) => `«${x.name ?? 'товар'}»${x.error ? ` — ${x.error}` : ''}`))].join('; ')
}

/** Сообщение кассиру по кодам Pospoint. Неизвестное остаётся технической ошибкой. */
export function toUserError(e: unknown, op: Operation): Error {
  if (e instanceof PospointUserError) return e
  if (e instanceof PospointUnavailableError) {
    // Фоновая проверка уже посмотрела, что на компьютере, — говорим точно.
    const d = getLastPospointDiagnosis()
    if (d && d.kind !== 'unknown') {
      return new PospointUserError(`${d.title}. ${d.action} Чек не пробит — затем нажмите ещё раз.`)
    }
    if (isPospointNewScheme()) {
      const t = diagnosisTexts('unknown')
      return new PospointUserError(`${t.title}. ${t.action} Чек не пробит — затем нажмите ещё раз.`)
    }
    return new PospointUserError(
      'Программа Pospoint не отвечает. Откройте Pospoint, войдите и включите «Режим интеграции» (значок вверху экрана) и «Использовать локальный адрес». Если они уже включены — выключите и включите «Режим интеграции» снова. Чек не пробит, затем повторите.',
    )
  }
  if (e instanceof PospointNoAnswerError || e instanceof PospointBadResponseError) {
    return new PospointUserError(
      op === 'shift'
        ? 'Pospoint не ответил вовремя. Обновите экран — операция могла уже выполниться.'
        : 'Pospoint не ответил вовремя, чек не пробит. Нажмите ещё раз — дубля не будет.',
    )
  }
  if (!(e instanceof PospointError)) return e instanceof Error ? e : new Error(String(e))
  const codes = e.codes
  const msg = (text: string) => new PospointUserError(text, codes)
  const applet4 = isApplet4()

  if (e.has(-32601)) {
    return msg(
      op === 'shift'
        ? 'Эта версия Pospoint больше не умеет выполнять такую команду из нашей программы. Сделайте это в самом Pospoint и сообщите администратору.'
        : `Pospoint не принимает ${op === 'sale' ? 'чеки' : 'возвраты'} из нашей программы, ${op === 'sale' ? 'чек не пробит' : 'возврат не оформлен'}. Проверьте, что в Pospoint включён ${AUTO_INPUT_SWITCH}, и нажмите ещё раз. Не помогло — сообщите администратору.`,
    )
  }
  if (e.has(14800)) return msg('Pospoint не принял ключ кассы. Проверьте ключ: Настройки → Pospoint.')
  if (e.has(-10)) return msg('Касса Pospoint не активна. Проверьте регистрацию и подписку или обратитесь в поддержку Pospoint.')
  if (e.has(-12)) return msg('В Pospoint выключен фискальный режим. Включите его в настройках Pospoint.')
  if (e.has(-555)) return msg('Исчерпан лимит демо-режима Pospoint. Обратитесь в Pospoint.')
  if (e.has(-15)) {
    return msg(
      'Pospoint отклонил чек: ограничение оплаты наличными (УП-246) или ошибка проверки маркировки. Попробуйте оплату картой; если не помогает — сообщите администратору.',
    )
  }
  if (e.has(14823, 14826)) {
    const bad = mkErrorsOf(e)
    return msg(
      `Pospoint не принял код маркировки${bad ? `: ${bad}` : ''}. ` +
        `${op === 'refund' ? 'Возврат не оформлен' : 'Чек не пробит'}. Нажмите ещё раз и отсканируйте код с товара заново.`,
    )
  }
  if (e.has(14825)) {
    const said = e.errors.map((x) => x.message).filter(Boolean).join('; ')
    return msg(
      `Pospoint не принял ИКПУ или единицу измерения товара${said ? `: ${said}` : ''}. Чек не пробит. Нажмите ещё раз; если повторится — уберите этот товар из чека и сообщите администратору.`,
    )
  }
  if (e.has(14807)) {
    return msg(
      op === 'refund'
        ? 'Сумма возврата больше, чем стоят возвращаемые товары с учётом скидки. Уменьшите сумму.'
        : 'Сумма оплаты не совпала с суммой чека (ошибка 14807). Сообщите администратору.',
    )
  }
  if (e.has(4240, 4100)) return msg('Фискальный модуль не найден. Проверьте, что USB-ридер ФМ подключён к компьютеру.')
  if (e.has(-13)) {
    return msg(
      op === 'shift'
        ? 'Фискальный модуль не ответил. Проверьте USB-ридер ФМ и обновите экран.'
        : 'Фискальный модуль не ответил, чек не пробит. Нажмите ещё раз; если повторяется — проверьте USB-ридер ФМ.',
    )
  }
  if (e.has(37011)) return msg('Касса не авторизована в фискальном модуле. Обратитесь в поддержку Pospoint.')
  if (e.has(36911, 36928, 36929, 36930, 36931, 36932, 36933)) {
    return msg('Смена переполнена. Закройте смену в разделе «Смена» и пробейте чек снова.')
  }
  if (op === 'refund') {
    // 14829 — то же самое в ответе на предчек возврата.
    if (e.has(36872, 14829)) {
      return msg(
        'Pospoint не нашёл чек продажи у себя. Вернуть можно только на кассе, где пробита продажа; после входа в Pospoint по логину или смены организации он стирает уже отправленные чеки — тогда вернуть через Pospoint нельзя.',
      )
    }
    if (e.has(14811)) return msg('В чеке продажи нет такой позиции или возвращается больше, чем продано.')
    if (e.has(36914, 36917) || (e.has(36913) && applet4 === false)) {
      return msg('Возврат больше, чем продано в этой смене этим способом оплаты. Верните другим способом (наличные или карта) или позже.')
    }
    if (e.has(36913)) {
      return msg(
        'Возврат не прошёл: в ОФД не ушли старые чеки или в смене мало продаж этим способом оплаты. Проверьте интернет и повторите; если не помогает — верните другим способом.',
      )
    }
  }
  if (op === 'shift' && e.has(36897) && applet4 === false) {
    return msg('Время закрытия смены раньше её открытия. Проверьте дату и время Windows и повторите.')
  }
  if (e.has(36888, 36916) || (e.has(36912) && (op === 'sale' || applet4 === true))) {
    return msg('Время на компьютере кассы раньше последнего чека. Проверьте дату и время Windows и повторите.')
  }
  if (e.has(36886, 36889, 37105) || (op === 'sale' && e.has(36913))) {
    return msg('Фискальный модуль не принимает чеки: в ОФД не ушли старые. Проверьте интернет — Pospoint отправит их сам, затем повторите.')
  }
  return e
}

/**
 * Попытка не удалась. Исход неизвестен — запись остаётся (и помнит, если ФМ
 * мог подписать чек); исход известен — чек не пробит, запись не нужна.
 */
async function settleFailedAttempt(payCheckNumber: string, attempt: PendingAttempt, e: unknown): Promise<void> {
  try {
    if (e instanceof PospointOutcomeUnknownError) {
      // Запись уже в журнале — и, возможно, с другим методом (см. sendByCashier).
      await updatePendingAttempt(payCheckNumber, {
        before: attempt.before,
        ...(e.fmMaySigned ? { fmMaySigned: true } : {}),
      })
    } else {
      await clearPendingAttempt(payCheckNumber)
    }
  } catch (je) {
    await log.error('fiscalize', 'Pospoint: не удалось обновить журнал попыток', {
      payCheckNumber,
      error: je instanceof Error ? je.message : String(je),
    })
  }
}

// ── Продажа ───────────────────────────────────────────────────────────────

/**
 * Пробить продажу. Перед вызовом fiscalize() уже разобрался с прошлой
 * попыткой этого документа (resolvePendingAttempt), поэтому «восстановленный»
 * здесь чек — пробитый именно этой попыткой.
 */
export async function fiscalizePospoint(input: {
  lines: PospointLine[]
  receivedCash: number
  receivedCard: number
  cardKind?: 'fiz' | 'corp'
  payCheckNumber: string
  /** Отпечаток попытки (см. inputFingerprint) и то, чем её довести. */
  inputFp: string
  snapshot: unknown
  /** Схема, если её уже узнали (fiscalize — до резерва остатков). */
  scheme?: PospointScheme
}): Promise<{
  fiscal: FiscalReceiptInfo
  requestJson: string
  stored: StoredReceiptItem[]
  /** Чек найден поиском (уже был пробит), а не пробит этим вызовом. */
  recovered: boolean
  /** «Автоввод»: кассир поменял оплату в Pospoint — сохраняем эту. */
  paid?: { cash: number; card: number }
  /** «Автоввод»: что сказать кассиру о расхождении. */
  warning?: string
  /** «Автоввод»: состав чека, как его оформил кассир. */
  actual?: PreActual
}> {
  const client = await getPospointClient()
  const auto = (input.scheme ?? (await detectPospointScheme(client))) === 'auto'
  const mxiks = input.lines.map((l) => l.esfItem.class_code)
  // Недостающие единицы спрашиваем у справочника коротко: касса без
  // интернета не должна держать кассира (кэш греет фоновая проверка).
  const cache = await ensureUnits(client, mxiks, { timeoutMs: 8_000, stopOnOutage: true })
  const notes: string[] = []
  const problems: Array<{ name: string; mxik: string; note: string }> = []
  const built = buildPospointSale({
    ...input,
    unitOf: (l) => {
      const u = pickUnit(cache, l.esfItem.class_code, l.esfItem.package_code, auto)
      if (u.note) notes.push(`${l.esfItem.name}: ${u.note}`)
      if (u.bad) problems.push({ name: l.esfItem.name, mxik: l.esfItem.class_code, note: u.note ?? '' })
      return u
    },
  })
  const pre = auto ? preSaleOf(built, input.lines) : null
  if (notes.length) await log.warn('fiscalize', 'Pospoint: единица измерения подобрана не из прихода', { notes })
  if (problems.length) await reportUnitProblems(problems)

  // Журнал ДО отправки: если ответа не будет, следующая попытка узнает о ней.
  // Снимает запись вызывающий — после того как чек сохранён в БД.
  let attempt: PendingAttempt = {
    kind: 'sale',
    inputFp: input.inputFp,
    requestJson: pre?.requestJson ?? built.requestJson,
    snapshot: input.snapshot,
    at: Date.now(),
    ...(auto ? { autoInput: true, pre: true } : {}),
  }
  await setPendingAttempt(input.payCheckNumber, attempt)

  let result: SendResult
  try {
    const before = await prepareShift(client, 'fiscalize', auto)
    attempt = { ...attempt, before }
    // По этим счётчикам потом сверяем, оформлен ли чек, если ответа не будет.
    await updatePendingAttempt(input.payCheckNumber, { before }).catch(() => {})
    if (pre) {
      await log.info('fiscalize', 'Отправляю чек в Pospoint по схеме «Автоввод» — жду, пока кассир его оформит', {
        url: client.baseUrl,
        payCheckNumber: input.payCheckNumber,
        params: pre.params,
      })
      const r = await sendByCashier({
        client,
        op: 'sale',
        payCheckNumber: input.payCheckNumber,
        attempt,
        sendPre: (wait) => client.sendPreReceipt(pre.params, wait),
        sendOld: () => {
          const old = printedByPospoint(built)
          return { requestJson: old.requestJson, send: (wait) => client.registerSaleFull(old.params, wait) }
        },
      }).catch(async (e) => {
        throw await afterCatalogReject(client, e, input.lines)
      })
      await log.info('fiscalize', 'Pospoint: кассир оформил чек', { answer: r.answer })
      await markPospointFmHandedOver()
      return {
        fiscal: mapPospointAnswer(r.answer),
        requestJson: r.attempt.requestJson,
        stored: storedItemsOf(r.attempt.requestJson),
        recovered: false,
        ...(r.paid ? { paid: r.paid } : {}),
        ...(r.warning ? { warning: r.warning } : {}),
        ...(r.attempt.actual ? { actual: r.attempt.actual } : {}),
      }
    }
    await log.info('fiscalize', 'Отправляю registerSaleFull в Pospoint', {
      url: client.baseUrl,
      payCheckNumber: input.payCheckNumber,
      params: built.params,
    })
    result = await sendWithRecovery(
      client,
      'sale',
      input.payCheckNumber,
      () => client.registerSaleFull(built.params),
      { before },
    )
  } catch (e) {
    await settleFailedAttempt(input.payCheckNumber, attempt, e)
    throw e
  }
  await log.info('fiscalize', 'Pospoint: чек пробит', { answer: result.answer, recovered: result.recovered })
  await markPospointFmHandedOver()
  if (isPospointSign(result.answer.fiscalSign)) {
    const { payCheckNumber } = input
    const r = await keepLateCashierAnswer({ client, op: 'sale', payCheckNumber, attempt, answer: result.answer })
    return {
      fiscal: mapPospointAnswer(r.answer),
      requestJson: r.attempt.requestJson,
      stored: built.stored,
      recovered: false,
      ...(r.paid ? { paid: r.paid } : {}),
      ...(r.warning ? { warning: r.warning } : {}),
    }
  }
  return {
    fiscal: mapPospointAnswer(result.answer),
    requestJson: built.requestJson,
    stored: built.stored,
    recovered: result.recovered,
  }
}

/**
 * Pospoint отверг чек по справочнику. Единица или ИКПУ (14825) — перечитываем
 * справочник, чтобы повтор ушёл с верной единицей. Маркировка (14823, 14826) —
 * тоже: если товар стал маркированным недавно, повтор уже спросит код. И называем
 * товар: на глаз кассир его не узнает.
 */
async function afterCatalogReject(client: PospointClient, e: unknown, lines: PospointLine[]): Promise<unknown> {
  // «Исход неизвестен» несёт те же коды, но чек мог быть оформлен — не трогаем.
  if (!(e instanceof PospointUserError) || e instanceof PospointOutcomeUnknownError) return e
  const unit = e.codes.includes(14825)
  if (!unit && !e.codes.some((c) => c === 14823 || c === 14826)) return e
  const cache = await ensureUnits(
    client,
    lines.map((l) => l.esfItem.class_code),
    { timeoutMs: 8_000, stopOnOutage: true, labels: true, force: true },
  )
  if (unit || lines.some((l) => l.markCodes?.length)) return e
  const names = lines.filter((l) => (cache[l.esfItem.class_code]?.label ?? 0) > 0).map((l) => `«${l.esfItem.name}»`)
  return names.length ? new PospointUserError(`${e.message} Похоже, это ${names.join(', ')}.`, e.codes) : e
}

// ── Возврат ───────────────────────────────────────────────────────────────

/** Строка возврата в нашем виде (JsonRpcItem из refund.ts). */
export interface RefundLine {
  Name: string
  spic: string
  Barcode?: string
  /** Тысячные. */
  Amount: number
  /** Сумма строки до скидки, тийины. */
  Price: number
  Discount?: number
  VAT?: number
  VATPercent?: number
  packageCode?: string
  OwnerType?: number
  /** Коды маркировки возвращаемых штук. */
  markCodes?: string[]
}

/** Номер документа возврата: `<номер продажи>-R<n>`. */
export function pospointRefundPayCheck(originalRequestJson: string, originalReceiptSeq: string, refundIndex: number): string {
  const sale = parseStored(originalRequestJson).payCheckNumber ?? `receipt-${originalReceiptSeq}`
  return `${sale}-R${refundIndex}`
}

export interface PospointRefundBuild {
  params: PospointRefundParams
  requestJson: string
  /** Суммы возврата — могли урезаться на тийины до потолка кассы. */
  refundCash: number
  refundCard: number
  /** Строки, которые касса не сможет однозначно найти в чеке продажи. */
  ambiguous: string[]
  /** Номера чека продажи в Pospoint нет — вернуть можно только предчеком. */
  saleIdUnknown: boolean
  /** Тот же возврат предчеком («Автоввод»). */
  pre: { params: PospointPreRefundParams; requestJson: string }
}

export function buildPospointRefund(input: {
  originalRequestJson: string
  originalReceiptSeq: string
  /** Признак продажи: у чека «Автоввода» здесь наш номер документа. */
  originalFiscalSign?: string
  /** Возвращаем весь чек: предчеку строки не нужны — Pospoint возьмёт все. */
  full?: boolean
  lines: RefundLine[]
  /** Номер строки продажи для каждой строки возврата. */
  originalIndexes: number[]
  refundCash: number
  refundCard: number
  cardKind?: 'fiz' | 'corp' | null
  /** Порядковый номер возврата по этому чеку: 1, 2, … */
  refundIndex: number
  now?: Date
}): PospointRefundBuild {
  const idRefundReceipt = Number.parseInt(input.originalReceiptSeq, 10)
  if (fiscalFormatOf(input.originalRequestJson) !== 'pospoint') {
    throw new PospointUserError(
      'Этот чек пробит не через Pospoint — вернуть его через Pospoint нельзя: возврат проходит там, где была продажа.',
    )
  }
  const sale = parseStored(input.originalRequestJson)
  const saleItems = sale.params?.items ?? []
  const ownSign = isPospointSign(input.originalFiscalSign)
  // У предчека вместо номера чека Pospoint записан номер чека ФМ — это не он.
  const saleIdUnknown = !Number.isFinite(idRefundReceipt) || sale.method === 'sendPreReceipt'
  if (saleIdUnknown && !ownSign) throw new PospointUserError(SALE_ID_UNKNOWN)
  const payCheckNumber = pospointRefundPayCheck(input.originalRequestJson, input.originalReceiptSeq, input.refundIndex)
  const count = <K extends 'mxik' | 'barcode' | 'name'>(k: K, v: string | undefined) =>
    v ? saleItems.filter((s) => s[k] === v).length : 0

  const ambiguous: string[] = []
  let ceilingExact = 0
  const items: PospointRefundItem[] = input.lines.map((l, i) => {
    const k = l.Amount / 1000
    const si = saleItems[input.originalIndexes[i] ?? -1]
    const marks = l.markCodes?.length ? { mkCode: l.markCodes } : {}
    if (!si) {
      // Старый формат без params — цена из суммы строки (для целых штук точна).
      const price = Math.round(l.Price / k) / 100
      ceilingExact += l.Price - (l.Discount ?? 0)
      const barcode = barcodeOf(l.Barcode)
      return { name: l.Name, ...(l.spic ? { mxik: l.spic } : {}), ...(barcode ? { barcode } : {}), amount: k, price, ...marks }
    }
    // Касса ищет строку продажи по ИКПУ или штрихкоду, по названию — только
    // если ни того, ни другого нет. В одном чеке бывает несколько товаров с
    // одним ИКПУ (15 % чеков), поэтому шлём только однозначный ключ.
    const mxikUnique = count('mxik', si.mxik) === 1
    const barcodeUnique = !!si.barcode && count('barcode', si.barcode) === 1
    if (!mxikUnique && !barcodeUnique && count('name', si.name) !== 1) ambiguous.push(si.name)
    const unitTiyin = Math.round(si.price * 100)
    const discountTiyin = Math.round((si.discount ?? 0) * 100)
    // Стоимость по правилам кассы: цена × количество минус доля скидки строки.
    ceilingExact += unitTiyin * k - (discountTiyin * k) / si.amount
    return {
      name: si.name,
      ...(mxikUnique ? { mxik: si.mxik } : {}),
      ...(barcodeUnique ? { barcode: si.barcode } : {}),
      amount: k,
      // Цена — ровно та, что ушла в продаже (касса её не сверяет, но ОФД — да).
      price: si.price,
      ...marks,
    }
  })

  // Возврат не может быть больше стоимости позиций с учётом скидки (14807).
  // Тийины округления урезаем сами; заметную разницу — показываем кассиру.
  const ceiling = Math.floor(ceilingExact + 1e-6)
  let refundCash = input.refundCash
  let refundCard = input.refundCard
  const excess = refundCash + refundCard - ceiling
  if (excess > 0) {
    if (excess > 100) {
      throw new PospointUserError(
        `Сумма возврата ${(refundCash + refundCard) / 100} сум больше стоимости возвращаемых товаров ${ceiling / 100} сум. Уменьшите сумму.`,
        [14807],
      )
    }
    const fromCard = Math.min(excess, refundCard)
    refundCard -= fromCard
    refundCash -= excess - fromCard
  }

  const params: PospointRefundParams = {
    idRefundReceipt,
    items,
    byCash: refundCash / 100,
    byCard: refundCard / 100,
    payCheckNumber,
    print: false,
    ...(refundCard > 0 && input.cardKind ? { cardType: CARD_TYPE[input.cardKind] } : {}),
  }
  const requestJson = JSON.stringify({
    backend: 'pospoint',
    method: 'registerRefundFull',
    payCheckNumber,
    params,
    receipt: {
      Time: formatGoTime(input.now ?? new Date()),
      ReceivedCash: refundCash,
      ReceivedCard: refundCard,
      Items: input.lines.map((l) => ({
        Name: l.Name,
        SPIC: l.spic,
        Amount: l.Amount,
        Price: l.Price,
        Discount: l.Discount ?? 0,
        VAT: l.VAT ?? 0,
        VATPercent: l.VATPercent ?? 0,
        Barcode: l.Barcode ?? '0',
        PackageCode: l.packageCode ?? '',
        OwnerType: ownerTypeOf(l.OwnerType),
        ...(l.markCodes?.length ? { Labels: l.markCodes } : {}),
      })),
    },
  })
  // Предчек: сумму Pospoint считает сам, а как вернуть деньги, выбирает кассир —
  // оплату не шлём, иначе тийины округления дали бы отказ 14807. По id чека
  // старой схемы строки шлём всегда: после входа по паролю номера могли начаться
  // заново, и чужой чек Pospoint тогда отвергнет (нет такой строки), а не вернёт.
  // Название рядом с ИКПУ обязательно: по документации предчеков, если ИКПУ в
  // продаже повторяется, Pospoint берёт строку с этим названием.
  const preParams: PospointPreRefundParams = {
    payCheckNumber,
    ...(ownSign ? { salePayCheckNumber: payCheckOfPospointSign(input.originalFiscalSign!) } : { saleId: idRefundReceipt }),
    ...(input.full && ownSign
      ? {}
      : {
          items: input.lines.map((l, i): PospointPreRefundItem => {
            const amount = l.Amount / 1000
            const si = saleItems[input.originalIndexes[i] ?? -1]
            const marks = l.markCodes?.length ? { mkCode: l.markCodes } : {}
            if (si?.sku) return { sku: si.sku, amount, ...marks }
            const barcode = si ? si.barcode : barcodeOf(l.Barcode)
            const mxik = si ? si.mxik : l.spic
            return { ...(mxik ? { mxik } : {}), ...(barcode ? { barcode } : {}), name: si?.name ?? l.Name, amount, ...marks }
          }),
        }),
  }
  const pre = { params: preParams, requestJson: withMethod(requestJson, 'sendRefundPreReceipt', preParams) }
  return { params, requestJson, refundCash, refundCard, ambiguous, saleIdUnknown, pre }
}

const SALE_ID_UNKNOWN =
  'Номер этого чека в Pospoint нам неизвестен — вернуть его из нашей программы нельзя. Оформите возврат прямо в Pospoint и сообщите администратору.'

/**
 * Pospoint стирает отправленные чеки после входа по логину: убеждаемся, что
 * номер продажи у него всё ещё тот самый чек.
 */
async function assertSameSale(client: PospointClient, id: number, originalFiscalSign: string | undefined): Promise<void> {
  const changed = () =>
    new PospointUserError(
      'В Pospoint под номером этого чека теперь другой чек (после повторного входа номера могли начаться заново). Вернуть через Pospoint нельзя — сообщите администратору.',
    )
  try {
    if (originalFiscalSign && isPospointSign(originalFiscalSign)) {
      // Чек «Автоввода», а Pospoint снова на старой схеме: признака у нас нет,
      // сверяем номером документа.
      const own = await client.getReceiptByPayCheckNumber(payCheckOfPospointSign(originalFiscalSign)).catch((e) => {
        // У такого чека признака может не быть и здесь — номера достаточно.
        if (e instanceof PospointBadResponseError && e.unsigned) return e.unsigned
        throw e
      })
      if (own && own.id !== id) throw changed()
      return
    }
    const sale = await client.getReceipt(id)
    if (originalFiscalSign && sale.fiscalSign && sale.fiscalSign !== originalFiscalSign) {
      await log.error('refund', '🚨 Pospoint: под номером чека продажи теперь другой чек — возврат остановлен', {
        id,
        expected: originalFiscalSign,
        actual: sale.fiscalSign,
      })
      throw changed()
    }
  } catch (e) {
    if (e instanceof PospointUserError) throw e
    if (e instanceof PospointError && e.has(-18)) {
      throw new PospointUserError(
        'Pospoint не нашёл чек продажи у себя: после входа по логину или смены организации он стирает отправленные чеки. Вернуть через Pospoint нельзя — сообщите администратору.',
        e.codes,
      )
    }
    // Проверить не удалось — возврат всё равно попробуем: касса сама ответит 36872.
  }
}

/**
 * Пробить возврат, собранный buildPospointRefund (суммы в нём уже урезаны
 * до потолка кассы — их и сохранять). Запись в журнале снимает вызывающий,
 * когда возврат сохранён в БД.
 */
export async function sendRefundPospoint(input: {
  built: PospointRefundBuild
  /** Фискальный признак продажи — сверить, что номер чека в Pospoint тот же. */
  originalFiscalSign?: string
  inputFp: string
  snapshot: unknown
}): Promise<{
  fiscal: FiscalReceiptInfo
  requestJson: string
  recovered: boolean
  /** «Автоввод»: кассир поменял способ возврата в Pospoint — сохраняем этот. */
  paid?: { cash: number; card: number }
  warning?: string
  /** «Автоввод»: что вернул кассир на деле. */
  actual?: PreActual
}> {
  const client = await getPospointClient()
  const auto = (await detectPospointScheme(client)) === 'auto'
  const { built } = input
  const payCheckNumber = built.params.payCheckNumber
  if (!auto && built.saleIdUnknown) throw new PospointUserError(SALE_ID_UNKNOWN)

  // В схеме «Автоввод» старого поиска нет — чек продажи сверяет кассир в Pospoint.
  if (!auto) await assertSameSale(client, built.params.idRefundReceipt, input.originalFiscalSign)

  if (built.ambiguous.length) {
    await log.warn('refund', 'Pospoint: в чеке продажи несколько строк с тем же ИКПУ и названием — касса может взять не ту', {
      items: built.ambiguous,
    })
  }

  let attempt: PendingAttempt = {
    kind: 'refund',
    inputFp: input.inputFp,
    requestJson: auto ? built.pre.requestJson : built.requestJson,
    snapshot: input.snapshot,
    at: Date.now(),
    ...(auto ? { autoInput: true, pre: true } : {}),
  }
  await setPendingAttempt(payCheckNumber, attempt)

  let result: SendResult
  try {
    const before = await prepareShift(client, 'refund', auto)
    attempt = { ...attempt, before }
    await updatePendingAttempt(payCheckNumber, { before }).catch(() => {})
    if (auto) {
      await log.info('refund', 'Отправляю возврат в Pospoint по схеме «Автоввод» — жду, пока кассир его оформит', {
        url: client.baseUrl,
        params: built.pre.params,
      })
      const r = await sendByCashier({
        client,
        op: 'refund',
        payCheckNumber,
        attempt,
        sendPre: (wait) => client.sendRefundPreReceipt(built.pre.params, wait),
        sendOld: () => {
          if (built.saleIdUnknown) throw new PospointUserError(SALE_ID_UNKNOWN)
          const old = printedByPospoint(built)
          return { requestJson: old.requestJson, send: (wait) => client.registerRefundFull(old.params, wait) }
        },
      })
      await log.info('refund', 'Pospoint: кассир оформил возврат', { answer: r.answer })
      await markPospointFmHandedOver()
      return {
        fiscal: mapPospointAnswer(r.answer),
        requestJson: r.attempt.requestJson,
        recovered: false,
        ...(r.paid ? { paid: r.paid } : {}),
        ...(r.warning ? { warning: r.warning } : {}),
        ...(r.attempt.actual ? { actual: r.attempt.actual } : {}),
      }
    }
    await log.info('refund', 'Отправляю registerRefundFull в Pospoint', { url: client.baseUrl, params: built.params })
    result = await sendWithRecovery(client, 'refund', payCheckNumber, () => client.registerRefundFull(built.params), {
      before,
    })
  } catch (e) {
    await settleFailedAttempt(payCheckNumber, attempt, e)
    throw e
  }
  await log.info('refund', 'Pospoint: возврат пробит', { answer: result.answer, recovered: result.recovered })
  await markPospointFmHandedOver()
  if (isPospointSign(result.answer.fiscalSign)) {
    const r = await keepLateCashierAnswer({ client, op: 'refund', payCheckNumber, attempt, answer: result.answer })
    return {
      fiscal: mapPospointAnswer(r.answer),
      requestJson: r.attempt.requestJson,
      recovered: false,
      ...(r.paid ? { paid: r.paid } : {}),
      ...(r.warning ? { warning: r.warning } : {}),
    }
  }
  return { fiscal: mapPospointAnswer(result.answer), requestJson: built.requestJson, recovered: result.recovered }
}

// ── Смена ─────────────────────────────────────────────────────────────────

function formatShiftTime(ms: number | undefined): string {
  if (!ms) return ''
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * getXReport → наш формат экрана «Смена». Суммы X-отчёта у Pospoint уже в
 * тийинах. НДС приходит одним числом — продажи минус возвраты, поэтому
 * весь он записан в продажи, а у возвратов 0: итог на ленте верный.
 * Номера смены X-отчёт не даёт — 0, экран показывает прочерк.
 */
export function mapPospointXReport(x: PospointXReport): JsonRpcZReportInfo {
  return {
    TerminalID: x.terminalId ?? '',
    Number: 0,
    Count: 0,
    OpenTime: formatShiftTime(x.openTime),
    CloseTime: '',
    FirstReceiptSeq: x.firstReceiptSeq != null ? String(x.firstReceiptSeq) : '',
    LastReceiptSeq: x.lastReceiptSeq != null ? String(x.lastReceiptSeq) : '',
    TotalSaleCount: x.saleCount ?? 0,
    TotalSaleCash: x.saleCashTotal ?? 0,
    TotalSaleCard: x.saleCardTotal ?? 0,
    TotalSaleVAT: x.totalVat ?? 0,
    TotalRefundCount: x.refundCount ?? 0,
    TotalRefundCash: x.refundCashTotal ?? 0,
    TotalRefundCard: x.refundCardTotal ?? 0,
    TotalRefundVAT: 0,
    AppletVersion: '',
  }
}

/**
 * closeZReport → тот же формат, для печати Z-отчёта. Суммы Z-отчёта у
 * Pospoint в СУМАХ (в отличие от X-отчёта) — переводим в тийины.
 */
export function mapPospointZReport(z: PospointZReport): JsonRpcZReportInfo {
  const t = (v: number | undefined) => Math.round((v ?? 0) * 100)
  return {
    TerminalID: z.terminalId ?? '',
    Number: z.reportNumber ?? 0,
    Count: z.reportNumber ?? 0,
    OpenTime: formatShiftTime(z.openTime),
    CloseTime: formatShiftTime(z.closeTime),
    FirstReceiptSeq: z.firstReceiptSeq != null ? String(z.firstReceiptSeq) : '',
    LastReceiptSeq: z.lastReceiptSeq != null ? String(z.lastReceiptSeq) : '',
    TotalSaleCount: z.saleCount ?? 0,
    TotalSaleCash: t(z.saleCashTotal),
    TotalSaleCard: t(z.saleCardTotal),
    TotalSaleVAT: t(z.saleVat),
    TotalRefundCount: z.refundCount ?? 0,
    TotalRefundCash: t(z.refundCashTotal),
    TotalRefundCard: t(z.refundCardTotal),
    TotalRefundVAT: t(z.refundVat),
    AppletVersion: '',
  }
}

/**
 * Смена не открыта: -14 у getXReport, 36909 у ФМ; 36897 — только на апплете 4
 * (на апплете 3 этот код значит «время закрытия в прошлом»).
 */
export function isPospointShiftClosed(e: unknown): boolean {
  return e instanceof PospointError && (e.has(-14, 36909) || (e.has(36897) && isApplet4() !== false))
}
