/**
 * Самопочинка «Режима интеграции»: что касса нажимает — и, главное, когда
 * не нажимает ничего и как не оставляет режим выключенным.
 */
import { describe, expect, it } from 'vitest'
import { BOOT_GRACE_SEC, diagnoseAndHeal, type HealDeps } from '../pospoint-heal'
import type { ProcRow, SystemSnapshot, UiElement, UiMode, UiResult, UiTargetRef } from '../pospoint-probe'

const PP: ProcRow = { pid: 8812, name: 'Pospoint.exe', status: 'Running', title: 'Pospoint' }
/** На Windows всегда что-то слушает (RPC 135). */
const RPC = { addr: '0.0.0.0', port: 135, pid: 1052 }

interface World {
  /** Слушает ли Pospoint порт 6461 (сервер интеграции поднят). */
  listening: boolean
  /** Слушает, но не отвечает (завис) — /health молчит. */
  hung: boolean
  /** Переключатель: с состоянием (toggle) или кнопка (invoke). */
  pattern: 'toggle' | 'invoke' | 'none'
  /** Положение переключателя. */
  switchOn: boolean
  /** Включение из «выкл» поднимает сервер (иначе — «включён, а не слушает»). */
  onStartsServer: boolean
  candidates: number
  windows: number
  enabled: boolean
  supported: boolean
  /** netstat не сработал: ни одного слушающего порта. */
  netstatFails: boolean
  uptimeSec: number
  processes: ProcRow[]
  /** Рядом с переключателем — подпись «Режим интеграции» (текст, нажать нельзя). */
  labelToo: boolean
  /** Сколько снимков подряд отдать «не слушает», прежде чем поднять порт самому (кассир включил). */
  upByItselfAfterSnapshots: number | null
  /** Ответы UI, которые сломать (ok=false). */
  failModes: UiMode[]
  /** Сколько первых действий такого режима «прошли», но элемент не нашёлся (ok, action none). */
  vanish: Partial<Record<UiMode, number>>
  /** «Выкл» видит, что порт уже слушается (кассир включил в последний момент). */
  offSeesListening: boolean
  calls: UiMode[]
  targets: Array<UiTargetRef | null | undefined>
  snapshots: number
  sleeps: number[]
  acting: number
}

function world(over: Partial<World> = {}): World {
  return {
    listening: false,
    hung: false,
    pattern: 'toggle',
    switchOn: true,
    onStartsServer: true,
    candidates: 1,
    windows: 1,
    enabled: true,
    supported: true,
    netstatFails: false,
    uptimeSec: 600,
    processes: [PP],
    labelToo: false,
    upByItselfAfterSnapshots: null,
    failModes: [],
    vanish: {},
    offSeesListening: false,
    calls: [],
    targets: [],
    snapshots: 0,
    sleeps: [],
    acting: 0,
    ...over,
  }
}

function deps(w: World): HealDeps {
  const element = (): UiElement => ({
    name: 'Режим интеграции',
    help: '',
    type: w.pattern === 'toggle' ? 'ControlType.CheckBox' : 'ControlType.Button',
    aid: '',
    enabled: w.enabled,
    offscreen: false,
    pattern: w.pattern,
    state: w.pattern === 'toggle' ? (w.switchOn ? 'on' : 'off') : null,
  })
  const result = (mode: UiMode, action: string, after = false): UiResult => ({
    ok: !w.failModes.includes(mode),
    mode,
    windows: Array.from({ length: w.windows }, (_, i) => ({ pid: 8812 + i, title: 'Pospoint', process: 'Pospoint' })),
    candidates: [
      ...(w.labelToo ? [{ ...element(), type: 'ControlType.Text', pattern: 'none' as const, state: null }] : []),
      ...Array.from({ length: w.candidates }, element),
    ],
    sample: w.candidates === 1 ? [] : [element()],
    action,
    ...(after ? { after: element() } : {}),
  })
  // Сервер поднимается только при включении из «выкл»; «уже включён» его не будит.
  const setSwitch = (on: boolean) => {
    const was = w.switchOn
    w.switchOn = on
    if (!on) w.listening = false
    else if (!was) w.listening = w.onStartsServer
  }
  return {
    port: 6461,
    knownProcess: null,
    snapshot: async () => {
      w.snapshots++
      if (w.upByItselfAfterSnapshots != null && w.snapshots > w.upByItselfAfterSnapshots) w.listening = true
      return {
        supported: w.supported,
        listeners: w.netstatFails ? [] : [RPC, ...(w.listening ? [{ addr: '127.0.0.1', port: 6461, pid: 8812 }] : [])],
        processes: w.processes,
        uptimeSec: w.uptimeSec,
      } satisfies SystemSnapshot
    },
    ui: async (mode, _pids, target) => {
      w.calls.push(mode)
      w.targets.push(target)
      if (w.failModes.includes(mode)) return { ...result(mode, 'none'), error: 'UIA: element not available' }
      if (mode !== 'find' && (w.vanish[mode] ?? 0) > 0) {
        w.vanish[mode]!--
        return result(mode, 'none') // элемент пропал/перерисовался: ok, но ничего не нажато
      }
      if (mode === 'find') return result(mode, 'none')
      if ((mode === 'off' || mode === 'invoke') && (w.offSeesListening || w.listening)) return result(mode, 'port-listening')
      if (mode === 'on') {
        const was = w.switchOn
        setSwitch(true)
        return result(mode, was ? 'already-on' : 'toggled-on', true)
      }
      if (mode === 'off') {
        const was = w.switchOn
        setSwitch(false)
        return result(mode, was ? 'toggled-off' : 'already-off', true)
      }
      // invoke — кнопка переключает
      setSwitch(!w.switchOn)
      return result(mode, 'invoked')
    },
    health: async () => w.listening && !w.hung,
    sleep: async (ms) => {
      w.sleeps.push(ms)
    },
    onActing: () => {
      w.acting++
    },
    now: () => 1_000,
  }
}

const heal = (w: World, allowUi = true) => diagnoseAndHeal(deps(w), { allowUi })

describe('самопочинка «Режима интеграции»', () => {
  it('переключатель «вкл», а сервер не поднялся (Хазрати 17.11) — выкл, пауза, вкл, сверка', async () => {
    const w = world({ switchOn: true })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'off', 'on', 'find'])
    expect(r).toMatchObject({ attempted: true, healed: true, leftUnsure: false })
    expect(r.diagnosis.kind).toBe('not-listening')
    expect(w.sleeps[0]).toBe(2_000) // пауза между выкл и вкл
    expect(w.acting).toBe(1)
  })

  it('все нажатия — только по найденному элементу (имя, id, тип)', async () => {
    const w = world({ switchOn: true })
    await heal(w)
    const target = { name: 'Режим интеграции', aid: '', type: 'ControlType.CheckBox' }
    expect(w.targets).toEqual([undefined, target, target, undefined])
  })

  it('после входа по паролю режим выключен — просто включить', async () => {
    const w = world({ switchOn: false })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'on', 'find'])
    expect(r).toMatchObject({ attempted: true, healed: true })
  })

  it('после «выкл» переключатель на миг пропал — «вкл» повторяем, пока не включится (не оставляем выключенным)', async () => {
    const w = world({ switchOn: true, vanish: { on: 2 } })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'off', 'on', 'on', 'on', 'find'])
    expect(r).toMatchObject({ attempted: true, healed: true, leftUnsure: false })
    expect(w.switchOn).toBe(true)
  })

  it('«вкл» так и не прошло — честно «не уверены», режим мог остаться выключенным', async () => {
    const w = world({ switchOn: true, vanish: { on: 99 } })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'off', 'on', 'on', 'on', 'on', 'on'])
    expect(r).toMatchObject({ attempted: true, healed: false, leftUnsure: true })
  })

  it('«выкл» ответило ошибкой — всё равно «вкл»: режим не остаётся выключенным', async () => {
    const w = world({ switchOn: true, failModes: ['off'] })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'off', 'on', 'find'])
    expect(r).toMatchObject({ healed: false, leftUnsure: false })
    expect(w.switchOn).toBe(true)
  })

  it('перед «выкл» порт уже слушается (кассир включил в последний момент) — не выключаем', async () => {
    const w = world({ switchOn: true, offSeesListening: true })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'off'])
    expect(r.attempted).toBe(false)
    expect(w.switchOn).toBe(true)
  })

  it('кнопка без состояния: первое нажатие выключило — нажать ещё раз', async () => {
    const w = world({ pattern: 'invoke', switchOn: true })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'invoke', 'invoke'])
    expect(r).toMatchObject({ attempted: true, healed: true })
  })

  it('кнопка без состояния: первого нажатия хватило — второго нет', async () => {
    const w = world({ pattern: 'invoke', switchOn: false })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'invoke'])
    expect(r).toMatchObject({ attempted: true, healed: true })
  })

  it('кнопка: первое нажатие не прошло (элемент пропал) — второе не делаем, ничего не меняли', async () => {
    const w = world({ pattern: 'invoke', switchOn: true, vanish: { invoke: 1 } })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'invoke'])
    expect(r).toMatchObject({ attempted: false, healed: false })
    expect(w.switchOn).toBe(true)
  })

  it('кнопка: второе нажатие сначала не прошло — повторяем, иначе режим останется выключенным', async () => {
    // 1-е нажатие выключило; 2-е «пропало» один раз; 3-е включило.
    const w = world({ pattern: 'invoke', switchOn: true })
    const d = deps(w)
    let invokes = 0
    const ui = d.ui
    d.ui = async (mode, pids, target) => {
      if (mode === 'invoke' && ++invokes === 2) {
        w.calls.push(mode)
        return { ok: true, mode, windows: [{ pid: 8812, title: 'Pospoint', process: 'Pospoint' }], candidates: [], sample: [], action: 'none' }
      }
      return ui(mode, pids, target)
    }
    const r = await diagnoseAndHeal(d, { allowUi: true })
    expect(w.calls).toEqual(['find', 'invoke', 'invoke', 'invoke'])
    expect(r).toMatchObject({ attempted: true, healed: true })
  })

  it('порт слушается (Pospoint завис) — ничего не нажимаем: может идти чек', async () => {
    const w = world({ listening: true, hung: true })
    const r = await heal(w)
    expect(w.calls).toEqual([])
    expect(r).toMatchObject({ attempted: false, healed: false })
    expect(r.diagnosis.kind).toBe('hung')
  })

  it('netstat не сработал — порт мог слушаться: ничего не нажимаем', async () => {
    const w = world({ netstatFails: true, listening: true })
    const r = await heal(w)
    expect(w.calls).toEqual([])
    expect(r.attempted).toBe(false)
    expect(r.diagnosis.kind).toBe('unknown')
  })

  it('netstat отказал посреди починки — останавливаемся до «выкл»', async () => {
    const w = world({ switchOn: true })
    const d = deps(w)
    const snapshot = d.snapshot
    let n = 0
    d.snapshot = async () => {
      const s = await snapshot()
      return ++n >= 2 ? { ...s, listeners: [] } : s
    }
    const r = await diagnoseAndHeal(d, { allowUi: true })
    expect(w.calls).toEqual(['find'])
    expect(r.attempted).toBe(false)
  })

  it('компьютер только что включён — Pospoint ещё поднимается, не трогаем', async () => {
    const w = world({ uptimeSec: BOOT_GRACE_SEC - 1 })
    const r = await heal(w)
    expect(w.calls).toEqual([])
    expect(r.steps.join('\n')).toMatch(/ждём/)
  })

  it('самопочинка выключена — только диагноз', async () => {
    const w = world()
    const r = await heal(w, false)
    expect(w.calls).toEqual([])
    expect(r).toMatchObject({ attempted: false, healed: false })
    expect(r.diagnosis.kind).toBe('not-listening')
  })

  it('Pospoint обновляется (идёт установщик) — ничего не нажимаем', async () => {
    const setup = (name: string): ProcRow => ({ pid: 9001, name, status: 'Running', title: 'Pospoint — установка' })
    for (const processes of [[setup('PosPointSetup.exe')], [PP, setup('PosPointSetup.tmp')]]) {
      const w = world({ processes })
      const r = await heal(w)
      expect(r.diagnosis.kind).toBe('updating')
      expect(w.calls).toEqual([])
      expect(r.attempted).toBe(false)
    }
  })

  it('не Windows — ничего', async () => {
    const w = world({ supported: false })
    const r = await heal(w)
    expect(w.calls).toEqual([])
    expect(r.diagnosis.kind).toBe('unknown')
  })

  it('переключатель не найден — ничего не нажимаем, образец окна — для разбора', async () => {
    const w = world({ candidates: 0 })
    const r = await heal(w)
    expect(w.calls).toEqual(['find'])
    expect(r.attempted).toBe(false)
    expect(w.acting).toBe(0) // «касса сама включает» не показываем — нечего нажать
    expect(r.ui?.candidates).toEqual([])
  })

  it('подходящих элементов два — не угадываем', async () => {
    const w = world({ candidates: 2 })
    const r = await heal(w)
    expect(w.calls).toEqual(['find'])
    expect(r.attempted).toBe(false)
  })

  it('подпись «Режим интеграции» рядом с переключателем — нажимаем переключатель', async () => {
    const w = world({ switchOn: false, labelToo: true })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'on', 'find'])
    expect(r).toMatchObject({ attempted: true, healed: true })
  })

  it('нашлась только подпись (нажать нечего) — ничего не делаем', async () => {
    const w = world({ candidates: 0, labelToo: true })
    const r = await heal(w)
    expect(w.calls).toEqual(['find'])
    expect(r.attempted).toBe(false)
  })

  it('элемент недоступен (серый) — не нажимаем', async () => {
    const w = world({ enabled: false })
    const r = await heal(w)
    expect(w.calls).toEqual(['find'])
    expect(r.attempted).toBe(false)
  })

  it('окна Pospoint нет — нажимать некуда', async () => {
    const w = world({ windows: 0, processes: [{ pid: 4, name: 'System', status: '', title: '' }] })
    const r = await heal(w)
    expect(w.calls).toEqual(['find'])
    expect(r.attempted).toBe(false)
    expect(r.diagnosis.kind).toBe('unknown') // имени программы не знаем — «закрыта» не утверждаем
  })

  it('программа не опознана по имени, но окно Pospoint есть — «открыт, приём выключен», чиним', async () => {
    const w = world({ processes: [{ pid: 8812, name: 'app.exe', status: 'Running', title: '' }] })
    const r = await heal(w)
    expect(r.diagnosis.kind).toBe('not-listening')
    expect(r).toMatchObject({ attempted: true, healed: true })
  })

  it('кассир включил сам, пока мы смотрели, — не выключаем', async () => {
    // 1-й снимок — «не слушает» (диагноз), перед «выкл» — уже слушает.
    const w = world({ switchOn: true, upByItselfAfterSnapshots: 1 })
    const r = await heal(w)
    expect(w.calls).toEqual(['find'])
    expect(r.attempted).toBe(false)
    expect(r.healed).toBe(true)
    expect(r.steps.join('\n')).toMatch(/поднялся сам/)
  })

  it('кнопка: после первого нажатия порт поднялся сам — второй раз не нажимаем', async () => {
    const w = world({ pattern: 'invoke', switchOn: true, upByItselfAfterSnapshots: 2 })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'invoke'])
    expect(r.healed).toBe(true)
  })

  it('включили, а сервер так и не поднялся — честно «не вышло», режим оставили включённым', async () => {
    const w = world({ switchOn: true, onStartsServer: false })
    const r = await heal(w)
    expect(w.calls).toEqual(['find', 'off', 'on', 'find'])
    expect(r).toMatchObject({ attempted: true, healed: false })
    expect(w.switchOn).toBe(true)
  })

  it('поиск окна не удался (ошибка UI Automation) — ничего не нажимаем', async () => {
    const w = world({ failModes: ['find'] })
    const r = await heal(w)
    expect(w.calls).toEqual(['find'])
    expect(r.attempted).toBe(false)
    expect(r.steps.join('\n')).toMatch(/error=UIA/)
  })
})
