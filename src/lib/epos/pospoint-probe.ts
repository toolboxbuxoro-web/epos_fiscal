/**
 * Что происходит с программой Pospoint на этом компьютере.
 *
 * Pospoint принимает чеки на 127.0.0.1:6461, пока включён «Режим
 * интеграции». Когда он не отвечает, по одному «нет ответа» не понять, что
 * делать: программа закрыта? открыта, но режим выключен (после входа по
 * паролю Pospoint выключает его сам)? режим «включён», а сервер не поднялся
 * (Хазрати Имом 17.11 и 15.12)? слушает не тот адрес? завис?
 *
 * Здесь — снимок системы (Rust-команда `pospoint_probe_raw`: netstat и
 * tasklist), его разбор и диагноз: что случилось и что сделать кассиру.
 * И обёртка над UI Automation (`pospoint_ui`) — найти и переключить
 * «Режим интеграции» в окне Pospoint, как это делает кассир.
 *
 * На не-Windows (и в браузере при разработке) снимка нет: `supported: false`,
 * диагноз «unknown» — касса работает как раньше.
 */

import { invoke } from '@tauri-apps/api/core'

// ── Снимок системы ────────────────────────────────────────────────────────

/** Сокет, который ждёт подключений (LISTENING). */
export interface TcpListener {
  addr: string
  port: number
  pid: number
}

export interface ProcRow {
  pid: number
  /** Имя файла программы: «Pospoint.exe». */
  name: string
  /** Состояние из tasklist /V: «Running», «Not Responding» (или по-русски). */
  status: string
  /** Заголовок главного окна; '' — окна нет. */
  title: string
}

export interface SystemSnapshot {
  /** false — не Windows или команда недоступна: выводов не делаем. */
  supported: boolean
  listeners: TcpListener[]
  processes: ProcRow[]
  /** Сколько секунд работает компьютер. */
  uptimeSec: number | null
  error?: string
}

interface RawProbe {
  supported: boolean
  netstat: string
  tasklist: string
  uptime_sec: number | null
  error: string | null
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export async function takeSystemSnapshot(): Promise<SystemSnapshot> {
  try {
    const raw = await invoke<RawProbe>('pospoint_probe_raw')
    return {
      supported: !!raw?.supported,
      listeners: parseNetstatListeners(raw?.netstat ?? ''),
      processes: parseTasklist(raw?.tasklist ?? ''),
      uptimeSec: typeof raw?.uptime_sec === 'number' ? raw.uptime_sec : null,
      ...(raw?.error ? { error: raw.error } : {}),
    }
  } catch (e) {
    return { supported: false, listeners: [], processes: [], uptimeSec: null, error: errText(e) }
  }
}

/** «127.0.0.1:6461», «[::1]:6461», «[fe80::1%12]:445» → хост и порт. */
function splitHostPort(s: string): { host: string; port: number } | null {
  const i = s.lastIndexOf(':')
  if (i <= 0) return null
  const port = Number(s.slice(i + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  let host = s.slice(0, i)
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  const zone = host.indexOf('%')
  if (zone > 0) host = host.slice(0, zone)
  return host ? { host, port } : null
}

/**
 * Слушающие TCP-сокеты из `netstat -ano`. Состояние не читаем — на
 * русской Windows оно может быть переведено; слушающий сокет узнаём по
 * внешнему адресу «0.0.0.0:0» / «[::]:0».
 */
export function parseNetstatListeners(out: string): TcpListener[] {
  const res: TcpListener[] = []
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/)
    if (t.length < 4 || t[0]!.toUpperCase() !== 'TCP') continue
    const foreign = t[2]
    if (foreign !== '0.0.0.0:0' && foreign !== '[::]:0' && foreign !== '*:*') continue
    const pid = Number(t[t.length - 1])
    const local = splitHostPort(t[1]!)
    if (!local || !Number.isInteger(pid) || pid < 0) continue
    res.push({ addr: local.host, port: local.port, pid })
  }
  return res
}

/** Строка CSV с кавычками («"a,b","c"»), удвоенная кавычка — сама кавычка. */
export function parseCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i++
        } else {
          quoted = false
        }
      } else {
        cur += ch
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === ',') {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}

const NO_TITLE = new Set(['n/a', 'н/д', 'н/а'])

/**
 * `tasklist /V /FO CSV /NH`: имя, PID, сеанс, №, память, состояние,
 * пользователь, время ЦП, заголовок окна. Пользователя Windows не берём.
 */
export function parseTasklist(out: string): ProcRow[] {
  const rows: ProcRow[] = []
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line.startsWith('"')) continue
    const f = parseCsvLine(line)
    if (f.length < 2) continue
    const pid = Number(f[1])
    if (!Number.isInteger(pid) || pid < 0) continue
    const verbose = f.length >= 9
    const title = verbose ? f[8]!.trim() : ''
    rows.push({
      pid,
      name: f[0]!.trim(),
      status: verbose ? f[5]!.trim() : '',
      title: NO_TITLE.has(title.toLowerCase()) ? '' : title,
    })
  }
  return rows
}

// ── Кто здесь Pospoint ────────────────────────────────────────────────────

const POSPOINT_NAME_RX = /pos\s*point|mob(ile?)?\s*kassa/i
/** Заголовок окна, НАЧИНАЮЩИЙСЯ с Pospoint (не вкладка браузера про Pospoint). */
const POSPOINT_TITLE_RX = /^\s*(pos\s*point|mob(ile?)?\s*kassa)/i
/**
 * Чьи окна могут называться «Pospoint …», не будучи им: браузеры, мессенджеры,
 * сама касса и установщик Pospoint (PosPointSetup.exe / .tmp) — в нём ничего не
 * нажимаем. Тот же список — в скрипте pospoint_watch.rs.
 */
const NOT_POSPOINT_RX = /^(chrome|msedge|firefox|opera|browser|iexplore|brave|vivaldi|yandex|telegram|explorer|notepad|winword|excel|toolbox[ _-]?fiscal|epos[ _-]?fiscal|pos\s*point.*(setup|install|updat).*)(\.exe)?$/i
/** Установщик Pospoint: идёт обновление. */
const POSPOINT_SETUP_RX = /^pos\s*point.*(setup|install|updat)/i

export function isPospointProcess(p: ProcRow, knownProcess: string | null): boolean {
  if (POSPOINT_SETUP_RX.test(p.name)) return false
  if (knownProcess && p.name.toLowerCase() === knownProcess.toLowerCase()) return true
  if (NOT_POSPOINT_RX.test(p.name)) return false
  return POSPOINT_NAME_RX.test(p.name) || POSPOINT_TITLE_RX.test(p.title)
}

function isHungStatus(status: string): boolean {
  return /not\s*responding|не\s*отвечает/i.test(status)
}

function isLoopbackOrAny(addr: string): boolean {
  return addr === '0.0.0.0' || addr === '::' || addr === '::1' || addr.startsWith('127.')
}

// ── Диагноз ───────────────────────────────────────────────────────────────

export type PospointDiagnosisKind =
  /** Идёт установка новой версии Pospoint: закрыт до её конца. */
  | 'updating'
  /** Программы Pospoint нет среди запущенных (знаем, как она называется). */
  | 'not-running'
  /** Pospoint запущен, но порт никто не слушает: режим выключен или не поднялся. */
  | 'not-listening'
  /** Pospoint слушает порт только на сетевом адресе — не на 127.0.0.1. */
  | 'other-address'
  /** Порт слушается, но Pospoint не отвечает (или окно «не отвечает»). */
  | 'hung'
  /** Порт занят другой программой. */
  | 'port-busy'
  /** Не видно, что происходит (не Windows, снимок не удался, программа не опознана). */
  | 'unknown'

export interface PospointDiagnosis {
  kind: PospointDiagnosisKind
  /** Кассиру: что случилось. */
  title: string
  /** Кассиру: что сделать. */
  action: string
  /** Процессы Pospoint (без пользователя Windows). */
  pospoint: Array<{ pid: number; name: string; title: string; hung: boolean }>
  /** Кто слушает порт Pospoint. */
  portListeners: Array<TcpListener & { name: string }>
  /** Что слушает сам Pospoint (все порты). */
  pospointListeners: TcpListener[]
  uptimeSec: number | null
  at: number
  error?: string
}

const TEXTS: Record<PospointDiagnosisKind, { title: string; action: string }> = {
  updating: {
    title: 'Pospoint обновляется',
    action:
      'Дождитесь конца установки, откройте Pospoint, войдите и включите «Режим интеграции» (значок вверху экрана).',
  },
  'not-running': {
    title: 'Программа Pospoint закрыта',
    action: 'Откройте Pospoint и войдите. После входа включите «Режим интеграции» (значок вверху Pospoint).',
  },
  'not-listening': {
    title: 'Pospoint открыт, но приём чеков выключен',
    action:
      'В Pospoint выключите и включите «Режим интеграции» (значок вверху экрана). Если Pospoint просит войти — войдите, затем включите режим.',
  },
  'other-address': {
    title: 'Pospoint принимает чеки не по локальному адресу',
    action: 'В Pospoint включите «Использовать локальный адрес», затем выключите и включите «Режим интеграции».',
  },
  hung: {
    title: 'Pospoint завис и не отвечает',
    action: 'Закройте Pospoint и откройте снова. Если не поможет — перезагрузите компьютер.',
  },
  'port-busy': {
    title: 'Порт Pospoint занят другой программой',
    action: 'Перезагрузите компьютер. Если повторится — сообщите администратору.',
  },
  unknown: {
    title: 'Pospoint не отвечает',
    action:
      'Откройте Pospoint и войдите, включите «Режим интеграции» (значок вверху экрана) и «Использовать локальный адрес». Уже включён — выключите и включите снова.',
  },
}

/** Где в новом Pospoint включается приём чеков из нашей программы. */
export const AUTO_INPUT_SWITCH = '«Автоввод данных чека» (Настройки → Касса и режим → Кассовый режим)'

/** Что меняется в текстах, когда Pospoint на схеме «Автоввод»: «Режима интеграции» в нём нет. */
const NEW_SCHEME_ACTIONS: Partial<Record<PospointDiagnosisKind, string>> = {
  updating: `Дождитесь конца установки, откройте Pospoint, войдите и проверьте, что включён ${AUTO_INPUT_SWITCH}.`,
  'not-running': `Откройте Pospoint и войдите. Чеки принимаются, пока он открыт и включён ${AUTO_INPUT_SWITCH}.`,
  'not-listening': `В Pospoint выключите и включите ${AUTO_INPUT_SWITCH}. Если Pospoint просит войти — сначала войдите.`,
  'other-address': `В Pospoint включите «Использовать локальный адрес», затем выключите и включите ${AUTO_INPUT_SWITCH}.`,
  unknown: `Откройте Pospoint, войдите и включите ${AUTO_INPUT_SWITCH} и там же «Использовать локальный адрес». Уже включены — выключите и включите «Автоввод» снова.`,
}

let newScheme = false

/** Какую схему Pospoint видели последней — от неё зависят подсказки кассиру. */
export function setPospointNewScheme(v: boolean): void {
  newScheme = v
}

export function isPospointNewScheme(): boolean {
  return newScheme
}

export function diagnosisTexts(kind: PospointDiagnosisKind): { title: string; action: string } {
  const action = newScheme ? NEW_SCHEME_ACTIONS[kind] : undefined
  return action ? { ...TEXTS[kind], action } : TEXTS[kind]
}

export function withKind(d: PospointDiagnosis, kind: PospointDiagnosisKind): PospointDiagnosis {
  return { ...d, kind, ...diagnosisTexts(kind) }
}

export function diagnosePospoint(
  snap: SystemSnapshot,
  opts: { port: number; knownProcess: string | null; now?: number },
): PospointDiagnosis {
  const at = opts.now ?? Date.now()
  const pp = snap.processes.filter((p) => isPospointProcess(p, opts.knownProcess))
  const ppPids = new Set(pp.map((p) => p.pid))
  const nameOf = (pid: number) => snap.processes.find((p) => p.pid === pid)?.name ?? ''
  const onPort = snap.listeners.filter((l) => l.port === opts.port)
  const base: Omit<PospointDiagnosis, 'kind' | 'title' | 'action'> = {
    pospoint: pp.map((p) => ({ pid: p.pid, name: p.name, title: p.title, hung: isHungStatus(p.status) })),
    portListeners: onPort.map((l) => ({ ...l, name: nameOf(l.pid) })),
    pospointListeners: snap.listeners.filter((l) => ppPids.has(l.pid)),
    uptimeSec: snap.uptimeSec,
    at,
    ...(snap.error ? { error: snap.error } : {}),
  }
  const make = (kind: PospointDiagnosisKind): PospointDiagnosis => {
    const d: PospointDiagnosis = { kind, ...diagnosisTexts(kind), ...base }
    if (kind === 'port-busy') {
      const other = base.portListeners.find((l) => !ppPids.has(l.pid))
      if (other?.name) d.title = `Порт Pospoint занят другой программой (${other.name})`
    }
    return d
  }

  if (!snap.supported) return make('unknown')
  // На Windows всегда есть слушающие порты (RPC 135…): пусто — netstat не
  // сработал, о порте Pospoint ничего не знаем.
  if (snap.listeners.length === 0) return make('unknown')
  // Список программ пуст — tasklist не сработал: кто держит порт и запущен ли
  // Pospoint, не видно. «Закрыт» и «порт занят» тогда не утверждаем.
  const procsKnown = snap.processes.length > 0

  if (onPort.length > 0) {
    // Знаем, кто Pospoint (по имени или с прошлых дней), а порт держит другой.
    const knowWho = procsKnown && (pp.length > 0 || !!opts.knownProcess)
    if (knowWho && onPort.every((l) => !ppPids.has(l.pid))) return make('port-busy')
    if (onPort.some((l) => isLoopbackOrAny(l.addr))) return make('hung')
    return make('other-address')
  }
  if (!procsKnown) return make('unknown')
  if (snap.processes.some((p) => POSPOINT_SETUP_RX.test(p.name))) return make('updating')
  if (pp.length > 0) {
    // Окно «не отвечает» и порта нет — программа зависла.
    if (pp.every((p) => isHungStatus(p.status))) return make('hung')
    return make('not-listening')
  }
  // Знаем имя программы и её нет среди запущенных — закрыта. Не знаем —
  // не утверждаем (программа могла называться иначе).
  return make(opts.knownProcess ? 'not-running' : 'unknown')
}

// ── Последний диагноз — для сообщения кассиру при нажатии «Фискализировать» ─

let lastDiagnosis: PospointDiagnosis | null = null

export function setLastPospointDiagnosis(d: PospointDiagnosis | null): void {
  lastDiagnosis = d
}

/** Свежий диагноз (не старше 15 минут) или null. */
export function getLastPospointDiagnosis(maxAgeMs = 15 * 60 * 1000, now = Date.now()): PospointDiagnosis | null {
  return lastDiagnosis && now - lastDiagnosis.at <= maxAgeMs ? lastDiagnosis : null
}

// ── UI Automation: «Режим интеграции» в окне Pospoint ─────────────────────

export type UiMode = 'find' | 'on' | 'off' | 'invoke'

/** Найденный поиском элемент: последующие нажатия — только по нему. */
export interface UiTargetRef {
  name: string
  aid: string
  type: string
}

export interface UiElement {
  name: string
  help: string
  type: string
  aid: string
  enabled: boolean
  offscreen: boolean
  /** toggle — переключатель с состоянием; invoke — кнопка; none — ни то ни другое. */
  pattern: 'toggle' | 'invoke' | 'none'
  state: 'on' | 'off' | 'indeterminate' | null
}

export interface UiResult {
  ok: boolean
  mode: UiMode
  windows: Array<{ pid: number; title: string; process: string }>
  /** Элементы с «интеграц» / «integra» в имени или подсказке. */
  candidates: UiElement[]
  /** Когда кандидат не один — что вообще видно в окне (для разбора). */
  sample: UiElement[]
  /** none · toggled-on · toggled-off · already-on · already-off · invoked · toggled · disabled · no-pattern · port-listening */
  action: string
  after?: UiElement
  error?: string
}

function asArray<T>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[]
  return v == null ? [] : [v as T]
}

function normElement(v: any): UiElement {
  const pattern = v?.pattern === 'toggle' || v?.pattern === 'invoke' ? v.pattern : 'none'
  const state = v?.state === 'on' || v?.state === 'off' || v?.state === 'indeterminate' ? v.state : null
  return {
    name: String(v?.name ?? ''),
    help: String(v?.help ?? ''),
    type: String(v?.type ?? ''),
    aid: String(v?.aid ?? ''),
    enabled: v?.enabled !== false,
    offscreen: v?.offscreen === true,
    pattern,
    state,
  }
}

/** Ответ скрипта → строгий вид. Скрипт пишет PowerShell — доверяем только формату. */
export function normalizeUiResult(raw: any, mode: UiMode): UiResult {
  return {
    ok: raw?.ok === true,
    mode,
    windows: asArray<any>(raw?.windows).map((w) => ({
      pid: Number(w?.pid) || 0,
      title: String(w?.title ?? ''),
      process: String(w?.process ?? ''),
    })),
    candidates: asArray<any>(raw?.candidates).map(normElement),
    sample: asArray<any>(raw?.sample).map(normElement),
    action: typeof raw?.action === 'string' ? raw.action : 'none',
    ...(raw?.after ? { after: normElement(raw.after) } : {}),
    ...(raw?.error ? { error: String(raw.error) } : {}),
  }
}

export async function pospointUi(
  mode: UiMode,
  pids: number[],
  port: number,
  target?: UiTargetRef | null,
): Promise<UiResult> {
  try {
    const clean = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))].slice(0, 16)
    const t = target ? { name: target.name, aid: target.aid, type: target.type } : null
    const raw = await invoke<string>('pospoint_ui', { pids: clean, mode, port, target: t })
    return normalizeUiResult(JSON.parse(raw), mode)
  } catch (e) {
    return { ok: false, mode, windows: [], candidates: [], sample: [], action: 'none', error: errText(e) }
  }
}

// ── Для журнала: без лишнего ──────────────────────────────────────────────

/**
 * Длинные числа и шестнадцатеричные строки — вымарать: в окне Pospoint может
 * быть показан ключ кассы (40 hex), ИНН, телефон. Обрезанный ключ правило
 * «ровно 40 hex» на сервере не поймало бы — режем любые 16+.
 */
export function redactForLog(s: string, max = 40): string {
  return s
    .replace(/[0-9a-f]{16,}/gi, '[hex]')
    .replace(/\d{5,}/g, '[n]')
    .slice(0, max)
}

/**
 * Ответ UI Automation для журнала на сервер. Имена — только у найденных
 * «интеграц…» элементов и заголовков окон Pospoint (вымаранные); у образца
 * кнопок окна (там могут быть товары, имя кассира) — только тип, id, длина
 * имени и состояние.
 */
export function uiResultForLog(ui: UiResult | undefined | null): Record<string, unknown> | null {
  if (!ui) return null
  const el = (c: UiElement) => ({
    name: redactForLog(c.name),
    type: c.type,
    aid: redactForLog(c.aid),
    pattern: c.pattern,
    state: c.state,
    enabled: c.enabled,
  })
  return {
    action: ui.action,
    windows: ui.windows.map((w) => ({ process: redactForLog(w.process), title: redactForLog(w.title) })),
    candidates: ui.candidates.map(el),
    ...(ui.candidates.filter((c) => c.pattern !== 'none').length !== 1
      ? {
          sample: ui.sample.slice(0, 40).map((c) => ({
            type: c.type,
            aid: redactForLog(c.aid),
            nameLen: c.name.length,
            helpLen: c.help.length,
            pattern: c.pattern,
            state: c.state,
            enabled: c.enabled,
          })),
        }
      : {}),
    ...(ui.after ? { after: el(ui.after) } : {}),
    ...(ui.error ? { error: redactForLog(ui.error, 200) } : {}),
  }
}
