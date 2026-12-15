/**
 * Синхронизация приходов с сервером пишет в локальную базу только то, что
 * изменилось, и знает, свежий ли кэш для подбора.
 *
 * Раньше каждая из ~1,5 тыс. строк шла своими SELECT и UPDATE (каждый
 * UPDATE — транзакция с записью на диск) — и «Подобрать» в «Чеке по сумме»
 * ждал этого на каждом нажатии.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const H = vi.hoisted(() => ({
  rows: [] as any[],
  seq: 1,
  ops: { mirror: 0, oneSelect: 0, update: 0, insert: 0, del: 0, voided: 0 },
  settings: new Map<string, string>(),
  /** Страницы ответа сервера; каждый вызов listItems отдаёт следующий кусок по offset. */
  server: [] as any[],
  pageSize: 1000,
}))

vi.mock('@/lib/db/client', () => ({
  now: () => 1_765_000_000,
  getDb: async () => ({
    select: async (sql: string, params: any[] = []) => {
      if (/SELECT server_item_id, name, class_code/.test(sql)) {
        H.ops.mirror++
        return H.rows.filter((r) => r.server_item_id != null).map((r) => ({ ...r }))
      }
      if (/SELECT id FROM esf_items WHERE server_item_id = \$1/.test(sql)) {
        H.ops.oneSelect++
        return H.rows.filter((r) => r.server_item_id === params[0]).map((r) => ({ id: r.id }))
      }
      if (/SELECT e\.id,/.test(sql)) {
        return H.rows.filter((r) => r.source === 'remote').map((r) => ({ id: r.id, server_item_id: r.server_item_id, used: 0 }))
      }
      throw new Error(`unexpected select: ${sql}`)
    },
    execute: async (sql: string, p: any[] = []) => {
      if (/UPDATE esf_items\s+SET name = \$1/.test(sql)) {
        H.ops.update++
        for (const r of H.rows.filter((x) => x.server_item_id === p[8])) {
          Object.assign(r, {
            name: p[0],
            class_code: p[1],
            package_code: p[2],
            vat_percent: p[3],
            unit_price_tiyin: p[4],
            qty_received: p[5],
            qty_consumed: 0,
            received_at: p[6],
            imported_at: p[7],
          })
        }
        return
      }
      if (/INSERT INTO esf_items/.test(sql)) {
        H.ops.insert++
        H.rows.push({
          id: H.seq++,
          source: 'remote',
          server_item_id: p[8],
          name: p[0],
          class_code: p[1],
          package_code: p[2],
          vat_percent: p[3],
          unit_price_tiyin: p[4],
          qty_received: p[5],
          qty_consumed: 0,
          received_at: p[6],
          imported_at: p[7],
          notes: null,
        })
        return
      }
      if (/DELETE FROM esf_items WHERE id IN/.test(sql)) {
        H.ops.del += p.length
        H.rows = H.rows.filter((r) => !p.includes(r.id))
        return
      }
      if (/SET qty_received = qty_consumed/.test(sql)) {
        H.ops.voided++
        return
      }
      throw new Error(`unexpected execute: ${sql}`)
    },
  }),
}))
vi.mock('@/lib/db/settings', () => ({
  getSetting: async (k: string) => H.settings.get(k) ?? null,
  setSetting: async (k: string, v: string) => {
    H.settings.set(k, v)
  },
}))
vi.mock('@/lib/log', () => ({ log: { info: async () => {}, warn: async () => {}, error: async () => {}, debug: async () => {} } }))
vi.mock('@/lib/moysklad/poller', () => ({ DEMAND_SYNC_KEY: 'moysklad.demand_last_sync_epoch_sec' }))
vi.mock('../server-client', () => ({
  InventoryServerClient: class {
    async listItems(opts: { offset?: number; limit?: number }) {
      const off = opts.offset ?? 0
      return { items: H.server.slice(off, off + H.pageSize), server_time: '2026-12-15T10:00:00.000Z' }
    }
  },
}))

import { SettingKey } from '@/lib/db/types'
import {
  _resetSyncFreshnessForTests,
  getLastFullSyncAt,
  isCacheFresh,
  markInventoryCacheSuspect,
  syncFromServer,
} from '../sync'

function item(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    organization_id: 'default',
    name: `Товар ${id}`,
    class_code: '08467001003000000',
    package_code: '1500764',
    vat_percent: 12,
    unit_price_tiyin: 15_000_000,
    qty_received: 10_000,
    qty_consumed: 0,
    qty_reserved: 0,
    available: 10_000,
    received_at: '2026-12-01T12:00:00.000Z',
    imported_at: '2026-12-01T12:00:00.000Z',
    source_doc: '01122026',
    ...over,
  }
}

const writes = () => H.ops.update + H.ops.insert

beforeEach(() => {
  H.rows = []
  H.seq = 1
  H.ops = { mirror: 0, oneSelect: 0, update: 0, insert: 0, del: 0, voided: 0 }
  H.settings.clear()
  H.settings.set(SettingKey.InventoryServerUrl, 'https://inv.test')
  H.settings.set(SettingKey.InventoryShopApiKey, 'k')
  H.server = Array.from({ length: 1445 }, (_, i) => item(i + 1))
  H.pageSize = 1000
  _resetSyncFreshnessForTests()
})

describe('синхронизация пишет только изменённое', () => {
  it('первый раз — вставляет всё; базу о каждой строке отдельно не спрашивает', async () => {
    const r = await syncFromServer({ forceFull: true })
    expect(r).toMatchObject({ synced: 1445, errors: 0 })
    expect(H.ops).toMatchObject({ insert: 1445, update: 0, oneSelect: 0, mirror: 1 })
  })

  it('повторная полная синхронизация без изменений — ни одной записи в базу', async () => {
    await syncFromServer({ forceFull: true })
    H.ops = { mirror: 0, oneSelect: 0, update: 0, insert: 0, del: 0, voided: 0 }
    const r = await syncFromServer({ forceFull: true })
    expect(r).toMatchObject({ synced: 1445, deleted: 0 })
    expect(writes()).toBe(0)
  })

  it('продали одну позицию — ровно одна запись, остаток верный', async () => {
    await syncFromServer({ forceFull: true })
    H.server[41] = item(42, { available: 7_000 })
    H.ops = { mirror: 0, oneSelect: 0, update: 0, insert: 0, del: 0, voided: 0 }
    await syncFromServer({ forceFull: true })
    expect(H.ops.update).toBe(1)
    expect(H.ops.insert).toBe(0)
    expect(H.rows.find((r) => r.server_item_id === 42).qty_received).toBe(7_000)
  })

  it('каждое поле, которое пишет синхронизация, сравнивается', async () => {
    const changes: Array<Record<string, unknown>> = [
      { name: 'Другое имя' },
      { class_code: '07326999999000000' },
      { package_code: null },
      { vat_percent: 0 },
      { unit_price_tiyin: 14_000_000 },
      { available: 0 },
      { received_at: '2026-12-02T12:00:00.000Z' },
    ]
    await syncFromServer({ forceFull: true })
    for (const ch of changes) {
      H.server[0] = item(1, ch)
      H.ops.update = 0
      await syncFromServer({ forceFull: true })
      expect(H.ops.update, JSON.stringify(ch)).toBe(1)
      H.server[0] = item(1)
      await syncFromServer({ forceFull: true }) // вернуть как было
    }
  })

  it('сервер прислал число строкой (bigint из Postgres) — не изменение', async () => {
    await syncFromServer({ forceFull: true })
    H.server = H.server.map((it) => ({ ...it, unit_price_tiyin: String(it.unit_price_tiyin), available: String(it.available) }))
    H.ops.update = 0
    await syncFromServer({ forceFull: true })
    expect(H.ops.update).toBe(0)
  })

  it('локально у позиции два дубля — переписываем, как раньше', async () => {
    await syncFromServer({ forceFull: true })
    H.rows.push({ ...H.rows[0], id: 99_999 })
    H.ops.update = 0
    await syncFromServer({ forceFull: true })
    expect(H.ops.update).toBe(1)
  })

  it('позиция попала на обе страницы (сдвиг при листании) — не вставляется дважды', async () => {
    H.server = [...H.server.slice(0, 1000), H.server[999], ...H.server.slice(1000)]
    await syncFromServer({ forceFull: true })
    expect(H.rows.filter((r) => r.server_item_id === 1000)).toHaveLength(1)
  })

  it('на сервере удалили — локально убираем (сверка удалений работает)', async () => {
    await syncFromServer({ forceFull: true })
    H.server = H.server.filter((it) => it.id !== 7)
    const r = await syncFromServer({ forceFull: true })
    expect(r.deleted).toBe(1)
    expect(H.rows.some((x) => x.server_item_id === 7)).toBe(false)
  })
})

describe('свежесть кэша для подбора', () => {
  it('после полной синхронизации и с живыми обновлениями — подбираем по кэшу', async () => {
    expect(isCacheFresh({ sseConnected: true })).toBe(false) // синхронизации ещё не было
    await syncFromServer({ forceFull: true })
    expect(getLastFullSyncAt()).toBeGreaterThan(0)
    expect(isCacheFresh({ sseConnected: true })).toBe(true)
  })

  it('живые обновления не на связи — кэш не свежий', async () => {
    await syncFromServer({ forceFull: true })
    expect(isCacheFresh({ sseConnected: false })).toBe(false)
  })

  it('полной синхронизации не было больше 6 минут — не свежий', async () => {
    await syncFromServer({ forceFull: true })
    expect(isCacheFresh({ sseConnected: true, now: Date.now() + 5 * 60_000 })).toBe(true)
    expect(isCacheFresh({ sseConnected: true, now: Date.now() + 6 * 60_000 + 1 })).toBe(false)
  })

  it('«товара уже нет» — кэш под подозрением до следующей полной синхронизации', async () => {
    await syncFromServer({ forceFull: true })
    markInventoryCacheSuspect()
    expect(isCacheFresh({ sseConnected: true })).toBe(false)
    await syncFromServer() // выгрузка только изменений подозрение не снимает
    expect(isCacheFresh({ sseConnected: true })).toBe(false)
    await syncFromServer({ forceFull: true })
    expect(isCacheFresh({ sseConnected: true })).toBe(true)
  })
})
