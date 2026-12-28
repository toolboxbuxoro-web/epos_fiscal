/**
 * Самопочинка Pospoint: когда он не принимает чеки, касса сама делает то же,
 * что кассир, — выключает и включает «Режим интеграции».
 *
 * Когда можно трогать. Только если порт Pospoint (6461) никто не слушает, и
 * это достоверно видно по netstat (снимок удался: на Windows всегда есть
 * слушающие порты — пустой список значит «команда не сработала», и тогда
 * ничего не нажимаем). Раз сервера нет, ни один чек в Pospoint уйти не может.
 * Перед «выкл» и нажатием кнопки скрипт ещё раз смотрит порт сам — прямо
 * перед действием. Первые 3 минуты после включения компьютера не трогаем:
 * Pospoint ещё поднимается.
 *
 * Что нажимаем. Элемент в окне Pospoint с «интеграц» / «integra» в имени
 * или подсказке, который переключается или нажимается, — ровно один и
 * доступен. Дальше все действия — только по нему (имя, id, тип из поиска):
 * если экран сменился, ничего другого не нажмётся.
 *
 * Главное правило: из-за нас режим не остаётся выключенным. «Вкл» считается
 * сделанным, только если переключатель реально «вкл» (toggled-on /
 * already-on / состояние после); иначе повторяем, а в конце сверяем поиском.
 *
 * Все внешние действия — в `deps`, чтобы тесты проверяли каждый сценарий.
 */

import {
  diagnosePospoint,
  withKind,
  type PospointDiagnosis,
  type SystemSnapshot,
  type UiElement,
  type UiMode,
  type UiResult,
  type UiTargetRef,
} from './pospoint-probe'

export interface HealDeps {
  snapshot: () => Promise<SystemSnapshot>
  ui: (mode: UiMode, pids: number[], target?: UiTargetRef | null) => Promise<UiResult>
  /** Отвечает ли Pospoint на /health. */
  health: () => Promise<boolean>
  sleep: (ms: number) => Promise<void>
  /** Порт Pospoint (6461). */
  port: number
  /** Имя программы Pospoint, запомненное в дни, когда она работала. */
  knownProcess: string | null
  /** Вот-вот нажмём (для полосы «касса сама включает…»). */
  onActing?: () => void
  now?: () => number
}

export interface HealOutcome {
  diagnosis: PospointDiagnosis
  /** Нажимали ли что-то в окне Pospoint. */
  attempted: boolean
  /** Pospoint снова отвечает. */
  healed: boolean
  /** Осталось ли «вкл» неподтверждённым (повод сказать кассиру). */
  leftUnsure: boolean
  /** Что делали — для журнала. */
  steps: string[]
  /** Последний ответ UI Automation. */
  ui?: UiResult
}

/** Не трогаем Pospoint первые минуты после включения компьютера. */
export const BOOT_GRACE_SEC = 180
/** Паузы ожидания после включения: сервер Pospoint поднимается не мгновенно. */
const WAIT_UP_MS = [3_000, 3_000, 4_000]
/** У кнопки без состояния ждём дольше: второе нажатие могло бы выключить. */
const WAIT_UP_INVOKE_MS = [3_000, 3_000, 4_000, 5_000, 5_000]
const OFF_ON_PAUSE_MS = 2_000
const ON_RETRIES = 5
const ON_RETRY_PAUSE_MS = 2_000

export function isActionable(c: UiElement): boolean {
  return c.pattern !== 'none'
}

export async function diagnoseAndHeal(deps: HealDeps, opts: { allowUi: boolean }): Promise<HealOutcome> {
  const steps: string[] = []
  const now = deps.now ?? Date.now
  const snap = await deps.snapshot()
  let diagnosis = diagnosePospoint(snap, { port: deps.port, knownProcess: deps.knownProcess, now: now() })
  let ui: UiResult | undefined
  let attempted = false
  let leftUnsure = false
  const done = (healed: boolean): HealOutcome => ({
    diagnosis,
    attempted,
    healed,
    leftUnsure,
    steps,
    ...(ui ? { ui } : {}),
  })

  if (!snap.supported) {
    steps.push(`snapshot: unsupported${snap.error ? ` (${snap.error})` : ''}`)
    return done(false)
  }
  if (snap.listeners.length === 0) {
    // На Windows всегда есть слушающие порты: пусто — netstat не сработал.
    steps.push(`netstat: пусто${snap.error ? ` (${snap.error})` : ''} — не нажимаем`)
    return done(false)
  }
  // Порт слушается — сервер Pospoint есть (или порт занят). Нажимать нельзя.
  if (diagnosis.portListeners.length > 0) {
    steps.push(`port ${deps.port}: listening (${diagnosis.kind}) — не трогаем`)
    return done(false)
  }
  if (diagnosis.kind === 'updating') {
    steps.push('идёт установка Pospoint — ничего не нажимаем')
    return done(false)
  }
  if (!opts.allowUi) return done(false)
  if (snap.uptimeSec != null && snap.uptimeSec < BOOT_GRACE_SEC) {
    steps.push(`компьютер включён ${snap.uptimeSec} с назад — ждём, Pospoint поднимается`)
    return done(false)
  }

  const found = await deps.ui('find', diagnosis.pospoint.map((p) => p.pid))
  ui = found
  steps.push(
    `find: windows=${found.windows.length} candidates=${found.candidates.length}${found.error ? ` error=${found.error}` : ''}`,
  )
  if (!found.ok) return done(false)
  if (found.windows.length === 0) return done(false)

  // Окно Pospoint есть — значит, программа открыта, а приём чеков выключен.
  if (diagnosis.kind === 'unknown' || diagnosis.kind === 'not-running') diagnosis = withKind(diagnosis, 'not-listening')

  // Нажимать можно только то, что переключается или нажимается: подпись
  // «Режим интеграции» рядом с переключателем без имени — не кандидат.
  const actionable = found.candidates.filter(isActionable)
  if (actionable.length !== 1) return done(false)
  const cand = actionable[0]!
  if (!cand.enabled) {
    steps.push('candidate: недоступен — не нажимаем')
    return done(false)
  }
  const pids = found.windows.map((w) => w.pid)
  const target: UiTargetRef = { name: cand.name, aid: cand.aid, type: cand.type }

  /** Порт так и не слушается (и это достоверно)? Поднялся — кассир включил сам. */
  const stillDown = async (): Promise<boolean> => {
    const s = await deps.snapshot()
    if (!s.supported || s.listeners.length === 0) {
      steps.push(`snapshot: не удался${s.error ? ` (${s.error})` : ''} — останавливаемся`)
      return false
    }
    const down = s.listeners.every((l) => l.port !== deps.port)
    if (!down) steps.push('port: поднялся сам — останавливаемся')
    return down
  }
  const act = async (mode: UiMode): Promise<UiResult> => {
    if (!attempted) deps.onActing?.()
    const r = await deps.ui(mode, pids, target)
    ui = r
    const pressed = ['toggled-on', 'toggled-off', 'invoked', 'toggled'].includes(r.action)
    if (pressed) attempted = true
    steps.push(`${mode}: ${r.action}${r.after?.state ? ` → ${r.after.state}` : ''}${r.error ? ` error=${r.error}` : ''}`)
    return r
  }
  const waitUp = async (pauses = WAIT_UP_MS): Promise<boolean> => {
    for (const ms of pauses) {
      await deps.sleep(ms)
      if (await deps.health()) return true
    }
    return false
  }
  /** «Вкл» сделано, только если переключатель правда «вкл». */
  const isOn = (r: UiResult) =>
    r.ok && (r.action === 'toggled-on' || r.action === 'already-on' || r.after?.state === 'on')

  /** Довести до «вкл»: повторы, потом сверка поиском. Возвращает, удалось ли. */
  const ensureOn = async (): Promise<boolean> => {
    for (let i = 0; i < ON_RETRIES; i++) {
      if (i > 0) await deps.sleep(ON_RETRY_PAUSE_MS)
      const r = await act('on')
      if (isOn(r)) {
        // Сверка: переключатель по-прежнему «вкл»?
        const check = await deps.ui('find', pids)
        const same = check.ok ? check.candidates.filter(isActionable) : []
        const st = same.length === 1 ? same[0]!.state : null
        steps.push(`check: ${st ?? 'не видно'}`)
        if (st === 'on' || st == null) return true
      }
    }
    return false
  }

  if (cand.pattern === 'toggle') {
    if (!(await stillDown())) return done(await waitUp())
    if (cand.state === 'on') {
      const off = await act('off')
      if (off.action === 'port-listening') {
        // Пока шли к окну, Pospoint ожил — режим не трогаем.
        steps.push('off: порт уже слушается — не выключаем')
        return done(await waitUp())
      }
      // «Выкл» не прошло (ошибка, элемент пропал) — всё равно доводим до «вкл».
      await deps.sleep(OFF_ON_PAUSE_MS)
    }
    const on = await ensureOn()
    if (!on) {
      leftUnsure = true
      steps.push('on: не подтвердилось — режим мог остаться выключенным')
      return done(false)
    }
    return done(await waitUp())
  }

  // Кнопка без состояния: нажать; не помогло — нажать ещё раз (могли выключить).
  if (!(await stillDown())) return done(await waitUp())
  const first = await act('invoke')
  if (first.action === 'port-listening') return done(await waitUp())
  if (first.action !== 'invoked' && first.action !== 'toggled') {
    // Ничего не нажалось — ничего и не изменили.
    return done(false)
  }
  if (await waitUp(WAIT_UP_INVOKE_MS)) return done(true)
  if (!(await stillDown())) return done(await waitUp())
  // Первое нажатие, похоже, выключило: второе обязано пройти — иначе режим
  // останется выключенным. Повторяем, пока не нажмётся.
  for (let i = 0; i < ON_RETRIES; i++) {
    if (i > 0) await deps.sleep(ON_RETRY_PAUSE_MS)
    const second = await act('invoke')
    if (second.action === 'port-listening') return done(await waitUp())
    if (second.action === 'invoked' || second.action === 'toggled') return done(await waitUp(WAIT_UP_INVOKE_MS))
  }
  leftUnsure = true
  steps.push('invoke: второе нажатие не прошло — режим мог остаться выключенным')
  return done(false)
}
