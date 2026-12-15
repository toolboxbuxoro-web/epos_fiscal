/**
 * Multi-shop inventory клиент. Барак-точка для всего модуля.
 *
 * Файлы:
 *   - types.ts            — DTO для общения с сервером
 *   - server-client.ts    — fetch-обёртка над reserve/confirm/release/items/extend
 *   - sse.ts              — подписка на /events с reconnect
 *   - sync.ts             — pull /items в локальный кэш + конфиг
 *   - pending-confirms.ts — DAO над таблицей retry-очереди
 *   - retry.ts            — функции которые гоняем на старте app + по таймеру
 */

export * from './types'
export { InventoryServerClient, InventoryServerError } from './server-client'
export { subscribeToInventoryEvents } from './sse'
export type { SseEvent } from './sse'
export {
  loadInventoryConfig,
  getInventoryClient,
  syncFromServer,
  syncShopConfig,
  upsertRemoteItem,
  applyItemsUpdate,
  markInventoryCacheSuspect,
  getLastFullSyncAt,
} from './sync'
export {
  recordReserved,
  markFiscalOk,
  deletePendingByReservations,
  recordAttemptFailure,
  listFiscalOk,
  listStaleReserved,
  listAll as listAllPendingConfirms,
  markFailed,
} from './pending-confirms'
export type { PendingConfirmRow, PendingConfirmStatus } from './pending-confirms'
export {
  retryFiscalOkPending,
  retryUnconsumePending,
  releaseStaleReserved,
  runInventoryHousekeeping,
} from './retry'
export {
  ensureInventoryRuntime,
  stopInventoryRuntime,
  getInventorySseStatus,
  isInventoryCacheFresh,
} from './runtime'
export { signInWithCode, applyServerMoysklad, signOut, hasActiveSession } from './login'
export type { LoginErrorCode, LoginSuccess, LoginFailure } from './login'
export { onItemsUpdated, emitItemsUpdated } from './event-bus'
export type { ItemsUpdatedPayload } from './event-bus'
export { ensureFreshForMatching, type FreshOutcome } from './fresh-for-matching'
export {
  migrateLocalToServer,
  getMigrationStats,
  type MigrationProgress,
  type MigrationResult,
} from './migrate'
