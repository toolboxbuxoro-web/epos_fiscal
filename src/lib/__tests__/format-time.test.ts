import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { formatDateTime, parseFiscalDateTime } from '@/lib/format'

describe('время чека на экране', () => {
  const tz = process.env.TZ
  beforeAll(() => {
    process.env.TZ = 'Asia/Tashkent'
  })
  afterAll(() => {
    if (tz === undefined) delete process.env.TZ
    else process.env.TZ = tz
  })

  it('чек в 16:54 показан как 16:54, а не 21:54', () => {
    expect(formatDateTime(parseFiscalDateTime('20261228165443'))).toBe('28.12.2026 16:54')
  })

  it('вечерний чек остаётся в своём дне', () => {
    expect(formatDateTime(parseFiscalDateTime('20261227193000'))).toBe('27.12.2026 19:30')
  })

  it('непонятный формат — 0, экран возьмёт время записи', () => {
    expect(parseFiscalDateTime('2026-12-28 16:54:43')).toBe(0)
    expect(parseFiscalDateTime('')).toBe(0)
  })
})
