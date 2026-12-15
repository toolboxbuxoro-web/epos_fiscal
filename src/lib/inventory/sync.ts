/**
 * Синхронизация локального кэша `esf_items` с удалённым inventory server.
 *
 * Стратегия:
 *   - Bootstrap: при первом включении remote режима — full pull, заливаем
 *     ВСЕ серверные приходы как новые строки с `server_item_id`.
 *   - Incremental: GET /items?updated_since=<last_sync_ts> → upsert по
 *     `server_item_id` (UPDATE если есть, INSERT если новый).
 *   - Live: SSE-канал шлёт `inv.items.updated` с массивом обновлённых
 *     items → upsert тех же полей. Local cache всегда отражает свежие
 *     qty_consumed / qty_reserved (через server's available счёт).
 *
 * **Важно:** локально храним только qty_received с сервера, а qty_consumed
 * локально оставляем 0 (потому что списание идёт через сервер атомарно,
 * а не через локальный consumeEsfItem). Доступность определяется как:
 *   local_available = remote.available — то есть берём с сервера готовое
 *   значение через snapshot колонок qty_received - qty_consumed - qty_reserved.
 *
 * Чтобы matcher это понимал, держим в локальной строке:
 *   - qty_received = remote.available (а не remote.qty_received!)
 *   - qty_consumed = 0
 * Это маленький хак но он позволяет НЕ менять matcher — он сам
 * считает available = qty_received - qty_consumed = remote.available.
 *
 * При фискализации в remote-режиме НЕ вызываем `consumeEsfItem` локально
 * (см. fiscalize.ts dual-mode), вместо этого ждём SSE/refresh от сервера
 * чтобы увидеть новые qty_consumed/qty_reserved.
 */

import { getDb, now } from '@/lib/db/client'
import { getSetting, setSetting } from '@/lib/db/settings'
import { SettingKey } from '@/lib/db/types'
import { log } from '@/lib/log'
import { InventoryServerClient } from './server-client'
import type { RemoteInvItem } from './types'
import { DEMAND_SYNC_KEY } from '@/lib/moysklad/poller'

// ── Свежесть кэша для подбора ──────────────────────────────────────────────

/** Когда последний раз прошла полная синхронизация (epoch ms; 0 — не было). */
let lastFullSyncAt = 0
/**
 * Кэш под подозрением: касса упёрлась в «товара уже нет» — сервер знает
 * остатки лучше. Следующий подбор обязан взять свежие с сервера. Снимается
 * полной синхронизацией.
 */
let cacheSuspect = false

export function getLastFullSyncAt(): number {
  return lastFullSyncAt
}

export function markInventoryCacheSuspect(): void {
  cacheSuspect = true
}

/**
 * Можно ли подбирать по локальному кэшу, не ходя на сервер: живые
 * обновления остатков (SSE) на связи, полная синхронизация была недавно
 * (фоном она идёт раз в 5 минут) и кэш не под подозрением. Иначе подбор
 * сначала синхронизируется.
 */
export function isCacheFresh(opts: { sseConnected: boolean; now?: number; maxAgeMs?: number }): boolean {
  const now = opts.now ?? Date.now()
  const maxAge = opts.maxAgeMs ?? 6 * 60 * 1000
  return opts.sseConnected && !cacheSuspect && lastFullSyncAt > 0 && now - lastFullSyncAt < maxAge
}

/** Для тестов. */
export function _resetSyncFreshnessForTests(): void {
  lastFullSyncAt = 0
  cacheSuspect = false
}

/** Локальная строка-зеркало серверного прихода — только то, что пишет синхронизация. */
interface MirrorRow {
  server_item_id: number
  name: string
  class_code: string
  package_code: string | null
  vat_percent: number
  unit_price_tiyin: number
  qty_received: number
  qty_consumed: number
  received_at: number
}

/** server_item_id → строка; 'dup' — строк с этим id несколько (такие всегда переписываем). */
type Mirror = Map<number, MirrorRow | 'dup'>

async function loadLocalMirror(): Promise<Mirror> {
  const db = await getDb()
  const rows = await db.select<MirrorRow[]>(
    `SELECT server_item_id, name, class_code, package_code, vat_percent,
            unit_price_tiyin, qty_received, qty_consumed, received_at
       FROM esf_items
      WHERE server_item_id IS NOT NULL`,
  )
  const map: Mirror = new Map()
  for (const r of rows) map.set(r.server_item_id, map.has(r.server_item_id) ? 'dup' : r)
  return map
}

function remoteReceivedAtSec(remote: RemoteInvItem): number {
  return Math.floor(new Date(remote.received_at).getTime() / 1000)
}

/** Что записала бы синхронизация — то же, что уже лежит локально? */
export function sameAsRemote(local: MirrorRow, remote: RemoteInvItem): boolean {
  return (
    local.name === remote.name &&
    local.class_code === remote.class_code &&
    (local.package_code ?? '') === (remote.package_code ?? '') &&
    Number(local.vat_percent) === Number(remote.vat_percent) &&
    Number(local.unit_price_tiyin) === Number(remote.unit_price_tiyin) &&
    Number(local.qty_received) === Number(remote.available) &&
    Number(local.qty_consumed) === 0 &&
    Number(local.received_at) === remoteReceivedAtSec(remote)
  )
}

function mirrorFromRemote(remote: RemoteInvItem): MirrorRow {
  return {
    server_item_id: remote.id,
    name: remote.name,
    class_code: remote.class_code,
    package_code: remote.package_code ?? '',
    vat_percent: remote.vat_percent,
    unit_price_tiyin: remote.unit_price_tiyin,
    qty_received: remote.available,
    qty_consumed: 0,
    received_at: remoteReceivedAtSec(remote),
  }
}

/**
 * Прочитать конфиг из настроек. Если нет url/api_key — возвращает null
 * (это значит магазин не залогинен или сессия пуста — AppGate должен
 * был не пустить в приложение).
 */
export async function loadInventoryConfig(): Promise<{
  serverUrl: string
  apiKey: string
  shopSlug: string
} | null> {
  const serverUrl = await getSetting(SettingKey.InventoryServerUrl)
  const apiKey = await getSetting(SettingKey.InventoryShopApiKey)
  const shopSlug = (await getSetting(SettingKey.InventoryShopSlug)) ?? ''
  if (!serverUrl || !apiKey) return null
  return { serverUrl, apiKey, shopSlug }
}

/** Создать клиент или вернуть null если конфиг не валиден. */
export async function getInventoryClient(): Promise<InventoryServerClient | null> {
  const cfg = await loadInventoryConfig()
  if (!cfg) return null
  return new InventoryServerClient(cfg)
}

/**
 * Полная синхронизация: fetch всех приходов с сервера, upsert в локальный
 * кэш. На первом запуске в remote-режиме это full-import; на последующих —
 * delta через `updated_since`.
 *
 * Возвращает {synced, errors} для UI.
 */
export async function syncFromServer(opts: {
  forceFull?: boolean
} = {}): Promise<{ synced: number; errors: number; deleted: number }> {
  const client = await getInventoryClient()
  if (!client) return { synced: 0, errors: 0, deleted: 0 }

  const lastSyncStr = opts.forceFull
    ? null
    : await getSetting(SettingKey.InventoryLastSyncTs)
  const since = lastSyncStr ? new Date(parseInt(lastSyncStr, 10) * 1000).toISOString() : undefined

  let synced = 0
  let errors = 0
  let offset = 0
  const limit = 1000

  // forceFull = полный снимок сервера → собираем ВСЕ виденные server_item_id,
  // чтобы потом удалить локальные строки которых на сервере больше нет
  // (TRUNCATE / ручное удаление прихода / снятие с учёта).
  //
  // При delta-sync (updated_since) этот Set НЕПОЛНЫЙ — сервер вернул только
  // изменённые с момента курсора. Поэтому reconcile-удаление делаем ТОЛЬКО
  // при forceFull, иначе снесли бы валидные неизменённые приходы.
  const seenServerIds = new Set<number>()

  // Запоминаем server_time от первого ответа — это будет наш cursor
  // для следующего delta-sync. Ставим до начала цикла, чтобы не пропустить
  // изменения произошедшие во время самого sync.
  let firstServerTime: string | null = null

  // Локальное зеркало одним запросом: строку, которая не изменилась, не
  // переписываем. Раньше каждая из ~1,5 тыс. строк шла своими SELECT и
  // UPDATE (каждый UPDATE — отдельная транзакция с записью на диск), и
  // «Подобрать» в «Чеке по сумме» ждал этого на каждом нажатии.
  const mirror = await loadLocalMirror()

  // eslint-disable-next-line no-constant-condition
  while (true) {
    let resp
    try {
      resp = await client.listItems({
        updated_since: since,
        limit,
        offset,
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      await log.warn('inventory.sync', `listItems failed: ${msg}`)
      throw e
    }

    if (!firstServerTime) firstServerTime = resp.server_time
    if (resp.items.length === 0) break

    for (const remote of resp.items) {
      try {
        const local = mirror.get(remote.id)
        if (local === undefined) {
          await upsertRemoteItem(remote, 'insert')
          mirror.set(remote.id, mirrorFromRemote(remote))
        } else if (local === 'dup' || !sameAsRemote(local, remote)) {
          await upsertRemoteItem(remote, 'update')
          if (local !== 'dup') mirror.set(remote.id, mirrorFromRemote(remote))
        }
        seenServerIds.add(remote.id)
        synced++
      } catch (e) {
        errors++
        const msg = e instanceof Error ? e.message : String(e)
        await log.warn(
          'inventory.sync',
          `upsert id=${remote.id} (${remote.name}): ${msg}`,
        )
      }
    }

    if (resp.items.length < limit) break
    offset += limit
  }

  // ── Reconcile: убрать локальные строки которых на сервере нет ──────────
  // Только при forceFull (полный снимок). Сервер = источник правды:
  // если прихода нет на сервере — его не должно быть и в локальном кэше,
  // иначе matcher подберёт «призрак» которого фактически нет на складе.
  let deleted = 0
  if (opts.forceFull) {
    try {
      deleted = await reconcileDeletedItems(seenServerIds)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      await log.warn('inventory.sync', `reconcile failed: ${msg}`)
    }
    // Остатки всех приходов только что взяты с сервера целиком.
    lastFullSyncAt = Date.now()
    cacheSuspect = false
  }

  if (firstServerTime) {
    // Стораджим как unix-сек чтобы согласовываться с другими timestamp'ами в БД.
    const epochSec = Math.floor(new Date(firstServerTime).getTime() / 1000)
    await setSetting(SettingKey.InventoryLastSyncTs, String(epochSec))
  }

  await log.info(
    'inventory.sync',
    `Sync complete: ${synced} items, ${errors} errors, ${deleted} удалено (reconcile)`,
  )
  return { synced, errors, deleted }
}

/**
 * Удалить из локального кэша `esf_items` (source='remote') строки которых
 * НЕТ в свежем снимке сервера (`seenServerIds`).
 *
 * Защита fiscal-истории: `match_items.esf_item_id` имеет FK
 * `ON DELETE RESTRICT`. Строку на которую ссылается прошлая фискализация
 * нельзя физически удалить (PG/SQLite кинет ошибку, sync упал бы). Поэтому:
 *
 *   - orphan БЕЗ ссылок из match_items → DELETE (чистое удаление)
 *   - orphan СО ссылкой из match_items → не удаляем, но обнуляем доступный
 *     остаток (qty_received := qty_consumed) + помечаем notes, чтобы matcher
 *     его больше НИКОГДА не подбирал, а аудит истории сохранился.
 *
 * Чанкуем по 500 — обход лимита переменных SQLite в IN(...).
 */
async function reconcileDeletedItems(
  seenServerIds: Set<number>,
): Promise<number> {
  const db = await getDb()
  // Все локальные remote-строки + флаг «используется в match_items».
  const rows = await db.select<
    Array<{ id: number; server_item_id: number | null; used: number }>
  >(
    `SELECT e.id,
            e.server_item_id,
            EXISTS(
              SELECT 1 FROM match_items mi WHERE mi.esf_item_id = e.id
            ) AS used
       FROM esf_items e
      WHERE e.source = 'remote'`,
  )

  const hardDelete: number[] = []
  const softVoid: number[] = []
  for (const r of rows) {
    // server_item_id == null — legacy excel-импорт, не трогаем (он не из
    // серверного пула, reconcile к нему неприменим).
    if (r.server_item_id == null) continue
    if (seenServerIds.has(r.server_item_id)) continue // ещё живой на сервере
    if (r.used) softVoid.push(r.id)
    else hardDelete.push(r.id)
  }

  const ts = now()
  // Soft-void: остаток в ноль + пометка. Matcher фильтрует available>=1000,
  // так что 0 остаток = товар исчезает из подбора, но строка цела для аудита.
  for (let i = 0; i < softVoid.length; i += 500) {
    const chunk = softVoid.slice(i, i + 500)
    const ph = chunk.map((_, j) => `$${j + 2}`).join(',')
    await db.execute(
      `UPDATE esf_items
         SET qty_received = qty_consumed,
             imported_at = $1,
             notes = '[удалён на сервере — сохранён для истории фискализаций]'
       WHERE id IN (${ph})`,
      [ts, ...chunk],
    )
  }
  // Hard-delete: чистое удаление осиротевших без истории.
  for (let i = 0; i < hardDelete.length; i += 500) {
    const chunk = hardDelete.slice(i, i + 500)
    const ph = chunk.map((_, j) => `$${j + 1}`).join(',')
    await db.execute(`DELETE FROM esf_items WHERE id IN (${ph})`, chunk)
  }

  if (softVoid.length > 0) {
    await log.info(
      'inventory.sync',
      `reconcile: ${softVoid.length} приходов обнулены (есть история фискализаций, не удаляем физически)`,
    )
  }
  return hardDelete.length + softVoid.length
}

/**
 * Upsert одной серверной записи в локальный кэш.
 *
 * Маппинг:
 *   - server.qty_received → local.qty_received? Нет — мы пишем `available`
 *     как qty_received, а qty_consumed=0. Это позволяет существующему
 *     matcher'у работать без изменений (он считает available =
 *     qty_received − qty_consumed).
 *   - server.id → local.server_item_id (NEW колонка из миграции 003)
 *   - source = 'remote' (новый источник)
 */
export async function upsertRemoteItem(
  remote: RemoteInvItem,
  /** Уже известно по зеркалу, есть ли строка, — не спрашиваем базу ещё раз. */
  known?: 'insert' | 'update',
): Promise<void> {
  const db = await getDb()
  const ts = now()
  const receivedAtSec = remoteReceivedAtSec(remote)

  // Есть ли локальная строка по server_item_id?
  const exists =
    known != null
      ? known === 'update'
      : (
          await db.select<Array<{ id: number }>>(`SELECT id FROM esf_items WHERE server_item_id = $1 LIMIT 1`, [
            remote.id,
          ])
        ).length > 0

  if (exists) {
    await db.execute(
      `UPDATE esf_items
         SET name = $1,
             class_code = $2,
             package_code = $3,
             vat_percent = $4,
             unit_price_tiyin = $5,
             qty_received = $6,
             qty_consumed = 0,
             received_at = $7,
             imported_at = $8
       WHERE server_item_id = $9`,
      [
        remote.name,
        remote.class_code,
        remote.package_code ?? '',
        remote.vat_percent,
        remote.unit_price_tiyin,
        remote.available, // ← qty_received локально = remote.available
        receivedAtSec,
        ts,
        remote.id,
      ],
    )
  } else {
    await db.execute(
      `INSERT INTO esf_items
         (source, external_id, name, barcode, class_code, package_code,
          vat_percent, owner_type, unit_price_tiyin, qty_received, qty_consumed,
          received_at, imported_at, notes, server_item_id)
       VALUES ('remote', NULL, $1, NULL, $2, $3, $4, 0, $5, $6, 0, $7, $8, NULL, $9)`,
      [
        remote.name,
        remote.class_code,
        remote.package_code ?? '',
        remote.vat_percent,
        remote.unit_price_tiyin,
        remote.available,
        receivedAtSec,
        ts,
        remote.id,
      ],
    )
  }
}

/**
 * Подтянуть конфиг магазина (МС-creds + точка продаж + кассир) с сервера
 * и записать в локальный SettingKey.* — те же поля, что юзер вводит в
 * Settings.tsx при ручной настройке.
 *
 * Вызывается:
 *   - На старте программы если remote-режим включён (App.tsx)
 *   - При нажатии «Применить настройки от админа» в Settings UI
 *   - Опционально по таймеру (раз в N минут) для подхвата новых creds
 *
 * Если магазин на сервере не сконфигурирован (нет МС-creds) — log.warn
 * и Settings остаются как были (null поля не пишем — UI Settings.tsx
 * сам покажет «нет привязки, обратитесь к админу»).
 */
export async function syncShopConfig(): Promise<{
  applied: boolean
  reason?: string
}> {
  const client = await getInventoryClient()
  if (!client) return { applied: false, reason: 'remote disabled' }

  let me
  try {
    me = await client.getShopMe()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await log.warn('inventory.sync', `getShopMe failed: ${msg}`)
    return { applied: false, reason: msg }
  }

  // Если на сервере МС не привязан — не перетираем то что уже есть локально.
  // Кассир мог вручную настроить, ждём пока админ внесёт в админке.
  if (!me.moysklad.basic_credentials) {
    await log.warn(
      'inventory.sync',
      `Shop ${me.shop.slug} не имеет МС-привязки в админке — пропускаю sync creds`,
    )
    return { applied: false, reason: 'shop_not_configured_in_admin' }
  }

  const updates: Partial<Record<string, string>> = {
    [SettingKey.MoyskladCredentials]: me.moysklad.basic_credentials,
  }
  if (me.moysklad.login) updates[SettingKey.MoyskladLogin] = me.moysklad.login
  if (me.moysklad.employee_id)
    updates[SettingKey.MoyskladEmployeeId] = me.moysklad.employee_id
  if (me.moysklad.employee_name)
    updates[SettingKey.MoyskladEmployeeName] = me.moysklad.employee_name

  // Склад, статус и счета выбирает сама касса и отправляет на сервер.
  // Отсюда только заполняем пробелы: касса после обновления или
  // переустановки получает выбор, сделанный раньше. Уже выбранное локально
  // не перетираем — если отправка на сервер не прошла (не было связи),
  // старое значение с сервера откатило бы свежий выбор кассира.
  const [localStore, localState, localAccounts] = await Promise.all([
    getSetting(SettingKey.MoyskladStoreId),
    getSetting(SettingKey.MoyskladDemandStateId),
    getSetting(SettingKey.MoyskladPaymentAccounts),
  ])
  if (!localStore && !localState && me.moysklad.store_id && me.moysklad.demand_state_id) {
    updates[SettingKey.MoyskladStoreId] = me.moysklad.store_id
    updates[SettingKey.MoyskladStoreName] = me.moysklad.store_name ?? ''
    updates[SettingKey.MoyskladDemandStateId] = me.moysklad.demand_state_id
    updates[SettingKey.MoyskladDemandStateName] = me.moysklad.demand_state_name ?? ''
    // Новый фильтр опроса — пусть пройдёт по последним суткам.
    updates[DEMAND_SYNC_KEY] = ''
  }
  const serverAccounts = me.moysklad.payment_accounts ?? {}
  const localAccountsEmpty = !localAccounts || localAccounts === '{}'
  if (localAccountsEmpty && Object.keys(serverAccounts).length > 0) {
    updates[SettingKey.MoyskladPaymentAccounts] = JSON.stringify(serverAccounts)
  }

  const db = await getDb()
  const ts = now()
  for (const [key, value] of Object.entries(updates)) {
    if (value == null) continue
    await db.execute(
      `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, ts],
    )
  }

  await log.info(
    'inventory.sync',
    `Shop config synced from admin: shop=${me.shop.slug}, ms_login=${me.moysklad.login ?? '?'}, store=${me.moysklad.store_name ?? '—'}, state=${me.moysklad.demand_state_name ?? '—'}`,
  )
  return { applied: true }
}

/**
 * Применить SSE-событие к локальному кэшу.
 * Сервер пушит `inv.items.updated` с массивом обновлённых записей.
 * Каждая запись содержит id, qty_received, qty_consumed, qty_reserved, available.
 *
 * В нашей модели local.qty_received хранит *available* — поэтому здесь
 * просто UPDATE qty_received = available для существующих server_item_id.
 */
/**
 * Счётчик подряд-failed UPDATE'ов SSE. Если кэш разъезжается с сервером
 * (UPDATE падает из-за FK / BUSY / soft-void строки) — тихие skip'ы могут
 * привести к ситуации «локально available больше чем на сервере → reserve
 * упирается в inv_items_check». При накоплении N failed подряд триггерим
 * `syncFromServer({forceFull:true})` — пересинхронизация лечит расхождение.
 */
let consecutiveUpdateFailures = 0
const FAILED_UPDATES_THRESHOLD = 5

export async function applyItemsUpdate(
  items: Array<{ id: number; available: number }>,
): Promise<void> {
  if (!Array.isArray(items) || items.length === 0) return
  const db = await getDb()
  const ts = now()
  let failedThisBatch = 0
  for (const it of items) {
    try {
      await db.execute(
        `UPDATE esf_items
           SET qty_received = $1, qty_consumed = 0, imported_at = $2
         WHERE server_item_id = $3`,
        [it.available, ts, it.id],
      )
    } catch (e) {
      failedThisBatch++
      await log
        .warn(
          'inventory.sse',
          `UPDATE esf_items упал для server_item_id=${it.id}: ` +
            (e instanceof Error ? e.message : String(e)),
        )
        .catch(() => {})
    }
  }
  if (failedThisBatch > 0) {
    consecutiveUpdateFailures += failedThisBatch
    if (consecutiveUpdateFailures >= FAILED_UPDATES_THRESHOLD) {
      await log
        .warn(
          'inventory.sse',
          `Накоплено ${consecutiveUpdateFailures} failed UPDATE — ` +
            `триггерим forceFull-синк чтобы кэш не разъезжался с сервером.`,
        )
        .catch(() => {})
      consecutiveUpdateFailures = 0
      // forceFull в фоне — не ждём, чтобы SSE-handler не блокировался.
      void syncFromServer({ forceFull: true }).catch((e) => {
        log
          .error(
            'inventory.sse',
            `forceFull-recovery упал: ${e instanceof Error ? e.message : String(e)}`,
          )
          .catch(() => {})
      })
    }
  } else {
    // Сброс счётчика на успешном батче — считаем только подряд-failures.
    consecutiveUpdateFailures = 0
  }
}
