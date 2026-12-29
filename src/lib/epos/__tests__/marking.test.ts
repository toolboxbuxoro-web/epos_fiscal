import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ getSetting: async () => null, SettingKey: {} }))

import { marksComplete, marksNeeded, readMarkCode } from '../marking'

const GS = '\u001d'
const SHORT = '0104780023400012' + '21' + 'aB3-Xy/9Qw7Lk'
const TAIL = `91EE08${GS}92${'q'.repeat(43)}=`

describe('readMarkCode', () => {
  it('код с криптохвостом — касса ждёт только часть до разделителя', () => {
    expect(readMarkCode(`${SHORT}${GS}${TAIL}`)).toEqual({ ok: true, codes: [SHORT], full: `${SHORT}${GS}${TAIL}` })
  })
  it('приставка сканера, разделитель в начале и перевод строки в конце не мешают', () => {
    for (const raw of [`]d2${SHORT}${GS}${TAIL}`, `${GS}${SHORT}${GS}${TAIL}\r\n`, `${SHORT}↔${TAIL.replace(GS, '↔')}`]) {
      expect(readMarkCode(raw)).toMatchObject({ ok: true, codes: [SHORT] })
    }
  })
  it('сканер не прислал разделитель — длинный хвост отрезаем, сомнительный короткий пробуем оба раза', () => {
    expect(readMarkCode(`${SHORT}${TAIL.replace(GS, '')}`)).toMatchObject({ codes: [SHORT, `${SHORT}${TAIL.replace(GS, '')}`] })
    expect(readMarkCode(`${SHORT}93abCD`)).toMatchObject({ codes: [`${SHORT}93abCD`, SHORT] })
  })
  it('русская раскладка — возвращаем латиницу', () => {
    const ru: Record<string, string> = { a: 'ф', B: 'И', X: 'Ч', y: 'н', '/': '.', Q: 'Й', w: 'ц', L: 'Д', k: 'л' }
    expect(readMarkCode([...SHORT].map((c) => ru[c] ?? c).join(''))).toMatchObject({ ok: true, codes: [SHORT] })
  })
  it.each(['4780023400012', '12345678', '04780023400012'])('обычный штрихкод %s — отказ', (raw) => {
    expect(readMarkCode(raw)).toMatchObject({ ok: false, reason: expect.stringMatching(/обычный штрихкод/) })
  })
  it('пустое, короткое и нечитаемое — отказ', () => {
    expect(readMarkCode(' \n')).toMatchObject({ ok: false })
    expect(readMarkCode('0104780023')).toMatchObject({ ok: false })
    expect(readMarkCode('ABC123')).toMatchObject({ ok: false, reason: expect.stringMatching(/слишком короткий/) })
    expect(readMarkCode(`${SHORT}€`)).toMatchObject({ ok: false, reason: expect.stringMatching(/английскую/) })
  })
})

describe('сколько кодов', () => {
  it('на штуку — по коду, на весовой товар — один', () => {
    expect([1000, 3000, 2500].map(marksNeeded)).toEqual([1, 3, 1])
  })
  it('полный набор — без повторов, а в возврате ещё и только из чека продажи', () => {
    const a = 'A'.repeat(20)
    const b = 'B'.repeat(20)
    const l = { index: 0, name: 'x', mxik: '1', packageCode: 1, need: 2 }
    expect(marksComplete([l], { 0: [a, b] })).toBe(true)
    expect(marksComplete([l], undefined)).toBe(false)
    expect(marksComplete([l], { 0: [a, a] })).toBe(false)
    expect(marksComplete([l], { 0: [a, 'коротк'] })).toBe(false)
    expect(marksComplete([{ ...l, allowed: [a] }], { 0: [a, b] })).toBe(false)
    const one = { ...l, need: 1 }
    expect(marksComplete([one, { ...one, index: 1 }], { 0: [a], 1: [a] })).toBe(false)
  })
})
