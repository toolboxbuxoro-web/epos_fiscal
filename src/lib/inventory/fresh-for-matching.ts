/**
 * Перед подбором («Подобрать», «Собрать вручную»): остатки в кэше должны
 * быть достаточно свежими, но кассир не должен ждать сеть зря.
 *
 * - Кэш свежий (SSE на связи, полная синхронизация недавно, без подозрений)
 *   → ничего не ждём.
 * - Иначе — полная синхронизация, но ждём её не дольше 8 секунд.
 * - Не успела или упала (плохая сеть, сервер недоступен) → 2 минуты больше
 *   её не ждём: подбираем по тому, что есть, синхронизация идёт фоном.
 *   Остатки перед пробитием всё равно сверяются с сервером, а «товара уже
 *   нет» вернёт к свежему подбору.
 *
 * Внешнее — в параметрах, чтобы тесты проверяли каждый случай.
 */

export type FreshOutcome = 'fresh' | 'synced' | 'late' | 'failed' | 'background'

export const FRESH_WAIT_MS = 8_000
export const STRUGGLE_PAUSE_MS = 2 * 60 * 1000

let strugglingUntil = 0

export async function ensureFreshForMatching(deps: {
  isFresh: () => boolean
  sync: () => Promise<unknown>
  now?: () => number
  waitMs?: number
}): Promise<FreshOutcome> {
  const now = deps.now ?? Date.now
  if (deps.isFresh()) return 'fresh'
  const sync = deps.sync().then(
    () => 'synced' as const,
    () => 'failed' as const,
  )
  if (now() < strugglingUntil) {
    void sync // фоном; кассира не держим
    return 'background'
  }
  const timer = new Promise<'late'>((r) => setTimeout(() => r('late'), deps.waitMs ?? FRESH_WAIT_MS))
  const outcome = await Promise.race([sync, timer])
  if (outcome !== 'synced') strugglingUntil = now() + STRUGGLE_PAUSE_MS
  else strugglingUntil = 0
  return outcome
}

/** Для тестов. */
export function _resetFreshForMatchingForTests(): void {
  strugglingUntil = 0
}
