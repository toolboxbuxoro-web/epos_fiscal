/**
 * Разобрать одну попытку Pospoint с неизвестным исходом — по кнопке кассира
 * или администратора; фоновая проверка делает то же раз в 10 минут.
 *
 *   - пробита — сохраняем её из журнала (план и оплата той попытки, без
 *     печати: покупатель, скорее всего, ушёл);
 *   - точно не пробита — снимаем запись;
 *   - ФМ мог подписать чек мимо Pospoint — оставляем до сверки человеком;
 *   - касса не ответила — ничего не меняем;
 *   - схема «Автоввод»: спросить Pospoint нельзя — решает кассир
 *     (decidePendingByHand), а касса сверяет его ответ с X-отчётом.
 */

import { AlreadyFiscalizedError, completePospointSale } from './fiscalize'
import { log } from '@/lib/log'
import {
  attemptTotals,
  clearPendingAttempt,
  getPendingAttempt,
  getPospointClient,
  pospointEvidence,
  PospointUserError,
  updatePendingAttempt,
  withShiftResult,
  type PendingAttempt,
  type ShiftDelta,
} from './pospoint'
import { displayFiscalSign, isPospointSign, pospointSignOf } from './pospoint-autoinput'
import { isPospointMethodGone, type PospointReceiptAnswer } from './pospoint-client'
import { completePospointRefund, RefundAlreadyExistsError } from './refund'

export type SettleResult =
  | { status: 'none' }
  | { status: 'saved'; fiscalSign: string; warning?: string }
  | { status: 'cleared' }
  /** ФМ мог подписать мимо Pospoint — снимать только после сверки. */
  | { status: 'blocked' }
  /** Касса не ответила на поиск — разберём позже. */
  | { status: 'unknown' }
  /** «Автоввод»: оформлен ли чек, скажет только кассир. */
  | { status: 'manual' }
  /** Пробита, но сохранить не удалось — запись остаётся. */
  | { status: 'failed'; fiscalSign: string; error: string }

export async function settlePendingAttempt(
  payCheckNumber: string,
  opts: { background?: boolean } = {},
): Promise<SettleResult> {
  const pending = await getPendingAttempt(payCheckNumber)
  if (!pending) return { status: 'none' }
  const client = await getPospointClient({ background: opts.background })
  let found: PospointReceiptAnswer | null
  if (pending.answer) {
    found = pending.answer
  } else {
    try {
      found = await client.getReceiptByPayCheckNumber(payCheckNumber)
    } catch (e) {
      return { status: isPospointMethodGone(e) ? 'manual' : 'unknown' }
    }
    // Чек ушёл по схеме «Автоввод»: «не найден» не доказывает, что его нет.
    if (!found && pending.autoInput) return { status: 'manual' }
  }
  if (found) {
    const fiscalSign = found.fiscalSign ?? ''
    try {
      const r =
        pending.kind === 'sale' ? await completePospointSale(payCheckNumber) : await completePospointRefund(payCheckNumber)
      return r ? { status: 'saved', fiscalSign } : { status: 'failed', fiscalSign, error: 'в журнале нет данных попытки' }
    } catch (e) {
      const savedSign =
        e instanceof AlreadyFiscalizedError
          ? e.fiscalSign
          : e instanceof RefundAlreadyExistsError
            ? e.existing.fiscal_sign
            : null
      // Этот самый чек уже сохранён — запись больше не нужна.
      if (savedSign !== null && savedSign === fiscalSign) {
        await clearPendingAttempt(payCheckNumber)
        return { status: 'saved', fiscalSign }
      }
      return { status: 'failed', fiscalSign, error: e instanceof Error ? e.message : String(e) }
    }
  }
  if (pending.fmMaySigned) return { status: 'blocked' }
  await clearPendingAttempt(payCheckNumber)
  return { status: 'cleared' }
}

// ── Схема «Автоввод»: решает кассир ───────────────────────────────────────

/** Попытка для окна разбора: что отправляли и что с тех пор видно в смене. */
export interface PendingReview {
  payCheckNumber: string
  kind: 'sale' | 'refund'
  at: number
  cash: number
  card: number
  lines: number
  /** Что прибавилось в смене; null — сравнить нельзя. */
  delta: ShiftDelta | null
  verdict: 'moved' | 'still' | 'unknown'
}

async function review(payCheckNumber: string, pending: PendingAttempt) {
  const { delta, after } = await pospointEvidence(await getPospointClient(), pending)
  // Pospoint сам сказал «уже пробит» (fmMaySigned) — чек мог появиться раньше,
  // чем мы запомнили счётчики: «не прибавилось» тогда ничего не доказывает.
  const verdict: PendingReview['verdict'] =
    delta && delta.count > 0 ? 'moved' : delta && !pending.fmMaySigned ? 'still' : 'unknown'
  const info: PendingReview = {
    payCheckNumber,
    kind: pending.kind,
    at: pending.at,
    ...attemptTotals(pending.requestJson),
    delta,
    verdict,
  }
  return { info, after }
}

/** Что отправляли и что говорит X-отчёт. null — попытка уже разобрана. */
export async function reviewPendingAttempt(payCheckNumber: string): Promise<PendingReview | null> {
  const pending = await getPendingAttempt(payCheckNumber)
  return pending ? (await review(payCheckNumber, pending)).info : null
}

/**
 * Кассир посмотрел в Pospoint и ответил, оформлен ли чек.
 *
 * Его слово сверяем с X-отчётом: «оформлен» не примем, если в смене не
 * прибавилось ни одного чека, «чека нет» — если прибавилось или сравнить не с
 * чем: ошибка здесь — второй чек в ОФД. Тогда попытку снимает администратор
 * (Настройки → Pospoint).
 */
export async function decidePendingByHand(payCheckNumber: string, decision: 'done' | 'absent'): Promise<SettleResult> {
  const pending = await getPendingAttempt(payCheckNumber)
  if (!pending) return { status: 'none' }
  if (pending.answer) return settlePendingAttempt(payCheckNumber)
  const what = pending.kind === 'sale' ? 'чек' : 'возврат'
  const source = pending.kind === 'sale' ? 'fiscalize' : 'refund'
  const { info, after } = await review(payCheckNumber, pending)

  if (decision === 'absent') {
    if (info.verdict !== 'still') {
      throw new PospointUserError(
        info.verdict === 'moved'
          ? `С момента отправки в Pospoint появились новые ${pending.kind === 'sale' ? 'чеки' : 'возвраты'} — возможно, один из них этот. Сверьте сумму и время в Pospoint. Если это точно другой, попытку снимет администратор: Настройки → Pospoint.`
          : `Проверить по отчёту смены не удалось. Повторите, когда Pospoint ответит; если ${what}а точно нет, попытку снимет администратор: Настройки → Pospoint.`,
      )
    }
    await clearPendingAttempt(payCheckNumber)
    await log.warn(source, `Pospoint: кассир ответил, что ${what} ${payCheckNumber} не оформлен, — попытка снята`, {
      at: new Date(pending.at).toISOString(),
    })
    return { status: 'cleared' }
  }

  if (info.verdict === 'still') {
    throw new PospointUserError(
      `С момента отправки Pospoint не пробил ни одного ${what}а. Нажмите «Оплатить» в Pospoint, дождитесь печати и ответьте снова.`,
    )
  }
  // Номера чека в Pospoint мы не знаем (0) — возврат по нему оформляют в Pospoint.
  const answer: PospointReceiptAnswer = { id: 0, time: pending.at, fiscalSign: pospointSignOf(payCheckNumber) }
  const result = withShiftResult(pending, answer, info.delta, after)
  await updatePendingAttempt(payCheckNumber, result.attempt)
  await log.warn(source, `Pospoint: кассир подтвердил, что ${what} ${payCheckNumber} оформлен, — сохраняю`, {
    verdict: info.verdict,
    delta: info.delta,
  })
  if (result.warning) {
    await log.error(source, `🚨 Pospoint: ${what} ${payCheckNumber} оформлен на другую сумму, чем отправляла касса`, {
      sent: attemptTotals(pending.requestJson),
      actual: info.delta,
    })
  }
  const settled = await settlePendingAttempt(payCheckNumber)
  return settled.status === 'saved' && result.warning ? { ...settled, warning: result.warning } : settled
}

/** Понятный кассиру итог разбора. */
export function describeSettleResult(r: SettleResult): string {
  switch (r.status) {
    case 'none':
      return 'Попытка уже разобрана.'
    case 'saved':
      return isPospointSign(r.fiscalSign)
        ? 'Чек оформлен в Pospoint — он сохранён в программе.'
        : `Касса успела пробить этот чек (признак ${r.fiscalSign}) — он сохранён в программе.`
    case 'cleared':
      return 'Касса этот чек не пробила — попытка снята, можно пробивать заново.'
    case 'blocked':
      return 'Фискальный модуль мог подписать чек без записи в Pospoint. Сверьте последний чек в Pospoint и в кабинете soliq.uz, затем снимите попытку в Настройки → Pospoint.'
    case 'manual':
      return 'Pospoint не говорит, оформлен ли этот чек. Посмотрите в Pospoint и ответьте в окне «Оформлен ли чек?».'
    case 'unknown':
      return 'Pospoint не ответил — проверить не удалось. Повторите позже.'
    case 'failed':
      return `Касса пробила чек (признак ${displayFiscalSign(r.fiscalSign)}), но сохранить его не удалось: ${r.error}`
  }
}
