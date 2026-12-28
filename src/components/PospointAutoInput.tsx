import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle, Clock, RefreshCcw } from 'lucide-react'
import { Button, Modal, toast } from '@/components/ui'
import { getSetting, SettingKey } from '@/lib/db'
import { formatErrorForUser } from '@/lib/error-message'
import { isPospointForegroundBusy, listPendingAttempts, type PendingAttempt } from '@/lib/epos/pospoint'
import {
  getPospointResolveTarget,
  getPospointWait,
  openPospointResolve,
  stopPospointWait,
  subscribePospointUi,
  type PospointWait,
} from '@/lib/epos/pospoint-autoinput'
import {
  decidePendingByHand,
  describeSettleResult,
  reviewPendingAttempt,
  settlePendingAttempt,
  type PendingReview,
  type SettleResult,
} from '@/lib/epos/pospoint-settle'
import { POSPOINT_PRE_POLL_MS } from '@/lib/epos/pospoint-client'
import { tiyinToSumDisplay } from '@/lib/format'

/**
 * Схема Pospoint «Автоввод»: чек оформляет кассир в окне Pospoint.
 *
 *   - Пока чек там — окно поверх программы: что сделать и на какую сумму.
 *     Второй чек в это время не пробить.
 *   - Не дождались — окно сначала само спрашивает Pospoint: оформлен — сохраняем,
 *     отклонён — снимаем, ещё открыт — ждём и переспрашиваем.
 *   - Pospoint сказать не может — «Оформлен ли чек?»: кассир смотрит в Pospoint
 *     и отвечает, касса сверяет его ответ с отчётом смены. Отчёт не
 *     подтверждает — переспрашиваем.
 *   - Не ответил — полоса сверху всех страниц, пока не разберёт.
 */
export function PospointAutoInput() {
  const [wait, setWait] = useState<PospointWait | null>(() => getPospointWait())
  const [target, setTarget] = useState<string | null>(() => getPospointResolveTarget())
  useEffect(() => {
    const sync = () => {
      setWait(getPospointWait())
      setTarget(getPospointResolveTarget())
    }
    sync()
    return subscribePospointUi(sync)
  }, [])

  if (wait) return <WaitOverlay key={wait.payCheckNumber} wait={wait} />
  if (target) return <ResolveDialog key={target} payCheckNumber={target} />
  return null
}

function payLabel(cash: number, card: number): string {
  if (cash > 0 && card > 0) return `наличными ${tiyinToSumDisplay(cash)}, картой ${tiyinToSumDisplay(card)}`
  return card > 0 ? 'картой' : 'наличными'
}

// ── Ждём кассира ──────────────────────────────────────────────────────────

function WaitOverlay({ wait }: { wait: PospointWait }) {
  const [now, setNow] = useState(() => Date.now())
  const [asking, setAsking] = useState(false)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const sale = wait.kind === 'sale'
  const sec = Math.max(0, Math.floor((now - wait.since) / 1000))
  const clock = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`

  return (
    <Modal
      open
      onClose={() => {}}
      hideClose
      closeOnBackdropClick={false}
      title={
        wait.postponed
          ? `${sale ? 'Чек' : 'Возврат'} ждёт в Pospoint, в «Предчеках»`
          : `Оформите ${sale ? 'чек' : 'возврат'} в Pospoint`
      }
      footer={
        asking ? (
          <>
            <Button variant="ghost" onClick={() => stopPospointWait()}>
              Не ждать
            </Button>
            <Button variant="primary" onClick={() => setAsking(false)}>
              Ждать дальше
            </Button>
          </>
        ) : (
          <Button variant="ghost" onClick={() => setAsking(true)}>
            Не получается
          </Button>
        )
      }
    >
      {asking ? (
        <div className="space-y-2 text-body text-ink">
          <p>{sale ? 'Чек' : 'Возврат'} в Pospoint от этого не отменится.</p>
          <p>
            Если он не нужен — отклоните его в Pospoint, в разделе «Предчеки»: это окно закроется само. Если оформите
            позже — нажмите «Не ждать».
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <div>
            <div className="text-display tabular-nums text-ink">{tiyinToSumDisplay(wait.cash + wait.card)} сум</div>
            <div className="text-body text-ink-muted">
              {payLabel(wait.cash, wait.card)} · строк в чеке: {wait.lines}
            </div>
          </div>
          <ol className="list-decimal space-y-1 pl-5 text-body text-ink">
            <li>
              {wait.postponed
                ? `Откройте в Pospoint раздел «Предчеки» и выберите ${sale ? 'этот чек' : 'этот возврат'}.`
                : `Откройте окно Pospoint — ${sale ? 'чек' : 'возврат'} уже там.`}
            </li>
            <li>
              Проверьте сумму и оплату{sale ? '' : ', а ещё — что выбран чек этой покупки'}. Товары, цены и количество не
              меняйте.
            </li>
            <li>Нажмите «Оплатить». {sale ? 'Чек' : 'Возврат'} напечатает Pospoint.</li>
          </ol>
          <div className="flex items-center gap-2 text-caption text-ink-muted">
            <Clock size={14} className="shrink-0" />
            <span>
              Жду {clock}. Когда {sale ? 'чек' : 'возврат'} оформится, это окно закроется само.
            </span>
          </div>
        </div>
      )}
    </Modal>
  )
}

// ── Оформлен ли чек? ──────────────────────────────────────────────────────

function ResolveDialog({ payCheckNumber }: { payCheckNumber: string }) {
  const nav = useNavigate()
  const [info, setInfo] = useState<PendingReview | null>(null)
  const [busy, setBusy] = useState<'load' | 'done' | 'absent' | null>('load')
  /** Что сказал Pospoint; отвечать кассиру — только когда `manual`. */
  const [status, setStatus] = useState<SettleResult['status'] | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Отчёт смены ответ не подтверждает — кассир должен повторить его явно. */
  const [confirming, setConfirming] = useState<'done' | 'absent' | null>(null)
  /**
   * «Да» встаёт на место прежней кнопки — двойной щелчок ответил бы и на
   * переспрос. Поэтому нажимается она только через секунду.
   */
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    setArmed(false)
    if (!confirming) return
    const t = setTimeout(() => setArmed(true), 1000)
    return () => clearTimeout(t)
  }, [confirming])

  /** Попытка разобрана — сказать кассиру и закрыть окно. */
  const finish = useCallback(
    (r: SettleResult): boolean => {
      if (r.status !== 'saved' && r.status !== 'cleared' && r.status !== 'none') return false
      toast.success(
        r.status === 'cleared' ? 'Прошлая попытка снята — можно пробивать заново.' : describeSettleResult(r),
        { duration: 8000 },
      )
      if (r.status === 'saved' && r.warning) toast.error(r.warning, { duration: 20000 })
      openPospointResolve(null)
      if (r.status === 'saved') nav('/history')
      return true
    },
    [nav],
  )

  const load = useCallback(async () => {
    setBusy('load')
    setError(null)
    setConfirming(null)
    try {
      const r = await settlePendingAttempt(payCheckNumber)
      if (finish(r)) return
      setStatus(r.status)
      if (r.status !== 'manual' && r.status !== 'waiting') setError(describeSettleResult(r))
      const review = await reviewPendingAttempt(payCheckNumber, { evidence: r.status === 'manual' })
      if (review) setInfo(review)
      else openPospointResolve(null) // уже разобрали
    } catch (e) {
      setError(formatErrorForUser(e))
    } finally {
      setBusy(null)
    }
  }, [payCheckNumber, finish])

  useEffect(() => {
    void load()
  }, [load])

  // Предчек открыт: кассир оформляет его сейчас — спрашиваем Pospoint сами.
  useEffect(() => {
    if ((status !== 'waiting' && status !== 'unknown') || busy) return
    const t = setTimeout(() => void load(), POSPOINT_PRE_POLL_MS)
    return () => clearTimeout(t)
  }, [status, busy, load])

  async function decide(decision: 'done' | 'absent', sure = false) {
    if (!sure && info?.verdict !== (decision === 'done' ? 'found' : 'still')) {
      setError(null)
      setConfirming(decision)
      return
    }
    setBusy(decision)
    setError(null)
    try {
      const r = await decidePendingByHand(payCheckNumber, decision, { sure })
      if (!finish(r)) {
        setStatus(r.status)
        setConfirming(null)
        if (r.status !== 'waiting') setError(describeSettleResult(r))
      }
    } catch (e) {
      // Пока кассир думал, отчёт мог измениться — показываем свежий.
      const fresh = await reviewPendingAttempt(payCheckNumber).catch(() => null)
      if (fresh) setInfo(fresh)
      setConfirming(null)
      setError(formatErrorForUser(e))
    } finally {
      setBusy(null)
    }
  }

  const sale = info?.kind !== 'refund'
  const what = sale ? 'чек' : 'возврат'
  const waiting = status === 'waiting'

  return (
    <Modal
      open
      onClose={() => {
        if (busy !== 'done' && busy !== 'absent') openPospointResolve(null)
      }}
      closeOnBackdropClick={false}
      size="lg"
      title={waiting ? `${sale ? 'Чек' : 'Возврат'} ждёт в Pospoint` : `Оформлен ли ${what}?`}
      description={status === 'manual' ? 'Посмотрите в Pospoint список чеков за сегодня и ответьте.' : undefined}
      footer={
        confirming ? (
          <>
            <Button variant="ghost" disabled={!!busy} onClick={() => setConfirming(null)}>
              Назад
            </Button>
            <Button
              key="sure"
              variant="primary"
              loading={!!busy}
              disabled={!armed || !!busy}
              onClick={() => void decide(confirming, true)}
            >
              {confirming === 'done' ? `Да, ${what} там есть` : `Да, ${sale ? 'чека' : 'возврата'} там нет`}
            </Button>
          </>
        ) : (
        <>
          <Button
            variant="ghost"
            icon={<RefreshCcw size={14} />}
            loading={busy === 'load'}
            disabled={!!busy}
            onClick={() => void load()}
          >
            Проверить снова
          </Button>
          {status === 'manual' && (
            <>
              <Button
                variant="secondary"
                loading={busy === 'absent'}
                disabled={!!busy || !info || info.verdict === 'found'}
                onClick={() => void decide('absent')}
              >
                {sale ? 'Чека' : 'Возврата'} нет, предчек удалён
              </Button>
              <Button
                variant="primary"
                loading={busy === 'done'}
                disabled={!!busy || !info || info.verdict === 'still'}
                onClick={() => void decide('done')}
              >
                {sale ? 'Чек оформлен' : 'Возврат оформлен'}
              </Button>
            </>
          )}
        </>
        )
      }
    >
      <div className="space-y-3 text-body text-ink">
        {info && (
          <>
            <div>
              <span className="text-heading tabular-nums">{tiyinToSumDisplay(info.cash + info.card)} сум</span>{' '}
              <span className="text-ink-muted">
                {payLabel(info.cash, info.card)}, отправлен {new Date(info.at).toLocaleString('ru-RU')}
              </span>
            </div>
            {confirming ? (
              <ConfirmText info={info} decision={confirming} />
            ) : waiting ? (
              <p>
                {sale ? 'Чек' : 'Возврат'} ещё не оформлен. Откройте в Pospoint раздел «Предчеки» и нажмите в нём
                «Оплатить», а если он не нужен — отклоните. Это окно закроется само.
              </p>
            ) : (
              status === 'manual' && <Evidence info={info} />
            )}
          </>
        )}
        {error && <div className="text-danger">{error}</div>}
        <div className="text-caption text-ink-muted">
          {status === 'manual' ? 'Пока не ответите' : 'До этого'}, заново этот {what} не пробивайте: в налоговую уйдут два.
        </div>
      </div>
    </Modal>
  )
}

/** Что видно по отчёту смены — чтобы кассир не гадал. */
function Evidence({ info }: { info: PendingReview }) {
  const sale = info.kind === 'sale'
  if (info.verdict === 'still') {
    return (
      <p>
        По отчёту смены Pospoint с тех пор не пробил ни одного {sale ? 'чека' : 'возврата'}. Если предчек ещё открыт —
        нажмите в нём «Оплатить», потом здесь «Проверить снова». Если он не нужен — удалите его в Pospoint.
      </p>
    )
  }
  if (info.delta && info.verdict !== 'unknown') {
    const got = info.delta.cash + info.delta.card
    const same = info.verdict === 'found'
    return (
      <p>
        По отчёту смены с тех пор {sale ? 'пробито чеков' : 'оформлено возвратов'}: {info.delta.count}, на{' '}
        {tiyinToSumDisplay(got)} сум.{' '}
        {same ? 'Сумма совпадает — скорее всего, это он.' : 'Найдите в Pospoint тот, что на нашу сумму.'}
      </p>
    )
  }
  return (
    <p>
      Проверить по отчёту смены не получилось: Pospoint не ответил или смену уже закрыли. Найдите{' '}
      {sale ? 'чек' : 'возврат'} в Pospoint по сумме и времени.
    </p>
  )
}

/** Отчёт смены ответ не подтверждает: что именно кассир должен увидеть сам. */
function ConfirmText({ info, decision }: { info: PendingReview; decision: 'done' | 'absent' }) {
  const sum = `${tiyinToSumDisplay(info.cash + info.card)} сум`
  const time = new Date(info.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  const what = info.kind === 'sale' ? 'чек' : 'возврат'
  return (
    <div className="flex items-start gap-3 rounded-md border border-warning/30 bg-warning-soft p-3">
      <AlertTriangle size={18} className="mt-0.5 shrink-0 text-warning" />
      <p>
        {decision === 'done'
          ? `Отчёт смены это не подтвердил. Вы видите в Pospoint оформленный ${what} на ${sum}, после ${time}?`
          : `Отчёт смены это не подтвердил. Вы просмотрели в Pospoint все чеки после ${time}, ${what}а на ${sum} там нет, и предчек удалён? Если ошибётесь, в налоговую уйдут два.`}
      </p>
    </div>
  )
}

// ── Полоса: есть неразобранный чек ────────────────────────────────────────

/** Полоса сверху всех страниц, пока кассир не ответил, оформлен ли чек. */
export function PospointPendingBanner() {
  const [items, setItems] = useState<Array<[string, PendingAttempt]>>([])

  useEffect(() => {
    let alive = true
    const load = async () => {
      // Чек ещё идёт (или сохраняется) — это не «забытый».
      if (isPospointForegroundBusy()) {
        if (alive) setItems([])
        return
      }
      try {
        const newScheme = (await getSetting(SettingKey.PospointScheme)) === 'auto'
        const all = await listPendingAttempts()
        if (alive) setItems(all.filter(([, p]) => !p.answer && (p.autoInput || newScheme)))
      } catch {
        // База занята — покажем в следующий раз.
      }
    }
    void load()
    const off = subscribePospointUi(() => void load())
    // Чек закончился без изменений в журнале — перечитать всё равно надо.
    const t = setInterval(() => void load(), 5000)
    return () => {
      alive = false
      off()
      clearInterval(t)
    }
  }, [])

  const first = items[0]
  if (!first) return null
  const [key, p] = first
  return (
    <div className="border-b border-warning/30 bg-warning-soft text-warning">
      <div className="mx-auto flex max-w-6xl items-center gap-3 px-6 py-2.5 text-body">
        <AlertTriangle size={18} className="shrink-0" />
        <div className="flex-1">
          <strong>
            {p.kind === 'sale' ? 'Чек' : 'Возврат'} от{' '}
            {new Date(p.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}{' '}
            отправлен в Pospoint
          </strong>
          <span className="ml-1">
            — оформлен ли он, неизвестно.{items.length > 1 ? ` Всего таких: ${items.length}.` : ''}
          </span>
        </div>
        <Button variant="secondary" size="sm" onClick={() => openPospointResolve(key)}>
          Разобрать
        </Button>
      </div>
    </div>
  )
}
