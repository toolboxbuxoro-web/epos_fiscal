/**
 * Фоновое наблюдение за Pospoint (только для бэкенда 'pospoint').
 *
 * Раз в минуту — жива ли программа (GET /health, ФМ не трогает). Pospoint
 * принимает чеки, только пока программа открыта, выполнен вход и включён
 * «Режим интеграции», а после повторного входа по логину этот режим
 * выключается сам. Без проверки кассир узнал бы об этом только на чеке.
 *
 * Не отвечает три проверки подряд — сбой. Пока он идёт, проверяем каждые
 * 10 секунд, смотрим, что происходит на компьютере (pospoint-probe.ts), и,
 * если Pospoint открыт, а порт никто не слушает, сами выключаем и включаем
 * «Режим интеграции» (pospoint-heal.ts) — как кассир. Причина и исход
 * уходят в журнал на сервер (источник 'pospoint.status').
 *
 * Раз в 10 минут:
 *   - ключ и касса: ключ принят, касса активна, фискальный режим включён;
 *   - подключён ли фискальный модуль, какая версия апплета (от неё зависит
 *     смысл части кодов ошибок);
 *   - не копятся ли чеки, не ушедшие в ОФД. Pospoint отправляет их сам (и
 *     раз в час); мы досылаем, только если очередь стоит больше часа: наш
 *     вызов держит кассу до двух минут, и чек кассира ждал бы за ним. Если
 *     чеки висят больше суток — 🚨 на сервер: ФМ хранит неотправленное
 *     ограниченное время, потом блокирует продажи. Время, с которого висят,
 *     переживает перезапуск программы;
 *   - попытки с неизвестным исходом (журнал), которые кассир не повторил:
 *     пробита — сохраняем её сами (без печати), не вышло — 🚨; точно не
 *     пробита — снимаем;
 *   - кэш единиц измерения для склада, чтобы на чеке не ждать справочник;
 *   - по какой схеме Pospoint принимает чеки (старая или «Автоввод»): её
 *     меняет обновление Pospoint, и об этом надо узнать раньше кассира.
 *
 * Все вызовы — фоновые: касса выполняет запросы по одному, и чек кассира
 * идёт вперёд очереди (см. PospointClient, опция background).
 */

import { getSetting, listEsfItems, setSetting, SettingKey } from '@/lib/db'
import { log } from '@/lib/log'
import {
  detectPospointScheme,
  ensureUnits,
  flushOfd,
  getPospointClient,
  isPospointFmHandedOver,
  isPospointForegroundBusy,
  LABEL_REFRESH_SEC,
  listPendingAttempts,
  setPospointApplet,
  updatePendingAttempt,
} from './pospoint'
import { isPospointMethodGone, POSPOINT_TEST_KEY, PospointError, type PospointClient } from './pospoint-client'
import { diagnoseAndHeal, isActionable, type HealOutcome } from './pospoint-heal'
import {
  pospointUi,
  redactForLog,
  setLastPospointDiagnosis,
  setPospointNewScheme,
  takeSystemSnapshot,
  uiResultForLog,
  type PospointDiagnosis,
} from './pospoint-probe'
import { settlePendingAttempt } from './pospoint-settle'

const HEALTH_INTERVAL_MS = 60 * 1000
/** Пока Pospoint лежит — чаще: полоса у кассира гаснет через секунды после починки. */
const HEALTH_INTERVAL_DOWN_MS = 10 * 1000
/**
 * Самопочинка: окно Pospoint смотрим не чаще раза в 3 минуты (с нажатием или
 * без — сканирование не бесплатное и занимает очередь запросов); нажимаем не
 * больше 3 раз за сбой и не больше 3 раз в час по всем сбоям (если Pospoint
 * «мигает», не дёргаем его бесконечно).
 */
const HEAL_RETRY_MS = 3 * 60 * 1000
const HEAL_MAX_PRESSES = 3
const HEAL_MAX_PRESSES_PER_HOUR = 3
/** Подробных записей о сбоях — не больше 6 в час; дальше — раз в час сводкой. */
const INCIDENT_REPORTS_PER_HOUR = 6
/** Пока сбой идёт, а чинить нечего, — смотреть систему не чаще раза в 15 минут. */
const DIAG_REFRESH_MS = 15 * 60 * 1000
/** Раз в сутки, пока всё работает, — как называется Pospoint и видно ли переключатель. */
const IDENTITY_EVERY_MS = 24 * 60 * 60 * 1000
const FM_INTERVAL_MS = 10 * 60 * 1000
const UNSENT_ALARM_MS = 24 * 60 * 60 * 1000
/** Pospoint сам шлёт чеки раз в час — вмешиваемся, только если это не помогло. */
const UNSENT_FLUSH_AFTER_MS = 60 * 60 * 1000
const LOG_EVERY_MS = 60 * 60 * 1000
/** Сколько подряд «не отвечает», прежде чем писать error (одиночные сбои — шум). */
const DOWN_LOG_AFTER = 3
/** Сколько подряд неудачных досылок в ОФД, прежде чем писать error. */
const OFD_FAIL_LOG_AFTER = 3
/** Попытка моложе — её, возможно, ещё разбирает кассир. */
const PENDING_MIN_AGE_MS = 10 * 60 * 1000
/** Предчек, который кассир отложил: его статус спросить дёшево — смотрим каждую минуту. */
const PRE_MIN_AGE_MS = 60 * 1000
/** Не пробита, но ФМ мог подписать — напоминаем раз в сутки. */
const PENDING_REPORT_EVERY_MS = 24 * 60 * 60 * 1000

export type PospointHealthState =
  | 'off'
  | 'unknown'
  | 'no-key'
  | 'test-key'
  | 'bad-key'
  | 'inactive'
  | 'fiscal-off'
  | 'demo-limit'
  | 'pos-auth'
  | 'down'
  | 'fm-disconnected'
  | 'up'

/** Состояния, которые узнаются только длинной проверкой — короткая их не затирает. */
const STICKY: PospointHealthState[] = ['bad-key', 'inactive', 'fiscal-off', 'demo-limit', 'pos-auth', 'fm-disconnected']

export interface PospointHealth {
  state: PospointHealthState
  checkedAt: number
  /** Чеков не ушло в ОФД (по последней проверке ФМ). */
  unsent: number
  /** С какого момента чеки не уходят; null — всё отправлено. */
  unsentSince: number | null
  terminalId?: string
  appletVersion?: string
  /** Попыток с неизвестным исходом в журнале. */
  pending: number
  /** Сбой подтверждён (три проверки подряд) — полоса у кассира. */
  downConfirmed?: boolean
  /** С какого момента (epoch ms) Pospoint не отвечает. */
  downSince?: number | null
  /** Что видно на компьютере: причина и что сделать. */
  diagnosis?: PospointDiagnosis | null
  /** Касса сейчас сама переключает «Режим интеграции». */
  healing?: boolean
  /** Когда Pospoint снова ответил после сбоя (epoch ms). */
  recoveredAt?: number | null
  /** Починила ли касса сама. */
  autoHealed?: boolean
}

const INITIAL: PospointHealth = { state: 'unknown', checkedAt: 0, unsent: 0, unsentSince: null, pending: 0 }

let health: PospointHealth = { ...INITIAL }
/**
 * Что показала последняя длинная проверка (ключ, касса, ФМ). Короткая
 * проверка «жива ли программа» после сбоя возвращает именно это состояние,
 * а не «всё хорошо»: проблема с ключом или ФМ от перезапуска не проходит.
 */
let lastFmState: PospointHealthState | null = null
let downStreak = 0
let ofdFailStreak = 0

/** Текущий сбой: с какого момента, что видно, сколько раз чинили. */
interface Incident {
  since: number
  confirmedAt: number | null
  /** Сколько раз за этот сбой касса что-то нажала в окне Pospoint. */
  presses: number
  /** Когда последний раз смотрели окно Pospoint (с нажатием или без). */
  lastUiCheckAt: number
  lastDiagAt: number
  /** Ушла ли первая запись в журнал. */
  reported: boolean
  /** Подробные записи по этому сбою идут (уложились в лимит в час). */
  logged: boolean
  /** Починила касса (а не кассир). */
  autoHealed: boolean
  /** Последний разбор сказал «снова отвечает» — перепроверить сразу. */
  healedNow: boolean
  diagnosis: PospointDiagnosis | null
}
let incident: Incident | null = null
let healInFlight: Promise<void> | null = null
let identityCheckedAt = 0
/** Когда касса нажимала в окне Pospoint (по всем сбоям) — для лимита в час. */
const pressTimes: number[] = []
/** Подробные записи о сбоях (по всем сбоям) — для лимита в час. */
const reportTimes: number[] = []
/** «Проверить» у кассира: свежий разбор сразу, не дожидаясь пауз. */
let forceRecheck = false
let lastOfdFlushAt = 0
const lastLogAt = new Map<string, number>()

export function getPospointHealth(): PospointHealth {
  return health
}

function setState(state: PospointHealthState, patch: Partial<PospointHealth> = {}): void {
  health = { ...health, ...patch, state, checkedAt: Date.now() }
}

/** error на сервер — не чаще раза в час на тему. */
async function errorHourly(
  topic: string,
  message: string,
  details?: Record<string, unknown>,
  source: 'fiscalize' | 'pospoint.status' = 'fiscalize',
): Promise<void> {
  const now = Date.now()
  if (now - (lastLogAt.get(topic) ?? 0) < LOG_EVERY_MS) return
  lastLogAt.set(topic, now)
  await log.error(source, message, details)
}

/** Касса работает через Pospoint и ключ годится? Иначе — состояние для панели. */
async function readyClient(): Promise<PospointClient | null> {
  if ((await getSetting(SettingKey.FiscalBackend)) !== 'pospoint') {
    lastFmState = null
    setState('off')
    return null
  }
  const key = ((await getSetting(SettingKey.PospointKey)) ?? '').trim()
  if (!key) {
    lastFmState = null
    setState('no-key')
    return null
  }
  if (key === POSPOINT_TEST_KEY) {
    lastFmState = null
    setState('test-key')
    await errorHourly('test-key', 'Pospoint: указан тестовый ключ из документации — чеки не фискализируются')
    return null
  }
  try {
    return await getPospointClient({ background: true })
  } catch {
    setState('no-key')
    return null
  }
}

/** Ответ кассы про ключ, регистрацию или ФМ → состояние. null — ошибка не об этом. */
function keyState(e: unknown): { state: PospointHealthState; message: string } | null {
  if (!(e instanceof PospointError)) return null
  if (e.has(4240, 4100, -13)) {
    return { state: 'fm-disconnected', message: 'Pospoint: фискальный модуль не найден или не отвечает — проверьте USB-ридер ФМ' }
  }
  if (e.has(14800)) return { state: 'bad-key', message: 'Pospoint не принял ключ кассы — чеки не пробиваются' }
  if (e.has(-10)) return { state: 'inactive', message: 'Pospoint: касса не активна (регистрация или подписка) — чеки не пробиваются' }
  if (e.has(-12)) return { state: 'fiscal-off', message: 'Pospoint: выключен фискальный режим — чеки не пробиваются' }
  if (e.has(-555)) return { state: 'demo-limit', message: 'Pospoint: исчерпан лимит демо-режима — чеки не пробиваются' }
  if (e.has(37011)) return { state: 'pos-auth', message: 'Pospoint: касса не авторизована в фискальном модуле — чеки не пробиваются' }
  return null
}

let healthInFlight: Promise<void> | null = null

/** Жива ли программа. Не бросает. */
export function runPospointHealthOnce(): Promise<void> {
  if (healthInFlight) return healthInFlight
  healthInFlight = (async () => {
    const client = await readyClient()
    if (!client) return
    // Число незавершённых попыток — с каждой короткой проверкой (одно чтение
    // настройки), чтобы панель не отставала на 10 минут.
    const pending = (await listPendingAttempts().catch(() => [])).length
    const onHealthy = async () => {
      downStreak = 0
      const cleared = { pending, downConfirmed: false, downSince: null, diagnosis: null, healing: false }
      if (!STICKY.includes(health.state)) setState(lastFmState ?? 'up', cleared)
      else health = { ...health, ...cleared }
      await closeIncident()
    }
    if (await client.health()) {
      forceRecheck = false
      await onHealthy()
      if (pending > 0) await reviewPendingAttempts(true).catch(() => {})
      await learnIdentity(client)
      return
    }
    downStreak++
    if (!incident) {
      incident = {
        since: Date.now(),
        confirmedAt: null,
        presses: 0,
        lastUiCheckAt: 0,
        lastDiagAt: 0,
        reported: false,
        logged: false,
        autoHealed: false,
        healedNow: false,
        diagnosis: null,
      }
    }
    const confirmed = downStreak >= DOWN_LOG_AFTER
    setState('down', { pending, downConfirmed: confirmed, downSince: incident.since, diagnosis: incident.diagnosis })
    if (confirmed) {
      incident.confirmedAt ??= Date.now()
      // Подсказки кассиру зависят от схемы, а живой Pospoint мы ещё не видели.
      setPospointNewScheme((await getSetting(SettingKey.PospointScheme).catch(() => null)) === 'auto')
      await handleDown(client, incident)
      // Починили (или ожил сам, пока смотрели) — полосу гасим сразу, а не через 10 секунд.
      if (incident?.healedNow && (await client.health())) await onHealthy()
    }
  })()
    .catch(() => {})
    .finally(() => {
      healthInFlight = null
    })
  return healthInFlight
}

// ── Сбой: причина, самопочинка, восстановление ─────────────────────────────

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function pospointPort(client: PospointClient): number {
  try {
    return Number(new URL(client.baseUrl).port) || 6461
  } catch {
    return 6461
  }
}

async function autoHealEnabled(): Promise<boolean> {
  return (await getSetting(SettingKey.PospointAutoHeal).catch(() => null)) !== 'false'
}

async function knownPospointProcess(): Promise<string | null> {
  const v = ((await getSetting(SettingKey.PospointProcess).catch(() => null)) ?? '').trim()
  return v || null
}

/** Сколько отметок за последний час (старые — выбрасываем). */
function withinLastHour(times: number[], now: number): number {
  while (times.length > 0 && now - times[0]! > 60 * 60 * 1000) times.shift()
  return times.length
}

/** «Pospoint не отвечает: <причина> — чеки не пробиваются» (без повтора, когда причина не видна). */
function downMessage(d: PospointDiagnosis): string {
  return d.kind === 'unknown'
    ? 'Pospoint не отвечает — чеки не пробиваются'
    : `Pospoint не отвечает: ${d.title} — чеки не пробиваются`
}

/** Подробности сбоя для журнала: без пользователя Windows и текстов окна. */
function incidentDetails(inc: Incident, outcome: HealOutcome, event: string, d = outcome.diagnosis): Record<string, unknown> {
  return {
    event,
    since: Math.floor(inc.since / 1000),
    kind: d.kind,
    presses: inc.presses,
    uptimeMin: d.uptimeSec != null ? Math.round(d.uptimeSec / 60) : null,
    pospoint: d.pospoint.map((p) => ({ name: redactForLog(p.name), title: redactForLog(p.title), hung: p.hung })),
    portListeners: d.portListeners.map((l) => ({ addr: l.addr, port: l.port, name: redactForLog(l.name) })),
    pospointListeners: d.pospointListeners.slice(0, 10).map((l) => ({ addr: l.addr, port: l.port })),
    steps: outcome.steps.map((x) => redactForLog(x, 200)),
    ui: uiResultForLog(outcome.ui),
    ...(outcome.leftUnsure ? { leftUnsure: true } : {}),
    ...(d.error ? { probeError: redactForLog(d.error, 200) } : {}),
  }
}

/**
 * Сбой подтверждён: посмотреть, что на компьютере, и, если можно, починить.
 * Идёт в очереди запросов к кассе (client.exclusive): не начнётся посреди
 * чека, и чек кассира подождёт, пока не закончится. Не бросает.
 */
async function handleDown(client: PospointClient, inc: Incident): Promise<void> {
  if (healInFlight) return healInFlight
  const now = Date.now()
  const force = forceRecheck
  forceRecheck = false
  const healDue =
    (await autoHealEnabled()) &&
    !isPospointForegroundBusy() &&
    inc.presses < HEAL_MAX_PRESSES &&
    withinLastHour(pressTimes, now) < HEAL_MAX_PRESSES_PER_HOUR &&
    (force || now - inc.lastUiCheckAt >= HEAL_RETRY_MS)
  const diagDue = force || !inc.diagnosis || now - inc.lastDiagAt >= DIAG_REFRESH_MS
  if (!healDue && !diagDue) {
    if (inc.diagnosis) {
      await errorHourly(
        'down',
        downMessage(inc.diagnosis),
        { event: 'down', since: Math.floor(inc.since / 1000), kind: inc.diagnosis.kind, presses: inc.presses },
        'pospoint.status',
      )
    }
    return
  }
  healInFlight = (async () => {
    // Окно смотрим не чаще раза в 3 минуты — и когда нажимать было нечего.
    if (healDue) inc.lastUiCheckAt = now
    const knownProcess = await knownPospointProcess()
    const port = pospointPort(client)
    const outcome = await client.exclusive(() =>
      diagnoseAndHeal(
        {
          snapshot: takeSystemSnapshot,
          ui: (mode, pids, target) => pospointUi(mode, pids, port, target),
          health: () => client.health(),
          sleep,
          port,
          knownProcess,
          // «Касса сама включает…» — только когда правда есть что нажать.
          onActing: () => {
            health = { ...health, healing: true }
          },
        },
        { allowUi: healDue },
      ),
    )
    if (incident !== inc) return // пока смотрели, Pospoint ожил — сбой уже закрыт
    let d = outcome.diagnosis
    if (outcome.leftUnsure) {
      d = {
        ...d,
        title: 'Pospoint: «Режим интеграции» мог остаться выключенным',
        action: 'Проверьте значок «Режим интеграции» вверху Pospoint и включите его, если выключен.',
      }
    }
    inc.diagnosis = d
    inc.lastDiagAt = Date.now()
    setLastPospointDiagnosis(d)
    if (outcome.attempted) {
      inc.presses++
      pressTimes.push(Date.now())
    }
    const fixedByUs = outcome.attempted && outcome.healed
    if (fixedByUs) inc.autoHealed = true
    inc.healedNow = outcome.healed
    health = { ...health, healing: false, diagnosis: d }

    if (!inc.reported) {
      inc.reported = true
      inc.logged = withinLastHour(reportTimes, Date.now()) < INCIDENT_REPORTS_PER_HOUR
      if (inc.logged) reportTimes.push(Date.now())
      if (fixedByUs) {
        // Починили сразу — это не ошибка для кассира, но причину видим.
        if (inc.logged) {
          await log.info(
            'pospoint.status',
            `Pospoint не принимал чеки (${d.title}) — касса сама включила «Режим интеграции»`,
            incidentDetails(inc, outcome, 'healed', d),
          )
        }
      } else if (inc.logged) {
        lastLogAt.set('down', Date.now())
        await log.error('pospoint.status', downMessage(d), incidentDetails(inc, outcome, 'down', d))
      } else {
        await errorHourly('down', downMessage(d), incidentDetails(inc, outcome, 'down', d), 'pospoint.status')
      }
    } else if (outcome.attempted) {
      if (fixedByUs) {
        if (inc.logged) {
          await log.info('pospoint.status', 'Pospoint: касса сама включила «Режим интеграции»', incidentDetails(inc, outcome, 'healed', d))
        }
      } else {
        await log.error(
          'pospoint.status',
          `Pospoint: включить «Режим интеграции» автоматически не удалось (попытка ${inc.presses}) — ${d.title}`,
          incidentDetails(inc, outcome, 'heal-failed', d),
        )
      }
    } else {
      await errorHourly('down', downMessage(d), incidentDetails(inc, outcome, 'down', d), 'pospoint.status')
    }
  })()
    .catch(async (e) => {
      await log
        .warn('fiscalize', `Pospoint: разбор сбоя не удался: ${e instanceof Error ? e.message : String(e)}`)
        .catch(() => {})
    })
    .finally(() => {
      healInFlight = null
      health = { ...health, healing: false }
    })
  return healInFlight
}

/** Pospoint снова отвечает: закрыть сбой; подтверждённый — в журнал. */
async function closeIncident(): Promise<void> {
  const inc = incident
  if (!inc) return
  incident = null
  setLastPospointDiagnosis(null)
  if (!inc.confirmedAt) return // одиночный сбой проверки — не событие
  const minutes = Math.max(1, Math.round((Date.now() - inc.since) / 60_000))
  health = { ...health, recoveredAt: Date.now(), autoHealed: inc.autoHealed }
  if (!inc.logged) return // сбоев за час слишком много — подробности не пишем
  await log
    .info(
      'pospoint.status',
      inc.autoHealed
        ? `Pospoint снова принимает чеки — починила касса (простой ${minutes} мин)`
        : `Pospoint снова принимает чеки (простой ${minutes} мин)`,
      {
        event: 'up',
        since: Math.floor(inc.since / 1000),
        minutes,
        autoHealed: inc.autoHealed,
        presses: inc.presses,
        kind: inc.diagnosis?.kind ?? null,
      },
    )
    .catch(() => {})
}

/**
 * Раз в сутки, пока Pospoint работает: запомнить, как называется его
 * программа (владелец порта), и посмотреть — без нажатий, — видит ли касса
 * переключатель «Режим интеграции». В журнал на сервер: так заранее видно,
 * сможет ли касса починить Pospoint сама. Не бросает.
 */
async function learnIdentity(client: PospointClient): Promise<void> {
  if (Date.now() - identityCheckedAt < IDENTITY_EVERY_MS) return
  identityCheckedAt = Date.now()
  try {
    const snap = await takeSystemSnapshot()
    if (!snap.supported) return
    const port = pospointPort(client)
    const owner = snap.listeners.find((l) => l.port === port)
    const proc = owner ? snap.processes.find((p) => p.pid === owner.pid) : undefined
    if (!owner || !proc) return
    const prev = await knownPospointProcess()
    if (prev !== proc.name) await setSetting(SettingKey.PospointProcess, proc.name).catch(() => {})
    // Только смотрим, ничего не нажимаем; и не во время чека.
    const ui =
      (await autoHealEnabled()) && !isPospointForegroundBusy() ? await pospointUi('find', [owner.pid], port) : null
    const usable = ui ? ui.candidates.filter(isActionable) : []
    const seen =
      ui == null
        ? 'не проверяли'
        : usable.length === 1
          ? `виден (${usable[0]!.pattern}${usable[0]!.state ? `, ${usable[0]!.state}` : ''})`
          : `не найден (${usable.length} из ${ui.candidates.length})`
    await log.info('pospoint.status', `Pospoint на этом компьютере: ${redactForLog(proc.name)}; переключатель «Режим интеграции» ${seen}`, {
      event: 'identity',
      process: redactForLog(proc.name),
      title: redactForLog(proc.title),
      listeners: snap.listeners
        .filter((l) => l.pid === owner.pid)
        .slice(0, 10)
        .map((l) => ({ addr: l.addr, port: l.port })),
      uptimeMin: snap.uptimeSec != null ? Math.round(snap.uptimeSec / 60) : null,
      ui: uiResultForLog(ui),
    })
  } catch {
    // Наблюдение — не повод мешать проверке.
  }
}

async function loadUnsentSince(): Promise<number | null> {
  const raw = await getSetting(SettingKey.PospointUnsentSince).catch(() => null)
  const v = raw ? Number(raw) : NaN
  return Number.isFinite(v) && v > 0 ? v : null
}

async function saveUnsentSince(v: number | null): Promise<void> {
  await setSetting(SettingKey.PospointUnsentSince, v ? String(v) : '').catch(() => {})
}

/** Очередь неотправленных: досылка, если стоит; тревога, если больше суток. */
async function watchUnsent(client: PospointClient, fmUnsent: number, terminalId: string | undefined): Promise<void> {
  let unsent = fmUnsent
  const saved = await loadUnsentSince()
  let since = unsent > 0 ? (saved ?? Date.now()) : null

  if (since && Date.now() - since >= UNSENT_FLUSH_AFTER_MS && Date.now() - lastOfdFlushAt >= UNSENT_FLUSH_AFTER_MS) {
    lastOfdFlushAt = Date.now()
    try {
      const sent = await flushOfd(client, 1)
      ofdFailStreak = 0
      if (sent > 0) {
        await log.info('fiscalize', `Pospoint: в ОФД дослано чеков: ${sent}`)
        const fm = await client.checkFmStatus().catch(() => null)
        if (fm) unsent = fm.unsentReceiptCount ?? 0
        if (unsent === 0) since = null
      }
    } catch (e) {
      ofdFailStreak++
      if (ofdFailStreak >= OFD_FAIL_LOG_AFTER) {
        await errorHourly('ofd-sync', 'Pospoint: чеки не удаётся отправить в ОФД', {
          error: e instanceof Error ? e.message : String(e),
          unsent,
        })
      }
    }
  }

  if (since !== saved) await saveUnsentSince(since)
  health = { ...health, unsent, unsentSince: since }
  if (since && Date.now() - since >= UNSENT_ALARM_MS) {
    await errorHourly(
      'unsent',
      `🚨 Pospoint: ${unsent} чеков не уходят в ОФД больше суток — проверьте интернет на кассе. ` +
        'Когда истечёт срок хранения, фискальный модуль заблокирует продажи.',
      { terminalId, since: new Date(since).toISOString() },
    )
  }
}

/**
 * Попытки с неизвестным исходом, которые никто не довёл до конца (см.
 * settlePendingAttempt). 🚨 — только когда нужен человек: чек пробит, а
 * сохранить не вышло, или ФМ мог подписать чек мимо Pospoint. Напоминаем
 * раз в сутки, пока запись не снята.
 *
 * `preOnly` — только предчеки «Автоввода», без напоминаний: кассир оформил чек
 * позже в разделе «Предчеки» — сохраняем его в ту же минуту.
 */
async function reviewPendingAttempts(preOnly = false): Promise<void> {
  // В тестовом режиме сохранить настоящий чек нельзя — ждём, пока выключат.
  if ((await getSetting(SettingKey.TestMode)) === 'true') return
  const entries = await listPendingAttempts()
  for (const [payCheckNumber, p] of entries) {
    if (isPospointForegroundBusy()) break
    if (preOnly && !p.pre) continue
    if (Date.now() - p.at < (preOnly ? PRE_MIN_AGE_MS : PENDING_MIN_AGE_MS)) continue
    const source = p.kind === 'sale' ? 'fiscalize' : 'refund'
    const what = p.kind === 'sale' ? 'чек' : 'возврат'
    const r = await settlePendingAttempt(payCheckNumber, { background: true })
    if (r.status === 'unknown') break // касса не отвечает — проверим в следующий раз
    if (r.status === 'saved') {
      await log.warn(source, `Pospoint: ${what} ${payCheckNumber} был пробит, но не сохранён — сохранён фоновой проверкой`, {
        fiscalSign: r.fiscalSign,
      })
      continue
    }
    if (r.status === 'cleared') {
      await log.info(source, `Pospoint: попытка ${payCheckNumber} не пробита — снята из журнала`)
      continue
    }
    // Предчек открыт в Pospoint — кассиру об этом говорит полоса на экране.
    if (preOnly || r.status === 'none' || r.status === 'waiting') continue
    if (p.reportedAt && Date.now() - p.reportedAt < PENDING_REPORT_EVERY_MS) continue
    if (r.status === 'failed') {
      await log.error(
        source,
        `🚨 Pospoint: ${what} ${payCheckNumber} пробит (признак ${r.fiscalSign}), но не сохранён в программе, и сохранить его не удалось` +
          (p.kind === 'sale'
            ? ' — откройте этот документ и нажмите «Фискализировать»: сохранится без второго чека.'
            : ' — откройте возврат по этому чеку и повторите: сохранится без второго возврата.'),
        { payCheckNumber, error: r.error },
      )
    } else if (r.status === 'manual') {
      await log.error(
        source,
        `Pospoint: ${what} ${payCheckNumber} отправлен, но оформлен ли он — неизвестно; кассир ещё не ответил в окне «Оформлен ли ${what}?»`,
        { payCheckNumber, at: new Date(p.at).toISOString() },
      )
    } else {
      await log.error(
        source,
        `🚨 Pospoint: ${what} ${payCheckNumber} мог быть подписан фискальным модулем без записи в Pospoint — документ заблокирован до сверки`,
        { payCheckNumber, at: new Date(p.at).toISOString() },
      )
    }
    await updatePendingAttempt(payCheckNumber, { reportedAt: Date.now() })
  }
  health = { ...health, pending: (await listPendingAttempts()).length }
}

let fmInFlight: Promise<void> | null = null

/** Ключ, ФМ, отправка в ОФД, журнал попыток, кэш единиц. Не бросает. */
export function runPospointFmOnce(): Promise<void> {
  if (fmInFlight) return fmInFlight
  fmInFlight = (async () => {
    const client = await readyClient()
    if (!client) return
    if (!(await client.health())) {
      setState('down')
      return
    }
    // ФМ не трогаем, пока кассир сам не начал работать через Pospoint: до
    // этого им ещё может владеть старая программа (см. isPospointFmHandedOver).
    // Журнал попыток и кэш единиц ФМ не касаются — они идут как обычно.
    await detectPospointScheme(client).catch(() => null)
    try {
      if (!(await isPospointFmHandedOver())) {
        // Ключ и кассу проверяем поиском чека: ответ из базы Pospoint, без ФМ.
        // В схеме «Автоввод» поиска нет (-32601) — о ключе узнаем на чеке.
        await client.getReceiptByPayCheckNumber('key-check').catch((e) => {
          if (!isPospointMethodGone(e)) throw e
        })
        lastFmState = 'up'
        setState('up')
      } else {
        const fm = await client.checkFmStatus()
        setPospointApplet(fm.appletVersion)
        if (!fm.isConnected) {
          lastFmState = 'fm-disconnected'
          setState('fm-disconnected', { terminalId: fm.terminalId, appletVersion: fm.appletVersion })
          await errorHourly('fm', 'Pospoint: фискальный модуль не подключён — проверьте USB-ридер ФМ')
        } else {
          lastFmState = 'up'
          setState('up', { terminalId: fm.terminalId, appletVersion: fm.appletVersion })
          await watchUnsent(client, fm.unsentReceiptCount ?? 0, fm.terminalId)
        }
      }
    } catch (e) {
      const ks = keyState(e)
      if (ks) {
        lastFmState = ks.state
        setState(ks.state)
        await errorHourly(ks.state, ks.message)
        return
      }
      await log.warn('fiscalize', `Pospoint: проверка ФМ не удалась: ${e instanceof Error ? e.message : String(e)}`)
    }

    try {
      await reviewPendingAttempts()
    } catch (e) {
      await log.warn('fiscalize', `Pospoint: проверка журнала попыток не удалась: ${e instanceof Error ? e.message : String(e)}`)
    }

    try {
      const items = await listEsfItems({ minAvailable: 1000, source: 'remote', limit: 5000 })
      const cache = await ensureUnits(
        client,
        items.map((i) => i.class_code),
        { maxFetch: 20, timeoutMs: 8_000, stopOnOutage: true, labels: true, maxAgeSec: LABEL_REFRESH_SEC },
      )
      await reportMarked(items, cache)
    } catch {
      // Справочник недоступен — на чеке единица возьмётся из прихода или «шт».
    }
  })()
    .catch(() => {})
    .finally(() => {
      fmInFlight = null
    })
  return fmInFlight
}

let markedReported = ''

/**
 * Какие товары на остатке маркированные — на сервер, когда список изменился: сами
 * они в подбор не попадают, и по этой записи видно, почему.
 */
async function reportMarked(items: Array<{ name: string; class_code: string }>, cache: Awaited<ReturnType<typeof ensureUnits>>): Promise<void> {
  const mxiks = [...new Set(items.map((i) => i.class_code))].filter((m) => (cache[m]?.label ?? 0) > 0).sort()
  const key = mxiks.join(',')
  if (key === markedReported) return
  markedReported = key
  await log.info('pospoint.status', `Маркированных ИКПУ на остатке: ${mxiks.length}`, {
    event: 'marked',
    items: mxiks.map((mxik) => ({ mxik, name: items.find((i) => i.class_code === mxik)?.name })),
  })
}

let started = false
let healthTimer: ReturnType<typeof setTimeout> | null = null
let fmTimer: ReturnType<typeof setInterval> | null = null

/** Следующая проверка: раз в минуту, а пока Pospoint лежит — каждые 10 секунд. */
function scheduleHealth(): void {
  if (!started) return
  const delay = health.state === 'down' ? HEALTH_INTERVAL_DOWN_MS : HEALTH_INTERVAL_MS
  healthTimer = setTimeout(() => {
    void runPospointHealthOnce().finally(scheduleHealth)
  }, delay)
}

/** Запустить наблюдение. Идемпотентно; на других бэкендах проверки сразу выходят. */
export function ensurePospointSyncStarted(): void {
  if (started) return
  started = true
  void runPospointHealthOnce().finally(scheduleHealth)
  void runPospointFmOnce()
  fmTimer = setInterval(() => void runPospointFmOnce(), FM_INTERVAL_MS)
}

/**
 * Перепроверить сейчас (после сохранения настроек). `fm: false` — только
 * «жива ли программа»: сразу после переключения кассы ФМ не трогаем, пока
 * кассир не выключил старую программу (см. порядок перехода).
 */
export function kickPospointSync(opts: { fm?: boolean } = {}): void {
  void runPospointHealthOnce().then(() => (opts.fm === false ? undefined : runPospointFmOnce()))
}

/**
 * «Проверить» у кассира: перепроверить сейчас; если сбой подтверждён —
 * разобрать заново и, если можно, сразу попробовать починить (не ждать
 * 3 минуты между попытками; лимиты на число нажатий остаются).
 */
export function recheckPospointNow(): Promise<void> {
  forceRecheck = true
  return runPospointHealthOnce()
}

/** Для тестов. */
export function _resetPospointHealthForTests(): void {
  health = { ...INITIAL }
  lastFmState = null
  downStreak = 0
  ofdFailStreak = 0
  lastOfdFlushAt = 0
  lastLogAt.clear()
  incident = null
  healInFlight = null
  identityCheckedAt = 0
  markedReported = ''
  pressTimes.length = 0
  reportTimes.length = 0
  forceRecheck = false
  setLastPospointDiagnosis(null)
  started = false
  if (healthTimer) clearTimeout(healthTimer)
  if (fmTimer) clearInterval(fmTimer)
  healthTimer = null
  fmTimer = null
}
