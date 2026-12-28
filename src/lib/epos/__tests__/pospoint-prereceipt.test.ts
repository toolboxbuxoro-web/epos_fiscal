/**
 * Разбор ответа Pospoint на предчек: что кассир оформил на деле. Деньги —
 * тийины, количество — тысячные; Pospoint присылает сумы и штуки.
 */
import { describe, expect, it } from 'vitest'
import { preReceiptSkus, readPreActual, type PreSent } from '../pospoint-prereceipt'

const sent: PreSent = {
  items: [
    { name: 'Дрель', sku: 'tb-1', amount: 2000, gross: 4_800_000, discount: 0 },
    { name: 'Свёрла', sku: 'tb-2', amount: 1000, gross: 1_000_000, discount: 5_000 },
  ],
  cash: 5_795_000,
  card: 0,
}
const issued = (over: object = {}) =>
  ({
    payCheckNumber: 'X',
    status: 'ISSUED',
    changed: false,
    items: [
      { sku: 'tb-1', name: 'Дрель', amount: 2, price: 24_000, discount: 0, sum: 48_000 },
      { sku: 'tb-2', name: 'Свёрла', amount: 1, price: 10_000, discount: 50, sum: 9_950 },
    ],
    payments: [{ type: 'CASH', amount: 57_950 }],
    total: 57_950,
    ...over,
  }) as any

describe('readPreActual', () => {
  it('ничего не меняли', () => {
    expect(readPreActual(sent, issued())).toEqual({
      lines: [
        { index: 0, name: 'Дрель', sku: 'tb-1', amount: 2000, gross: 4_800_000, discount: 0 },
        { index: 1, name: 'Свёрла', sku: 'tb-2', amount: 1000, gross: 1_000_000, discount: 5_000 },
      ],
      itemsChanged: false,
      cash: 5_795_000,
      card: 0,
      debt: 0,
      total: 5_795_000,
    })
  })

  it('порядок строк другой — это не изменение', () => {
    const r = issued()
    r.items.reverse()
    const a = readPreActual(sent, r)
    expect(a.itemsChanged).toBe(false)
    expect(a.lines.map((l) => l.index)).toEqual([0, 1])
  })

  it('строку убрали, количество уменьшили', () => {
    const a = readPreActual(sent, issued({ items: [{ sku: 'tb-1', name: 'Дрель', amount: 1, price: 24_000 }], payments: [{ type: 'CARD', amount: 24_000 }], total: 24_000 }))
    expect(a).toMatchObject({ itemsChanged: true, cash: 0, card: 2_400_000, total: 2_400_000 })
    expect(a.lines).toEqual([{ index: 0, name: 'Дрель', sku: 'tb-1', amount: 1000, gross: 2_400_000, discount: 0 }])
  })

  it('дали скидку — изменение, хотя товары те же', () => {
    const r = issued()
    r.items[0].discount = 1_000
    expect(readPreActual(sent, r).itemsChanged).toBe(true)
  })

  it('одна строка пришла двумя — складываем', () => {
    const r = issued()
    r.items = [{ ...r.items[0], amount: 1 }, { ...r.items[0], amount: 1 }, r.items[1]]
    const a = readPreActual(sent, r)
    expect(a.itemsChanged).toBe(false)
    expect(a.lines).toHaveLength(2)
  })

  it('добавили свой товар — index -1', () => {
    const r = issued()
    r.items.push({ name: 'Пакет', amount: 1, price: 500 })
    const a = readPreActual(sent, r)
    expect(a.itemsChanged).toBe(true)
    expect(a.lines.at(-1)).toMatchObject({ index: -1, name: 'Пакет', gross: 50_000 })
  })

  it('артикулов нет — ищем по названию, из одинаковых — с тем же количеством', () => {
    const s: PreSent = {
      items: [
        { name: 'Гвоздь', amount: 1000, gross: 100_000, discount: 0 },
        { name: 'Гвоздь', amount: 3000, gross: 330_000, discount: 0 },
      ],
      cash: 430_000,
      card: 0,
    }
    const a = readPreActual(s, issued({ items: [{ name: 'Гвоздь', amount: 3, price: 1_100 }, { name: 'Гвоздь', amount: 1, price: 1_000 }], total: 4_300, payments: [{ type: 'CASH', amount: 4_300 }] }))
    expect(a.itemsChanged).toBe(false)
    expect(a.lines.map((l) => [l.index, l.amount])).toEqual([[0, 1000], [1, 3000]])
  })

  it('онлайн — к карте, долг — отдельно', () => {
    const a = readPreActual(sent, issued({ payments: [{ type: 'ONLINE', amount: 7_950 }, { type: 'CARD', amount: 30_000 }, { type: 'DEBT', amount: 20_000 }] }))
    expect(a).toMatchObject({ cash: 0, card: 3_795_000, debt: 2_000_000 })
  })

  it('состав или оплату не прислали — берём отправленное и помечаем', () => {
    expect(readPreActual(sent, issued({ items: undefined }))).toMatchObject({ itemsChanged: false, incomplete: true, cash: 5_795_000 })
    expect(readPreActual({ ...sent, cash: 5_000_000, card: 795_000 }, issued({ payments: undefined }))).toMatchObject({
      incomplete: true,
      cash: 5_000_000,
      card: 795_000,
    })
  })

  it('дробное количество и сумма строки сходятся до тийина', () => {
    const s: PreSent = { items: [{ name: 'Кабель', sku: 'tb-3', amount: 2500, gross: 3_750_000, discount: 33 }], cash: 3_749_967, card: 0 }
    const a = readPreActual(s, issued({ items: [{ sku: 'tb-3', name: 'Кабель', amount: 2.5, price: 15_000, discount: 0.33 }], total: 37_499.67, payments: [{ type: 'CASH', amount: 37_499.67 }] }))
    expect(a).toMatchObject({ itemsChanged: false, cash: 3_749_967, total: 3_749_967 })
  })
})

describe('preReceiptSkus', () => {
  it('по товару склада; локальный — по своему id; повтор — с номером', () => {
    expect(
      preReceiptSkus([
        { id: 1, server_item_id: 50 },
        { id: 2, server_item_id: null },
        { id: 1, server_item_id: 50 },
      ]),
    ).toEqual(['tb-50', 'tb-l2', 'tb-50-2'])
  })
})
