/**
 * Предчек «Автоввода»: что кассир оформил на деле.
 *
 * В окне Pospoint кассир может поменять количество, убрать или добавить товар,
 * дать скидку, сменить оплату. Pospoint возвращает состав и оплату, как они ушли
 * в ОФД, — сохранять надо их, а не то, что отправляла касса. Здесь только разбор
 * ответа, без запросов и базы. Деньги — тийины, количество — тысячные.
 */

import type { PospointPreResult } from './pospoint-client'

/** Строка чека, как её оформил кассир. */
export interface PreActualLine {
  /** Номер строки в отправленном чеке; -1 — кассир добавил товар сам. */
  index: number
  name: string
  sku?: string
  amount: number
  /** Сумма строки до скидки. */
  gross: number
  discount: number
}

export interface PreActual {
  lines: PreActualLine[]
  /** Состав, количество, цена или скидка не те, что отправляли. */
  itemsChanged: boolean
  cash: number
  /** Карта и онлайн-оплата. */
  card: number
  /** Оформлено в долг: денег по этой части нет. */
  debt: number
  total: number
  /** Pospoint не прислал состав или оплату — взято то, что отправляли. */
  incomplete?: boolean
  /** Чек изменён (или состав пришёл в незнакомом виде), а каким он стал — не узнать. */
  unread?: boolean
  /** Оплата в ответе не сходится с суммой чека. */
  payMismatch?: boolean
}

/** Что отправляли: строки в нашем общем виде (receipt.Items) и ключи из params.items. */
export interface PreSent {
  items: Array<{ name: string; sku?: string; amount: number; gross: number; discount: number }>
  cash: number
  card: number
}

// Чек уже в ОФД: ответ незнакомого вида не должен уронить его сохранение.
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}
const tiyin = (sum: unknown) => Math.round((num(sum) ?? 0) * 100)
const milli = (amount: unknown) => Math.round((num(amount) ?? 0) * 1000)
const listOf = <T>(v: T[] | undefined): T[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === 'object' && x !== null) : []

/** Pospoint допускает расхождение оплаты с суммой чека до 50 сум. */
export const PAY_TOLERANCE_TIYIN = 5_000

/** @param tolerance допустимая разница суммы строки на округлении, тийины. */
export function readPreActual(sent: PreSent, r: PospointPreResult, tolerance = 1): PreActual {
  const answered = listOf(r.items).filter((i) => milli(i.amount) > 0)
  const byIndex = new Map<number, PreActualLine>()
  const added: PreActualLine[] = []
  const put = (index: number, it: (typeof answered)[number]) => {
    const amount = milli(it.amount)
    const discount = tiyin(it.discount)
    const s = sent.items[index]
    const line: PreActualLine = {
      index,
      name: it.name ?? s?.name ?? '',
      ...(it.sku ? { sku: it.sku } : {}),
      amount,
      gross:
        num(it.price) !== null
          ? Math.round((tiyin(it.price) * amount) / 1000)
          : num(it.sum) !== null
            ? tiyin(it.sum) + discount
            : s
              ? Math.round((s.gross * amount) / s.amount)
              : 0,
      discount,
    }
    const same = index >= 0 ? byIndex.get(index) : undefined
    if (same) {
      // Одна строка пришла двумя (кассир добавил ещё штуку) — складываем.
      same.amount += line.amount
      same.gross += line.gross
      same.discount += line.discount
    } else if (index >= 0) byIndex.set(index, line)
    else added.push(line)
  }

  // Сначала — по нашему артикулу, остальное — по названию среди незанятых строк.
  const rest = answered.filter((it) => {
    const i = it.sku ? sent.items.findIndex((s) => s.sku === it.sku) : -1
    if (i >= 0) put(i, it)
    return i < 0
  })
  for (const it of rest) {
    const free = (ok: (s: PreSent['items'][number]) => boolean) =>
      sent.items.findIndex((s, i) => !byIndex.has(i) && s.name === it.name && ok(s))
    const exact = free((s) => s.amount === milli(it.amount))
    put(exact >= 0 ? exact : free(() => true), it)
  }

  let lines = [...[...byIndex.values()].sort((a, b) => a.index - b.index), ...added]
  const noItems = lines.length === 0
  if (noItems) lines = sent.items.map((s, index) => ({ index, name: s.name, amount: s.amount, gross: s.gross, discount: s.discount }))
  const itemsChanged =
    added.length > 0 ||
    lines.length !== sent.items.length ||
    lines.some((l) => {
      const s = sent.items[l.index]!
      return l.amount !== s.amount || Math.abs(l.gross - l.discount - (s.gross - s.discount)) > tolerance
    })

  const lineTotal = lines.reduce((t, l) => t + l.gross - l.discount, 0)
  const total = num(r.total) !== null ? tiyin(r.total) : lineTotal
  const payments = listOf(r.payments).map((p) => ({ type: String(p.type).toUpperCase(), sum: tiyin(p.amount) }))
  const paid = (ok: (type: string) => boolean) => payments.filter((p) => ok(p.type)).reduce((t, p) => t + p.sum, 0)
  let cash = paid((t) => t === 'CASH')
  // Всё, что не наличные и не долг, — безналичная оплата, даже незнакомого вида.
  let card = paid((t) => t !== 'CASH' && t !== 'DEBT')
  const debt = paid((t) => t === 'DEBT')
  const noPayments = cash + card + debt === 0
  const excess = cash + card + debt - total
  const payMismatch = !noPayments && Math.abs(excess) > PAY_TOLERANCE_TIYIN
  // Больше суммы чека наличными бывает только со сдачей.
  if (payMismatch && excess > 0 && cash >= excess) cash -= excess
  if (noPayments) {
    card = Math.min(sent.card, total)
    cash = total - card
  }
  return {
    lines,
    itemsChanged,
    cash,
    card,
    debt,
    total,
    ...(noItems || noPayments || Math.abs(total - lineTotal) > 100 ? { incomplete: true } : {}),
    ...(noItems && (r.changed || r.items != null) ? { unread: true } : {}),
    ...(payMismatch ? { payMismatch: true } : {}),
  }
}

/** Артикул строки для Pospoint: по товару склада, а для второй такой же строки — с номером. */
export function preReceiptSkus(items: Array<{ id: number; server_item_id: number | null }>): string[] {
  const seen = new Map<string, number>()
  return items.map((e) => {
    const base = e.server_item_id != null ? `tb-${e.server_item_id}` : `tb-l${e.id}`
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return n === 1 ? base : `${base}-${n}`
  })
}
