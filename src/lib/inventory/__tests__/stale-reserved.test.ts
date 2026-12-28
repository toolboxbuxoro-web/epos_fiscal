/**
 * Уборка старых резервов не трогает чек, который кассир сейчас оформляет.
 *
 * По схеме Pospoint «Автоввод» это до получаса, а уборка отпускает резервы
 * старше 10 минут: чек пробился бы, а остаток на сервере не списался.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const H = vi.hoisted(() => ({ busy: false, released: [] as unknown[] }))
vi.mock('@/lib/epos/pospoint', () => ({ isPospointForegroundBusy: () => H.busy }))
vi.mock('@/lib/db/client', () => ({ getDb: vi.fn() }))
vi.mock('@/lib/log', () => ({ log: { info: async () => {}, warn: async () => {}, error: async () => {} } }))
vi.mock('../sync', () => ({
  getInventoryClient: async () => ({ release: async (r: unknown) => void H.released.push(r) }),
}))
vi.mock('../pending-confirms', () => ({
  listStaleReserved: async () => [{ reservation_id: 'res-1' }],
  markFailed: async () => {},
  recordAttemptFailure: async () => {},
}))

import { releaseStaleReserved } from '../retry'

describe('releaseStaleReserved', () => {
  beforeEach(() => {
    H.released = []
  })

  it('идёт чек Pospoint — ничего не отпускаем', async () => {
    H.busy = true
    expect(await releaseStaleReserved()).toEqual({ released: 0 })
    expect(H.released).toEqual([])
  })

  it('касса свободна — зависший резерв отпускаем', async () => {
    H.busy = false
    expect(await releaseStaleReserved()).toEqual({ released: 1 })
    expect(H.released).toHaveLength(1)
  })
})
