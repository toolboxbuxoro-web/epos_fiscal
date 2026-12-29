/**
 * Маркированные товары (Asl Belgisi): без кода маркировки их нельзя ни продать,
 * ни вернуть — решение владельца 29.12.2026. До этого Pospoint сам спрашивал код
 * в своём окне, и кассир вводил туда обычный штрихкод.
 *
 * Здесь то, что нужно и логике, и экранам:
 *   - разбор того, что прислал сканер (`readMarkCode`);
 *   - сколько кодов нужно строке (`marksNeeded`);
 *   - запрос «отсканируйте коды» — окно поверх программы (MarkCodesDialog.tsx);
 *   - какие ИКПУ из справочника маркированные (`markedMxiks`).
 *
 * Сам запрет — в fiscalize.ts и refund.ts, а не на экранах: так его не обойти.
 * Проверка кода в налоговой — `marking-check.ts`.
 */
import { getSetting, SettingKey } from '@/lib/db'

/** Коды по номеру строки чека (0-based). */
export type MarkCodes = Record<number, string[]>

export interface MarkLine {
  /** Номер строки в чеке или в возврате. */
  index: number
  name: string
  mxik: string
  packageCode: number
  /** Сколько кодов нужно: по одному на штуку. */
  need: number
  /** Возврат: коды, с которыми товар продан и которые ещё не вернули. */
  allowed?: string[]
}

export interface MarkRequest {
  kind: 'sale' | 'refund'
  lines: MarkLine[]
}

// ── Ошибки ────────────────────────────────────────────────────────────────

/** В чеке есть маркированный товар, а кодов нет: спросить кассира и повторить. */
export class MarkCodesNeededError extends Error {
  readonly userFacing = true
  constructor(readonly request: MarkRequest) {
    super(
      `Нужны коды маркировки: ${request.lines.map((l) => `«${l.name}»`).join(', ')}. ` +
        (request.kind === 'sale' ? 'Чек не пробит.' : 'Возврат не оформлен.'),
    )
    this.name = 'MarkCodesNeededError'
  }
}

/** Кассир закрыл окно сканирования. */
export class MarkCodesCancelledError extends Error {
  readonly userFacing = true
  constructor(kind: MarkRequest['kind']) {
    super(
      kind === 'sale'
        ? 'Чек не пробит: коды маркировки не отсканированы. Если кода нет, уберите этот товар из чека.'
        : 'Возврат не оформлен: коды маркировки не отсканированы.',
    )
    this.name = 'MarkCodesCancelledError'
  }
}

/**
 * Товар маркированный, а продан без кода — вернуть может только администратор.
 * Туда же `added`: строку добавил кассир в окне Pospoint, её ИКПУ нам неизвестен.
 */
export class MarkedRefundBlockedError extends Error {
  readonly userFacing = true
  constructor(readonly names: string[], readonly added: string[] = []) {
    const list = (xs: string[]) => xs.map((n) => `«${n}»`).join(', ')
    super(
      (names.length ? `Товар маркированный, а в чеке продажи его кода нет: ${list(names)}. ` : '') +
        (added.length ? `Товар добавили в чек прямо в Pospoint, маркированный ли он, неизвестно: ${list(added)}. ` : '') +
        'Возврат не оформлен. Позовите администратора.',
    )
    this.name = 'MarkedRefundBlockedError'
  }
}

// ── Код со сканера ────────────────────────────────────────────────────────

/** Короче Pospoint не принимает (14817). */
export const MARK_MIN_LENGTH = 18

/** Разделитель полей внутри DataMatrix (GS). Сканеры шлют его как Ctrl+]. */
export const MARK_GS = '\u001d'

const RU = 'йцукенгшщзхъфывапролджэячсмитьбюёЙЦУКЕНГШЩЗХЪФЫВАПРОЛДЖЭЯЧСМИТЬБЮЁ'
const EN = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`QWERTYUIOP{}ASDFGHJKL:\"ZXCVBNM<>~"
/** Знаки, которые в русской раскладке стоят на других клавишах. */
const RU_SIGNS: Record<string, string> = { '.': '/', ',': '?', '"': '@', '№': '#', ';': '$', ':': '^', '?': '&', '/': '|' }

/** Windows в русской раскладке: сканер «печатает» латиницу кириллицей. */
function fromRussianLayout(s: string): string {
  if (!/[а-яё№]/i.test(s)) return s
  return [...s]
    .map((ch) => {
      const i = RU.indexOf(ch)
      return i >= 0 ? EN[i]! : (RU_SIGNS[ch] ?? ch)
    })
    .join('')
}

export type MarkCodeRead =
  | {
      ok: true
      /**
       * Код без криптохвоста — его ждёт касса. Вариантов больше одного, когда
       * сканер не прислал разделитель и границу хвоста точно не узнать: верный
       * выбирает проверка в налоговой.
       */
      codes: string[]
      /** Всё, что было в квадрате, — для проверки. */
      full: string
    }
  | { ok: false; reason: string }

export function readMarkCode(raw: string): MarkCodeRead {
  // «↔» — тот же разделитель, если сканер набирает его как Alt+29.
  let s = fromRussianLayout(raw.replace(/[\r\n\t]/g, '').replaceAll('↔', MARK_GS).trim())
  // Приставка типа кода («]d2»), если она включена в сканере.
  s = s.replace(/^\](?:d2|d1|C1|Q3|e0)/, '')
  s = s.replace(new RegExp(`^${MARK_GS}+|${MARK_GS}+$`, 'g'), '')
  if (!s) return { ok: false, reason: 'Код пустой. Отсканируйте ещё раз.' }
  if (/^\d{6,14}$/.test(s)) {
    return { ok: false, reason: 'Это обычный штрихкод. Отсканируйте квадратный код маркировки.' }
  }
  if (!/^[\x21-\x7e\u001d]+$/.test(s)) {
    return { ok: false, reason: 'Код прочитан с ошибкой. Переключите клавиатуру на английскую (EN) и отсканируйте ещё раз.' }
  }
  if (s.length < MARK_MIN_LENGTH) {
    return { ok: false, reason: 'Это не код маркировки: он слишком короткий. Отсканируйте квадратный код.' }
  }
  const beforeGs = s.split(MARK_GS)[0]!
  if (s.includes(MARK_GS) && beforeGs.length >= MARK_MIN_LENGTH) return { ok: true, codes: [beforeGs], full: s }
  const plain = s.replaceAll(MARK_GS, '')
  // Разделителя нет. Хвост 91+92 имеет постоянную длину, его ни с чем не спутать;
  // короткий 93 может оказаться частью серийного номера — пробуем оба варианта.
  const long = /^(01\d{14}21.{1,20})91.{4}92.{44}$/.exec(plain)
  if (long) return { ok: true, codes: [long[1]!, plain], full: s }
  const brief = /^(01\d{14}21.{1,20})93.{4}$/.exec(plain)
  if (brief) return { ok: true, codes: [plain, brief[1]!], full: s }
  return { ok: true, codes: [plain], full: s }
}

/** Кодов на строку: по одному на штуку, на весовой товар — один. */
export function marksNeeded(quantityMilli: number): number {
  return quantityMilli % 1000 === 0 ? quantityMilli / 1000 : 1
}

/** У каждой строки ровно столько кодов, сколько нужно, и ни один не повторяется. */
export function marksComplete(lines: MarkLine[], codes: MarkCodes | undefined): boolean {
  const all = lines.flatMap((l) => codes?.[l.index] ?? [])
  return (
    new Set(all).size === all.length &&
    lines.every((l) => {
      const own = codes?.[l.index] ?? []
      return own.length === l.need && own.every((c) => c.length >= MARK_MIN_LENGTH && (!l.allowed || l.allowed.includes(c)))
    })
  )
}

/** Коды строки чека, сохранённые в request_json. */
export function labelsOf(item: { Labels?: unknown } | undefined): string[] {
  return Array.isArray(item?.Labels) ? item.Labels.filter((c): c is string => typeof c === 'string' && c !== '') : []
}

/** Коды из request_json возврата или продажи. */
export function labelsOfRequest(requestJson: string): string[] {
  try {
    const items = (JSON.parse(requestJson) as { receipt?: { Items?: Array<{ Labels?: unknown }> } }).receipt?.Items
    return Array.isArray(items) ? items.flatMap(labelsOf) : []
  } catch {
    return []
  }
}

// ── Какие ИКПУ маркированные ──────────────────────────────────────────────

/**
 * ИКПУ, про которые касса уже знает, что товар маркированный (справочник
 * Pospoint, см. ensureUnits). Нужны подбору: сам он такой товар не берёт — кода
 * под рукой нет. Незнание здесь не страшно: перед пробитием проверка повторится.
 */
export async function markedMxiks(): Promise<Set<string>> {
  try {
    const raw = await getSetting(SettingKey.PospointUnitsCache)
    const cache = raw ? (JSON.parse(raw) as Record<string, { label?: number }>) : {}
    return new Set(Object.keys(cache).filter((m) => (cache[m]?.label ?? 0) > 0))
  } catch {
    return new Set()
  }
}

// ── Окно «Отсканируйте код маркировки» ────────────────────────────────────

const listeners = new Set<() => void>()
let active: { request: MarkRequest; resolve: (codes: MarkCodes) => void; reject: (e: Error) => void } | null = null

function notify(): void {
  for (const cb of [...listeners]) cb()
}

/** Подписка окна. Нет ни одного подписчика — спросить некого, и чек не уйдёт. */
export function subscribeMarkRequest(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
    if (listeners.size === 0) cancelMarkCodes()
  }
}

export function getMarkRequest(): MarkRequest | null {
  return active?.request ?? null
}

/** Попросить кассира отсканировать коды. Закрыл окно — MarkCodesCancelledError. */
export function askMarkCodes(request: MarkRequest): Promise<MarkCodes> {
  if (active || listeners.size === 0) return Promise.reject(new MarkCodesCancelledError(request.kind))
  return new Promise((resolve, reject) => {
    active = { request, resolve, reject }
    notify()
  })
}

export function answerMarkCodes(codes: MarkCodes): void {
  const a = active
  active = null
  notify()
  a?.resolve(codes)
}

export function cancelMarkCodes(): void {
  const a = active
  active = null
  notify()
  a?.reject(new MarkCodesCancelledError(a.request.kind))
}

/**
 * Выполнить операцию, а если ей не хватает кодов — спросить их и повторить.
 * Операция каждый раз проверяет всё заново: пока кассир сканировал, могло
 * измениться что угодно.
 */
export async function withMarkCodes<T>(silent: boolean | undefined, run: (codes: MarkCodes | undefined) => Promise<T>): Promise<T> {
  let codes: MarkCodes | undefined
  for (;;) {
    try {
      return await run(codes)
    } catch (e) {
      if (!(e instanceof MarkCodesNeededError) || silent) throw e
      codes = await askMarkCodes(e.request)
    }
  }
}
