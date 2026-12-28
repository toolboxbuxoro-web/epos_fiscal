/**
 * Разобрать одну попытку Pospoint с неизвестным исходом — по кнопке кассира
 * или администратора; фоновая проверка делает то же раз в 10 минут.
 *
 *   - пробита — сохраняем её из журнала (план и оплата той попытки, без
 *     печати: покупатель, скорее всего, ушёл);
 *   - точно не пробита — снимаем запись;
 *   - ФМ мог подписать чек мимо Pospoint — оставляем до сверки человеком;
 *   - касса не ответила — ничего не меняем;
 *   - предчек «Автоввода» ещё открыт в Pospoint — ждём, пока кассир его
 *     оформит или отклонит;
 *   - Pospoint сказать не может (переходный режим, стёр свою базу) — решает
 *     кассир (decidePendingByHand), а касса сверяет его ответ с X-отчётом.
 */

import { AlreadyFiscalizedError, completePospointSale } from './fiscalize'
import { log } from '@/lib/log'
import {
  attemptTotals,
  clearPendingAttempt,
  findOutcome,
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
import type { PospointReceiptAnswer } from './pospoint-client'
import { completePospointRefund, RefundAlreadyExistsError } from './refund'

export type SettleResult =
  | { status: 'none' }
  | { status: 'saved'; fiscalSign: string; warning?: string }
  | { status: 'cleared' }
  /** ФМ мог подписать мимо Pospoint — снимать только после сверки. */
  | { status: 'blocked' }
  /** Касса не ответила на поиск — разберём позже. */
  | { status: 'unknown' }
  /** Предчек открыт в Pospoint: кассир его ещё не оформил. */
  | { status: 'waiting' }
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
  const outcome = await findOutcome(client, payCheckNumber, pending, 1)
  if (outcome.status === 'found') {
    const fiscalSign = outcome.answer.fiscalSign ?? ''
    const { warning } = outcome.pending
    try {
      const r =
        pending.kind === 'sale' ? await completePospointSale(payCheckNumber) : await completePospointRefund(payCheckNumber)
      // Пока ждали очереди, попытку разобрала другая проверка.
      if (!r && !(await getPendingAttempt(payCheckNumber))) return { status: 'none' }
      return r
        ? { status: 'saved', fiscalSign, ...(warning ? { warning } : {}) }
        : { status: 'failed', fiscalSign, error: 'в журнале нет данных попытки' }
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
  if (outcome.status !== 'absent') return { status: outcome.status }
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
  /**
   * found — прибавился ровно один чек на ту же сумму; moved — что-то
   * прибавилось; still — ничего; unknown — сравнить нельзя.
   */
  verdict: 'found' | 'moved' | 'still' | 'unknown'
}

async function review(payCheckNumber: string, pending: PendingAttempt) {
  const { delta, after } = await pospointEvidence(await getPospointClient(), pending)
  const totals = attemptTotals(pending.requestJson)
  let verdict: PendingReview['verdict'] = 'unknown'
  if (delta && delta.count > 0) {
    const same = delta.count === 1 && Math.abs(delta.cash + delta.card - totals.cash - totals.card) <= 1
    verdict = same ? 'found' : 'moved'
  } else if (delta && !pending.fmMaySigned) {
    // fmMaySigned: Pospoint сам сказал «уже пробит» — чек мог появиться раньше,
    // чем мы запомнили счётчики, и «не прибавилось» ничего не доказывает.
    verdict = 'still'
  }
  const info: PendingReview = { payCheckNumber, kind: pending.kind, at: pending.at, ...totals, delta, verdict }
  return { info, after }
}

/**
 * Что отправляли и что говорит X-отчёт; `evidence: false` — без отчёта, если
 * исход знает сам Pospoint. null — попытка уже разобрана.
 */
export async function reviewPendingAttempt(
  payCheckNumber: string,
  opts: { evidence?: boolean } = {},
): Promise<PendingReview | null> {
  const pending = await getPendingAttempt(payCheckNumber)
  if (!pending) return null
  if (opts.evidence !== false) return (await review(payCheckNumber, pending)).info
  const totals = attemptTotals(pending.requestJson)
  return { payCheckNumber, kind: pending.kind, at: pending.at, ...totals, delta: null, verdict: 'unknown' }
}

/**
 * Кассир посмотрел в Pospoint и ответил, оформлен ли чек.
 *
 * Его слово сверяем с X-отчётом. Отчёт говорит обратное — не примем: «оформлен»,
 * когда не прибавилось ни одного чека, и «чека нет», когда прибавился ровно
 * один на ту же сумму (ошибка здесь — второй чек в ОФД). Отчёт ничего не
 * доказывает — нужен повторный ответ (`sure`): кассир ещё раз сверил чеки в
 * Pospoint. Совсем не принять нельзя: «Чек по сумме» стоял бы до
 * администратора, а кассир жал бы ту кнопку, которая нажимается. Такое решение
 * видно в журнале на сервере. Исключение — касса сама сказала, что чек мог быть
 * подписан (`fmMaySigned`): «чека нет» тогда решает только администратор.
 */
export async function decidePendingByHand(
  payCheckNumber: string,
  decision: 'done' | 'absent',
  opts: { sure?: boolean } = {},
): Promise<SettleResult> {
  const pending = await getPendingAttempt(payCheckNumber)
  if (!pending) return { status: 'none' }
  if (pending.answer) return settlePendingAttempt(payCheckNumber)
  if (pending.pre) {
    // Пока кассир думал, Pospoint мог ответить сам — его слово точнее.
    const now = await settlePendingAttempt(payCheckNumber)
    if (now.status !== 'manual') return now
  }
  const what = pending.kind === 'sale' ? 'чек' : 'возврат'
  const source = pending.kind === 'sale' ? 'fiscalize' : 'refund'
  const { info, after } = await review(payCheckNumber, pending)
  const facts = { verdict: info.verdict, delta: info.delta, at: new Date(pending.at).toISOString() }

  if (decision === 'absent' && info.verdict === 'found') {
    throw new PospointUserError(
      `В Pospoint за это время появился ровно один ${what}, и на ту же сумму — это он. Если вы уверены, что другой, попытку снимет администратор: Настройки → Pospoint.`,
    )
  }
  if (decision === 'done' && info.verdict === 'still') {
    throw new PospointUserError(
      `С момента отправки Pospoint не пробил ни одного ${what}а. Нажмите «Оплатить» в Pospoint, дождитесь печати и ответьте снова.`,
    )
  }
  if (decision === 'absent' && pending.fmMaySigned) {
    throw new PospointUserError(
      `Касса сообщила, что ${what} мог быть пробит. Сверьте его в Pospoint и на soliq.uz; если его точно нет, попытку снимет администратор: Настройки → Pospoint.`,
    )
  }
  const proven = info.verdict === (decision === 'done' ? 'found' : 'still')
  if (!proven && !opts.sure) {
    throw new PospointUserError(`По отчёту смены это не подтвердилось. Сверьте список чеков в Pospoint и ответьте ещё раз.`)
  }

  if (decision === 'absent') {
    await clearPendingAttempt(payCheckNumber)
    await log[proven ? 'warn' : 'error'](
      source,
      `Pospoint: кассир ответил, что ${what} ${payCheckNumber} не оформлен, — попытка снята${proven ? '' : '; отчёт смены этого не подтвердил, сверьте в Pospoint'}`,
      facts,
    )
    return { status: 'cleared' }
  }
  // Номера чека в Pospoint мы не знаем (0) — возврат по нему оформляют в Pospoint.
  const answer: PospointReceiptAnswer = { id: 0, time: pending.at, fiscalSign: pospointSignOf(payCheckNumber) }
  const result = withShiftResult(pending, answer, info.delta, after)
  await updatePendingAttempt(payCheckNumber, result.attempt)
  await log[proven ? 'warn' : 'error'](
    source,
    `Pospoint: кассир подтвердил, что ${what} ${payCheckNumber} оформлен, — сохраняю${proven ? '' : '; отчёт смены этого не подтвердил, сверьте в Pospoint'}`,
    facts,
  )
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
    case 'waiting':
      return 'Чек ещё не оформлен: он ждёт в Pospoint, в разделе «Предчеки». Оформите его там или отклоните.'
    case 'manual':
      return 'Pospoint не говорит, оформлен ли этот чек. Посмотрите в Pospoint и ответьте в окне «Оформлен ли чек?».'
    case 'unknown':
      return 'Pospoint не ответил — проверить не удалось. Повторите позже.'
    case 'failed':
      return `Касса пробила чек (признак ${displayFiscalSign(r.fiscalSign)}), но сохранить его не удалось: ${r.error}`
  }
}
