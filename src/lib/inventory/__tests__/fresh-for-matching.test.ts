/**
 * «Подобрать» не ждёт сеть зря: свежий кэш — сразу; иначе синхронизация не
 * дольше 8 секунд; плохая сеть — 2 минуты не ждём совсем.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  _resetFreshForMatchingForTests,
  ensureFreshForMatching,
  FRESH_WAIT_MS,
  STRUGGLE_PAUSE_MS,
} from '../fresh-for-matching'

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 11, 15, 10, 0, 0) })
  _resetFreshForMatchingForTests()
})
afterEach(() => {
  vi.useRealTimers()
})

/** Дождаться результата, прокручивая поддельные часы. */
async function settle<T>(p: Promise<T>): Promise<{ value: T; waitedMs: number }> {
  const t0 = Date.now()
  let out: { v: T } | null = null
  p.then((v) => (out = { v }))
  // Сначала — то, что уже готово (без движения часов), потом время.
  for (let i = 0; i < 10 && !out; i++) await Promise.resolve()
  while (!out) await vi.advanceTimersByTimeAsync(100)
  return { value: (out as { v: T }).v, waitedMs: Date.now() - t0 }
}

const never = () => new Promise<never>(() => {})
const after = (ms: number) => () => new Promise<void>((r) => setTimeout(r, ms))

describe('свежесть перед подбором', () => {
  it('кэш свежий — синхронизацию не запускаем и не ждём', async () => {
    const sync = vi.fn(async () => {})
    const r = await settle(ensureFreshForMatching({ isFresh: () => true, sync }))
    expect(r.value).toBe('fresh')
    expect(sync).not.toHaveBeenCalled()
    expect(r.waitedMs).toBe(0)
  })

  it('кэш не свежий — ждём синхронизацию, если она быстрая', async () => {
    const r = await settle(ensureFreshForMatching({ isFresh: () => false, sync: after(1_500) }))
    expect(r.value).toBe('synced')
    expect(r.waitedMs).toBeLessThan(2_000)
  })

  it('синхронизация висит — ждём не больше 8 секунд', async () => {
    const r = await settle(ensureFreshForMatching({ isFresh: () => false, sync: never }))
    expect(r.value).toBe('late')
    expect(r.waitedMs).toBeLessThanOrEqual(FRESH_WAIT_MS + 100)
  })

  it('сеть плохая — следующие 2 минуты не ждём совсем, синхронизация фоном', async () => {
    await settle(ensureFreshForMatching({ isFresh: () => false, sync: never }))
    const sync = vi.fn(never)
    const r = await settle(ensureFreshForMatching({ isFresh: () => false, sync }))
    expect(r.value).toBe('background')
    expect(r.waitedMs).toBe(0)
    expect(sync).toHaveBeenCalledTimes(1) // фоном всё же пробуем
  })

  it('сервер ответил ошибкой — тоже не держим кассира следующие 2 минуты', async () => {
    const r1 = await settle(
      ensureFreshForMatching({
        isFresh: () => false,
        sync: async () => {
          throw new Error('offline')
        },
      }),
    )
    expect(r1.value).toBe('failed')
    const r2 = await settle(ensureFreshForMatching({ isFresh: () => false, sync: never }))
    expect(r2.value).toBe('background')
  })

  it('через 2 минуты снова пробуем дождаться; удачная синхронизация снимает паузу', async () => {
    await settle(ensureFreshForMatching({ isFresh: () => false, sync: never }))
    vi.setSystemTime(Date.now() + STRUGGLE_PAUSE_MS + 1)
    const r = await settle(ensureFreshForMatching({ isFresh: () => false, sync: after(500) }))
    expect(r.value).toBe('synced')
    const r2 = await settle(ensureFreshForMatching({ isFresh: () => false, sync: after(500) }))
    expect(r2.value).toBe('synced')
  })
})
