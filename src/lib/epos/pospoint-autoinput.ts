/**
 * Схема Pospoint «Автоввод» (с декабря 2026): касса отправляет чек, он
 * открывается в Pospoint предчеком, кассир проверяет его и нажимает «Оплатить»,
 * Pospoint сам печатает чек и шлёт его в ОФД. Нам возвращается состав и оплата,
 * как оформил кассир, — без фискального признака, номера ФМ и ссылки для QR.
 *
 * Здесь то, что нужно и логике, и экранам:
 *   - ключ чека вместо признака (`pospoint:<номер документа>`);
 *   - состояние «ждём кассира» — окно поверх программы (PospointAutoInput.tsx);
 *   - какой чек с неизвестным исходом разбирает кассир;
 *   - оповещение экранов об изменениях.
 *
 * Модуль ничего не импортирует из остальной логики Pospoint — её он обслуживает.
 */

// ── Ключ чека вместо фискального признака ─────────────────────────────────

const SIGN_PREFIX = 'pospoint:'

/**
 * Признака Pospoint не даёт, а у нас и на сервере он — уникальный ключ чека
 * (продажи, возвраты, подтверждение остатков). Берём номер документа: он свой у
 * каждого чека и возврата (uuid), и на сервере, где ключ общий для магазинов,
 * не пересечётся. Длина — не больше 54 знаков из 64 возможных.
 */
export function pospointSignOf(payCheckNumber: string): string {
  return SIGN_PREFIX + payCheckNumber
}

/** Это наш ключ, а не признак из ОФД. */
export function isPospointSign(sign: string | null | undefined): boolean {
  return !!sign && sign.startsWith(SIGN_PREFIX)
}

/** Номер документа из нашего ключа. */
export function payCheckOfPospointSign(sign: string): string {
  return sign.slice(SIGN_PREFIX.length)
}

/** Признак для экрана: наш ключ кассиру ни о чём не говорит. */
export function displayFiscalSign(sign: string): string {
  return isPospointSign(sign) ? 'в Pospoint' : sign
}

// ── Оповещение экранов ────────────────────────────────────────────────────

const listeners = new Set<() => void>()

/** Подписка на журнал попыток, ожидание кассира и окно разбора. */
export function subscribePospointUi(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

export function notifyPospointUi(): void {
  for (const cb of [...listeners]) {
    try {
      cb()
    } catch {
      // Экран не должен ронять пробитие чека.
    }
  }
}

// ── Ждём, пока кассир оформит чек в Pospoint ──────────────────────────────

export interface PospointWait {
  kind: 'sale' | 'refund'
  payCheckNumber: string
  /** Суммы отправленного чека, тийины. */
  cash: number
  card: number
  /** Сколько строк в чеке. */
  lines: number
  /** Когда ушёл в Pospoint (epoch ms). */
  since: number
  /** Кассир отложил чек: он ждёт в Pospoint, в разделе «Предчеки». */
  postponed?: boolean
}

let wait: { info: PospointWait; ctrl: AbortController } | null = null

export function getPospointWait(): PospointWait | null {
  return wait?.info ?? null
}

/** Чек уходит в Pospoint. Возвращает сигнал «кассир перестал ждать». */
export function beginPospointWait(info: PospointWait): AbortSignal {
  const ctrl = new AbortController()
  wait = { info, ctrl }
  notifyPospointUi()
  return ctrl.signal
}

/** Pospoint ответил «ждёт»: окна с чеком на экране уже нет, он в «Предчеках». */
export function postponePospointWait(): void {
  if (!wait || wait.info.postponed) return
  wait = { ...wait, info: { ...wait.info, postponed: true } }
  notifyPospointUi()
}

export function endPospointWait(): void {
  if (!wait) return
  wait = null
  notifyPospointUi()
}

/**
 * Кассир больше не ждёт. Чек от этого в Pospoint не отменяется: исход остаётся
 * неизвестным, и попытку надо разобрать.
 */
export function stopPospointWait(): void {
  wait?.ctrl.abort()
}

// ── Окно разбора ──────────────────────────────────────────────────────────

let resolving: string | null = null

/** Номер документа, по которому открыто окно «Оформлен ли чек?». */
export function getPospointResolveTarget(): string | null {
  return resolving
}

export function openPospointResolve(payCheckNumber: string | null): void {
  if (resolving === payCheckNumber) return
  resolving = payCheckNumber
  notifyPospointUi()
}
