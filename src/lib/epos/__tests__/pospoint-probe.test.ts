/**
 * Разбор снимка системы и диагноз «что случилось с Pospoint».
 * Тексты netstat/tasklist — как на кассах (английская и русская Windows).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const H = vi.hoisted(() => ({
  invoke: null as null | ((cmd: string, args?: any) => Promise<any>),
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: any) => (H.invoke ? H.invoke(cmd, args) : Promise.reject(new Error('no tauri'))),
}))

import {
  diagnosePospoint,
  getLastPospointDiagnosis,
  isPospointProcess,
  normalizeUiResult,
  parseCsvLine,
  redactForLog,
  uiResultForLog,
  parseNetstatListeners,
  parseTasklist,
  pospointUi,
  setLastPospointDiagnosis,
  setPospointNewScheme,
  diagnosisTexts,
  takeSystemSnapshot,
  type ProcRow,
  type SystemSnapshot,
  type TcpListener,
} from '../pospoint-probe'

const NETSTAT_EN = [
  '',
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1052',
  '  TCP    127.0.0.1:6461         0.0.0.0:0              LISTENING       8812',
  '  TCP    192.168.1.5:50123      140.82.112.4:443       ESTABLISHED     9900',
  '  TCP    127.0.0.1:6461         127.0.0.1:50200        ESTABLISHED     8812',
  '  TCP    [::]:135               [::]:0                 LISTENING       1052',
  '  TCP    [::1]:6462             [::]:0                 LISTENING       8812',
  '  TCP    [fe80::1%12]:445       [::]:0                 LISTENING       4',
  '  UDP    0.0.0.0:5353           *:*                                    2000',
  '',
].join('\r\n')

// Заголовки и, возможно, состояние — по-русски; разбор их не читает.
const NETSTAT_RU = [
  'Активные подключения',
  '',
  '  Имя    Локальный адрес        Внешний адрес          Состояние       PID',
  '  TCP    0.0.0.0:3449           0.0.0.0:0              ПРОСЛУШИВАНИЕ   2200',
  '  TCP    192.168.0.7:6461       0.0.0.0:0              LISTENING       8812',
].join('\r\n')

const TASKLIST_V = [
  '"System Idle Process","0","Services","0","8 K","Unknown","NT AUTHORITY\\SYSTEM","10:00:00","N/A"',
  '"Pospoint.exe","8812","Console","1","245 300 K","Running","DESKTOP-1\\Kassa","0:01:23","Pospoint"',
  '"chrome.exe","700","Console","1","100 000 K","Running","DESKTOP-1\\Kassa","0:00:10","Pospoint ERP API — Google Chrome"',
  '"Toolbox Fiscal.exe","500","Console","1","90 000 K","Running","DESKTOP-1\\Kassa","0:00:05","Toolbox Fiscal"',
  '"javaw.exe","9000","Console","1","300 000 K","Не отвечает","DESKTOP-1\\Касса","0:00:20","Касса, кассир: Иванов, ""смена"""',
  '"fiscal-drive-service.exe","2200","Services","0","20 000 K","Unknown","NT AUTHORITY\\SYSTEM","0:00:01","Н/Д"',
].join('\r\n')

describe('netstat', () => {
  it('только слушающие TCP-сокеты, IPv4 и IPv6, адрес без скобок и зоны', () => {
    expect(parseNetstatListeners(NETSTAT_EN)).toEqual([
      { addr: '0.0.0.0', port: 135, pid: 1052 },
      { addr: '127.0.0.1', port: 6461, pid: 8812 },
      { addr: '::', port: 135, pid: 1052 },
      { addr: '::1', port: 6462, pid: 8812 },
      { addr: 'fe80::1', port: 445, pid: 4 },
    ])
  })
  it('русская Windows: состояние переведено — узнаём по внешнему адресу', () => {
    expect(parseNetstatListeners(NETSTAT_RU)).toEqual([
      { addr: '0.0.0.0', port: 3449, pid: 2200 },
      { addr: '192.168.0.7', port: 6461, pid: 8812 },
    ])
  })
  it('мусор и пустой вывод — пусто, без исключений', () => {
    expect(parseNetstatListeners('')).toEqual([])
    expect(parseNetstatListeners('TCP x y z\nTCP 1.2.3.4:99999 0.0.0.0:0 LISTENING 5\nTCP 1.2.3.4:80 0.0.0.0:0 LISTENING abc')).toEqual([])
  })
})

describe('tasklist', () => {
  it('CSV с кавычками и запятыми внутри', () => {
    expect(parseCsvLine('"a,b","c""d",e,""')).toEqual(['a,b', 'c"d', 'e', ''])
  })
  it('имя, PID, состояние, заголовок; «N/A» и «Н/Д» — без заголовка; пользователя не берём', () => {
    const rows = parseTasklist(TASKLIST_V)
    expect(rows).toHaveLength(6)
    expect(rows[1]).toEqual({ pid: 8812, name: 'Pospoint.exe', status: 'Running', title: 'Pospoint' })
    expect(rows[0]!.title).toBe('')
    expect(rows[4]).toEqual({ pid: 9000, name: 'javaw.exe', status: 'Не отвечает', title: 'Касса, кассир: Иванов, "смена"' })
    expect(rows[5]!.title).toBe('')
    expect(JSON.stringify(rows)).not.toMatch(/Kassa|NT AUTHORITY/)
  })
  it('короткий формат (без /V) тоже читается', () => {
    expect(parseTasklist('"Pospoint.exe","8812","Console","1","245 300 K"')).toEqual([
      { pid: 8812, name: 'Pospoint.exe', status: '', title: '' },
    ])
  })
})

describe('кто здесь Pospoint', () => {
  const row = (name: string, title = ''): ProcRow => ({ pid: 1, name, status: 'Running', title })
  it('по имени программы и по заголовку окна', () => {
    expect(isPospointProcess(row('Pospoint.exe'), null)).toBe(true)
    expect(isPospointProcess(row('PosPoint Desktop.exe'), null)).toBe(true)
    expect(isPospointProcess(row('app.exe', 'Pospoint 1.0.591'), null)).toBe(true)
    // Новая версия называется Mobilkassa.
    for (const name of ['Mobilkassa.exe', 'Mobil Kassa.exe', 'mobkassa.exe', 'MobileKassa.exe']) {
      expect(isPospointProcess(row(name), null), name).toBe(true)
    }
    expect(isPospointProcess(row('app.exe', 'Mobilkassa — Ритейл'), null)).toBe(true)
  })
  it('вкладка браузера, папка или чат «про Pospoint» — не Pospoint', () => {
    expect(isPospointProcess(row('chrome.exe', 'Pospoint ERP API — Google Chrome'), null)).toBe(false)
    expect(isPospointProcess(row('explorer.exe', 'Pospoint'), null)).toBe(false)
    expect(isPospointProcess(row('Telegram.exe', 'Pospoint support'), null)).toBe(false)
    expect(isPospointProcess(row('app.exe', 'Документация: Pospoint'), null)).toBe(false)
    expect(isPospointProcess(row('Toolbox Fiscal.exe', 'Pospoint не отвечает'), null)).toBe(false)
  })
  it('установщик Pospoint — не Pospoint, даже если его имя запомнилось', () => {
    for (const name of ['PosPointSetup.exe', 'PosPointSetup.tmp', 'pospoint-installer.exe', 'PosPoint Updater.exe']) {
      const p = { pid: 1, name, status: 'Running', title: 'Pospoint' }
      expect(isPospointProcess(p, null), name).toBe(false)
      expect(isPospointProcess(p, name), name).toBe(false)
    }
  })
  it('список «это не Pospoint» в скрипте Rust — тот же', async () => {
    const { readFileSync } = await import('node:fs')
    const names = (src: string, rx: RegExp) => rx.exec(src)![1]
    const ts = names(readFileSync('src/lib/epos/pospoint-probe.ts', 'utf8'), /NOT_POSPOINT_RX = \/\^\((.*)\)\(\\\.exe\)\?\$\/i/)
    const ps = names(readFileSync('src-tauri/src/pospoint_watch.rs', 'utf8'), /\$notRx = '\(\?i\)\^\((.*)\)\$'/)
    expect(ps).toBe(ts)
  })
  it('запомненное имя (javaw.exe) — Pospoint, даже без «pospoint» в имени', () => {
    expect(isPospointProcess(row('javaw.exe'), 'javaw.exe')).toBe(true)
    expect(isPospointProcess(row('JAVAW.EXE'), 'javaw.exe')).toBe(true)
    expect(isPospointProcess(row('javaw.exe'), null)).toBe(false)
  })
})

describe('диагноз', () => {
  const PP: ProcRow = { pid: 8812, name: 'Pospoint.exe', status: 'Running', title: 'Pospoint' }
  const OTHER: ProcRow = { pid: 4444, name: 'nginx.exe', status: 'Running', title: '' }
  const L = (addr: string, port: number, pid: number): TcpListener => ({ addr, port, pid })
  // На Windows всегда что-то слушает (RPC 135): без этого снимок считается неудачным.
  const RPC = L('0.0.0.0', 135, 1052)
  const snap = (over: Partial<SystemSnapshot>): SystemSnapshot => ({
    supported: true,
    listeners: [RPC],
    processes: [PP, OTHER],
    uptimeSec: 1800,
    ...over,
  })
  const dx = (s: SystemSnapshot, knownProcess: string | null = null) =>
    diagnosePospoint(s, { port: 6461, knownProcess, now: 1_000 })

  it('не Windows / снимка нет — unknown, общий совет', () => {
    const d = dx({ supported: false, listeners: [], processes: [], uptimeSec: null, error: 'no tauri' })
    expect(d.kind).toBe('unknown')
    expect(d.action).toMatch(/Режим интеграции/)
    expect(d.error).toBe('no tauri')
  })
  it('Pospoint запущен, порт никто не слушает — приём чеков выключен', () => {
    const d = dx(snap({ listeners: [L('0.0.0.0', 135, 1052)] }))
    expect(d.kind).toBe('not-listening')
    expect(d.title).toMatch(/приём чеков выключен/)
    expect(d.action).toMatch(/выключите и включите «Режим интеграции»/)
    expect(d.pospoint).toEqual([{ pid: 8812, name: 'Pospoint.exe', title: 'Pospoint', hung: false }])
    expect(d.uptimeSec).toBe(1800)
  })
  it('Pospoint «не отвечает» и порта нет — завис', () => {
    const d = dx(snap({ processes: [{ ...PP, status: 'Not Responding' }] }))
    expect(d.kind).toBe('hung')
  })
  it('порт слушается на 127.0.0.1, а /health молчит — завис, нажимать нельзя', () => {
    const d = dx(snap({ listeners: [L('127.0.0.1', 6461, 8812)] }))
    expect(d.kind).toBe('hung')
    expect(d.portListeners).toEqual([{ addr: '127.0.0.1', port: 6461, pid: 8812, name: 'Pospoint.exe' }])
  })
  it('порт слушается только на сетевом адресе — выключен «Использовать локальный адрес»', () => {
    const d = dx(snap({ listeners: [L('192.168.0.7', 6461, 8812)] }))
    expect(d.kind).toBe('other-address')
    expect(d.action).toMatch(/Использовать локальный адрес/)
  })
  it('порт держит другая программа — занят (с её именем)', () => {
    const d = dx(snap({ listeners: [L('0.0.0.0', 6461, 4444)] }))
    expect(d.kind).toBe('port-busy')
    expect(d.title).toMatch(/nginx\.exe/)
  })
  it('Pospoint не опознан, порт слушает неизвестная программа — считаем её Pospoint (завис)', () => {
    const d = dx(snap({ processes: [OTHER], listeners: [L('127.0.0.1', 6461, 4444)] }))
    expect(d.kind).toBe('hung')
  })
  it('Pospoint знаем по прошлым дням, его нет — закрыт', () => {
    const d = dx(snap({ processes: [OTHER] }), 'Pospoint.exe')
    expect(d.kind).toBe('not-running')
    expect(d.title).toMatch(/закрыта/)
  })
  it('Pospoint не знаем и не нашли — не утверждаем «закрыт»', () => {
    const d = dx(snap({ processes: [OTHER] }))
    expect(d.kind).toBe('unknown')
  })
  it('netstat не сработал (ни одного слушающего порта) — unknown, а не «приём выключен»', () => {
    expect(dx(snap({ listeners: [] })).kind).toBe('unknown')
  })
  it('tasklist не сработал — не утверждаем «закрыт» и «порт занят»', () => {
    expect(dx(snap({ processes: [] }), 'Pospoint.exe').kind).toBe('unknown')
    // Pospoint сам держит порт, а список программ пуст — не «занят другой программой».
    expect(dx(snap({ processes: [], listeners: [RPC, L('127.0.0.1', 6461, 8812)] }), 'Pospoint.exe').kind).toBe('hung')
  })
  it('вкладка браузера «Pospoint …» не делает Pospoint запущенным', () => {
    const chrome: ProcRow = { pid: 700, name: 'chrome.exe', status: 'Running', title: 'Pospoint ERP API — Google Chrome' }
    const d = dx(snap({ processes: [chrome] }), 'Pospoint.exe')
    expect(d.kind).toBe('not-running')
    expect(d.pospoint).toEqual([])
  })
})

describe('подсказка кассиру зависит от версии Pospoint', () => {
  it('старая — «Режим интеграции», новая — «Автоввод данных чека»', () => {
    expect(diagnosisTexts('unknown').action).toMatch(/Режим интеграции/)
    setPospointNewScheme(true)
    try {
      for (const kind of ['not-running', 'not-listening', 'unknown'] as const) {
        expect(diagnosisTexts(kind).action).toMatch(/Автоввод данных чека/)
        expect(diagnosisTexts(kind).action).not.toMatch(/Режим интеграции/)
      }
    } finally {
      setPospointNewScheme(false)
    }
  })
})

describe('последний диагноз', () => {
  beforeEach(() => setLastPospointDiagnosis(null))
  it('свежий — отдаём, старше 15 минут — нет', () => {
    const d = diagnosePospoint(
      {
        supported: true,
        listeners: [{ addr: '0.0.0.0', port: 135, pid: 4 }],
        processes: [{ pid: 1, name: 'Pospoint.exe', status: '', title: '' }],
        uptimeSec: 1,
      },
      { port: 6461, knownProcess: null, now: 1_000_000 },
    )
    setLastPospointDiagnosis(d)
    expect(getLastPospointDiagnosis(15 * 60_000, 1_000_000 + 60_000)?.kind).toBe('not-listening')
    expect(getLastPospointDiagnosis(15 * 60_000, 1_000_000 + 16 * 60_000)).toBeNull()
  })
})

describe('вызовы Rust', () => {
  beforeEach(() => {
    H.invoke = null
  })
  it('снимок: разбирает ответ команды', async () => {
    H.invoke = async (cmd) => {
      expect(cmd).toBe('pospoint_probe_raw')
      return { supported: true, netstat: NETSTAT_EN, tasklist: TASKLIST_V, uptime_sec: 7200, error: null }
    }
    const s = await takeSystemSnapshot()
    expect(s.supported).toBe(true)
    expect(s.listeners).toHaveLength(5)
    expect(s.processes).toHaveLength(6)
    expect(s.uptimeSec).toBe(7200)
  })
  it('снимок: не Tauri — supported=false, без исключения', async () => {
    const s = await takeSystemSnapshot()
    expect(s).toMatchObject({ supported: false, listeners: [], processes: [] })
    expect(s.error).toMatch(/no tauri/)
  })
  it('UI: номера процессов чистим, ответ PowerShell приводим к строгому виду', async () => {
    let args: any = null
    H.invoke = async (cmd, a) => {
      expect(cmd).toBe('pospoint_ui')
      args = a
      // PowerShell мог отдать одиночный объект вместо массива.
      return JSON.stringify({
        ok: true,
        windows: { pid: 8812, title: 'Pospoint', process: 'Pospoint' },
        candidates: { name: 'Режим интеграции', pattern: 'toggle', state: 'on', enabled: true },
        action: 'none',
      })
    }
    const r = await pospointUi('find', [8812, 8812, -1, 1.5, 0], 6461)
    expect(args).toEqual({ pids: [8812], mode: 'find', port: 6461, target: null })
    expect(r.ok).toBe(true)
    expect(r.windows).toEqual([{ pid: 8812, title: 'Pospoint', process: 'Pospoint' }])
    expect(r.candidates).toHaveLength(1)
    expect(r.candidates[0]).toMatchObject({ name: 'Режим интеграции', pattern: 'toggle', state: 'on', enabled: true })
    expect(r.sample).toEqual([])
  })
  it('UI: ошибка команды или битый JSON — ok=false с причиной', async () => {
    H.invoke = async () => {
      throw new Error('unsupported: not windows')
    }
    expect(await pospointUi('on', [1], 6461)).toMatchObject({ ok: false, mode: 'on', action: 'none', error: 'unsupported: not windows' })
    H.invoke = async () => 'не json'
    expect((await pospointUi('find', [1], 6461)).ok).toBe(false)
  })
  it('UI: последующие нажатия — с описанием найденного элемента', async () => {
    let args: any = null
    H.invoke = async (_c, a) => {
      args = a
      return JSON.stringify({ ok: true, action: 'toggled-on' })
    }
    await pospointUi('on', [8812], 6461, { name: 'Режим интеграции', aid: 'int', type: 'ControlType.CheckBox' })
    expect(args.target).toEqual({ name: 'Режим интеграции', aid: 'int', type: 'ControlType.CheckBox' })
  })
  it('UI: незнакомые значения не проходят', () => {
    const r = normalizeUiResult({ ok: 'yes', candidates: [{ pattern: 'rm -rf', state: 'maybe' }] }, 'find')
    expect(r.ok).toBe(false)
    expect(r.candidates[0]).toMatchObject({ pattern: 'none', state: null })
  })
})

describe('журнал: без лишнего', () => {
  it('ключ кассы (40 hex, даже обрезанный), длинные числа — вымараны', () => {
    const key = '41192fcccd93a9097843057e60e1da1904798f9f'
    expect(redactForLog(`Ключ: ${key}`)).toBe('Ключ: [hex]')
    expect(redactForLog(`Ключ: ${key.slice(0, 20)}`)).toBe('Ключ: [hex]')
    expect(redactForLog('ИНН 305123456, тел 998901234567')).toBe('ИНН [n], тел [n]')
    expect(redactForLog('Режим интеграции')).toBe('Режим интеграции')
  })
  it('образец кнопок окна — без имён (там могут быть товары и имя кассира)', () => {
    const el = (name: string, pattern: 'toggle' | 'invoke' | 'none' = 'invoke') => ({
      name,
      help: '',
      type: 'ControlType.Button',
      aid: '',
      enabled: true,
      offscreen: false,
      pattern,
      state: null,
    })
    const r = uiResultForLog({
      ok: true,
      mode: 'find',
      windows: [{ pid: 1, title: 'Pospoint — кассир Иванов, ключ 41192fcccd93a9097843057e60e1da19', process: 'Pospoint' }],
      candidates: [],
      sample: [el('Болгарка Makita 9558'), el('Иванов Иван')],
      action: 'none',
    })!
    const text = JSON.stringify(r)
    expect(text).not.toMatch(/Болгарка|Иванов Иван|41192f/)
    expect((r.sample as any[])[0]).toMatchObject({ type: 'ControlType.Button', nameLen: 20 })
    expect((r.windows as any[])[0].title).not.toMatch(/41192f/)
  })
  it('найденный переключатель — с именем (это и нужно для разбора)', () => {
    const r = uiResultForLog({
      ok: true,
      mode: 'find',
      windows: [],
      candidates: [{ name: 'Режим интеграции', help: '', type: 'ControlType.CheckBox', aid: '', enabled: true, offscreen: false, pattern: 'toggle', state: 'on' }],
      sample: [],
      action: 'none',
    })!
    expect((r.candidates as any[])[0]).toMatchObject({ name: 'Режим интеграции', pattern: 'toggle', state: 'on' })
    expect(r.sample).toBeUndefined()
  })
})
