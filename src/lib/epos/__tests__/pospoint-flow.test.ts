/**
 * Pospoint: полный путь чека и возврата.
 *
 * Настоящие fiscalize()/processRefund() и фоновая проверка против поддельной
 * кассы Pospoint (fetch по протоколу из документации: очередь «по одному»,
 * 14824 на повтор номера, пустой {} на поиск, ошибки массивом). Склад и БД —
 * в памяти. Главное, что проверяем: при любом исходе в ОФД уходит не больше
 * одного чека на документ, а у нас сохраняется ровно то, что ушло.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SettingKey } from '@/lib/db/types'

const H = vi.hoisted(() => ({
  /** Команды Rust (Tauri invoke): снимок системы и UI Automation. null — «не Windows». */
  invoke: null as null | ((cmd: string, args?: any) => Promise<any>),
  settings: new Map<string, string>(),
  logs: [] as Array<{ level: string; source: string; message: string; details?: any }>,
  fr: [] as any[],
  refunds: [] as any[],
  matches: [] as any[],
  ms: [] as any[],
  esf: [] as any[],
  pending: [] as any[],
  prints: [] as any[],
  inv: {
    calls: [] as Array<{ op: string; args: any }>,
    stock: new Map<number, { received: number; consumed: number; reserved: number }>(),
    /** Сколько раз сервер остатков не ответит на резерв. */
    failReserve: 0,
    resv: new Map<string, { inv_item_id: number; quantity: number; status: string; ms: string }>(),
    seq: 1,
    unconsumed: new Set<string>(),
    /** Сколько следующих release уронить (сеть). */
    failRelease: 0,
  },
  fetch: null as null | ((url: string, init?: any) => Promise<any>),
  /** Сколько следующих записей fiscal_receipts уронить (сбой БД). */
  failInserts: 0,
}))

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (u: string, i?: any) => H.fetch!(u, i) }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: any) => (H.invoke ? H.invoke(cmd, args) : Promise.reject(new Error('no tauri'))),
}))
vi.mock('@/lib/log', () => {
  const mk = (level: string) => async (source: string, message: string, details?: unknown) => {
    H.logs.push({ level, source, message, details })
  }
  return { log: { info: mk('info'), warn: mk('warn'), error: mk('error'), debug: mk('debug') } }
})
vi.mock('@/lib/printer', () => ({
  formatPrintDate: (s: string) => s,
  formatQtyForPrint: (q: number) => String(q / 1000),
  formatTiyinForPrint: (t: number) => (t / 100).toFixed(2),
  printFiscalReceipt: async (_p: string, data: any) => {
    H.prints.push(data)
    return H.prints.length
  },
}))
vi.mock('@/lib/inventory', () => {
  const client = {
    listItems: async () => ({
      items: [...H.inv.stock.entries()].map(([id, s]) => ({
        id,
        qty_received: s.received,
        qty_consumed: s.consumed,
        qty_reserved: s.reserved,
      })),
    }),
    reserve: async ({ ms_receipt_id, items, ttl_seconds }: any) => {
      H.inv.calls.push({ op: 'reserve', args: { ms_receipt_id, items, ttl_seconds } })
      if (H.inv.failReserve > 0) {
        H.inv.failReserve--
        throw new Error('error sending request')
      }
      // Как сервер: есть активный резерв по документу — «повтор» одним id.
      const active = [...H.inv.resv.entries()].find(([, r]) => r.ms === ms_receipt_id && r.status === 'active')
      if (active) return { ok: true, idempotent_replay: true, reservation_id: active[0], expires_at: '' }
      const reservations = items.map((it: any) => {
        const id = `res-${H.inv.seq++}`
        H.inv.stock.get(it.inv_item_id)!.reserved += it.quantity
        H.inv.resv.set(id, { inv_item_id: it.inv_item_id, quantity: it.quantity, status: 'active', ms: ms_receipt_id })
        return { reservation_id: id, inv_item_id: it.inv_item_id, quantity: it.quantity, expires_at: '' }
      })
      return { ok: true, reservations, items: [] }
    },
    confirm: async ({ reservation_ids, fiscal_sign }: any) => {
      H.inv.calls.push({ op: 'confirm', args: { reservation_ids, fiscal_sign } })
      for (const id of ([] as string[]).concat(reservation_ids)) {
        const r = H.inv.resv.get(id)!
        if (r.status === 'released') return { ok: false, code: 'ALREADY_RELEASED' }
        if (r.status === 'active') {
          const s = H.inv.stock.get(r.inv_item_id)!
          s.reserved -= r.quantity
          s.consumed += r.quantity
          r.status = 'confirmed'
        }
      }
      return { ok: true, items: [] }
    },
    release: async ({ reservation_ids, reason }: any) => {
      H.inv.calls.push({ op: 'release', args: { reservation_ids, reason } })
      if (H.inv.failRelease > 0) {
        H.inv.failRelease--
        throw new Error('network error')
      }
      for (const id of reservation_ids) {
        const r = H.inv.resv.get(id)!
        if (r.status === 'active') {
          H.inv.stock.get(r.inv_item_id)!.reserved -= r.quantity
          r.status = 'released'
        }
      }
      return { ok: true }
    },
    unconsume: async ({ items, refund_fiscal_sign, idempotency_key }: any) => {
      H.inv.calls.push({ op: 'unconsume', args: { items, refund_fiscal_sign, idempotency_key } })
      if (H.inv.unconsumed.has(refund_fiscal_sign)) return { ok: true, idempotent_replay: true }
      H.inv.unconsumed.add(refund_fiscal_sign)
      for (const it of items) H.inv.stock.get(it.inv_item_id)!.consumed -= it.quantity
      return { ok: true }
    },
  }
  return {
    applyItemsUpdate: async () => {},
    deletePendingByReservations: async () => {},
    getInventoryClient: async () => client,
    loadInventoryConfig: async () => ({ serverUrl: 'https://inv.test', apiKey: 'k', shopSlug: 's' }),
    markFiscalOk: async () => {},
    recordReserved: async () => {},
  }
})
vi.mock('@/lib/db', async () => {
  const types = await vi.importActual<any>('@/lib/db/types')
  const nowSec = () => Math.floor(Date.now() / 1000)
  return {
    SettingKey: types.SettingKey,
    now: nowSec,
    getSetting: async (k: string) => H.settings.get(k) ?? null,
    setSetting: async (k: string, v: string) => {
      H.settings.set(k, v)
    },
    listEsfItems: async (o: any) => H.esf.slice(0, o?.limit ?? 5000),
    upsertMsReceipt: async (r: any) => {
      let row = H.ms.find((m) => m.ms_id === r.ms_id)
      if (!row) {
        row = { id: H.ms.length + 1, ...r, status: 'pending' }
        H.ms.push(row)
      }
      return row.id
    },
    getMsReceipt: async (id: number) => H.ms.find((m) => m.id === id) ?? null,
    setMsReceiptStatus: async (id: number, status: string) => {
      const m = H.ms.find((x) => x.id === id)
      if (m) m.status = status
    },
    createMatch: async (m: any) => {
      const id = H.matches.length + 1
      H.matches.push({ id, ...m })
      return id
    },
    getFiscalReceiptByMsId: async (msId: number) => H.fr.find((f) => f.ms_receipt_id === msId) ?? null,
    getFiscalReceiptBySign: async (sign: string) => H.fr.find((f) => f.fiscal_sign === sign) ?? null,
    insertFiscalReceipt: async (row: any) => {
      if (H.failInserts > 0) {
        H.failInserts--
        throw new Error('database is locked')
      }
      if (H.fr.some((f) => f.fiscal_sign === row.fiscal_sign)) {
        throw new Error('UNIQUE constraint failed: fiscal_receipts.fiscal_sign')
      }
      const id = H.fr.length + 1
      H.fr.push({ id, ...row, fiscalized_at: nowSec() })
      return id
    },
    listRefundsByOriginalFiscalId: async (id: number) => H.refunds.filter((r) => r.original_fiscal_id === id),
    getRefundByOriginalFiscalId: async (id: number) => H.refunds.find((r) => r.original_fiscal_id === id) ?? null,
    insertFiscalRefund: async (row: any) => {
      if (H.refunds.some((f) => f.fiscal_sign === row.fiscal_sign)) {
        throw new Error('UNIQUE constraint failed: fiscal_refunds.fiscal_sign')
      }
      const id = H.refunds.length + 1
      H.refunds.push({ id, ...row, refunded_at: nowSec() })
      return id
    },
    getDb: async () => ({
      select: async (sql: string, params: any[]) => {
        if (/FROM fiscal_receipts WHERE id = \$1/.test(sql)) return H.fr.filter((f) => f.id === params[0])
        // Поиск проданного и возвращённого кода маркировки (marking-check.ts).
        if (/FROM fiscal_receipts WHERE instr/.test(sql)) return H.fr.filter((f) => f.request_json.includes(params[0]))
        if (/FROM fiscal_refunds WHERE instr/.test(sql)) return H.refunds.filter((f) => f.request_json.includes(params[0]))
        if (/FROM match_items mi/.test(sql)) {
          const m = H.matches.find((x) => x.id === params[0])
          return (m?.items ?? []).map((mi: any) => ({
            esf_item_id: mi.esf_item_id,
            quantity: mi.quantity,
            server_item_id: H.esf.find((e) => e.id === mi.esf_item_id)?.server_item_id ?? null,
          }))
        }
        throw new Error('unexpected select: ' + sql)
      },
      execute: async (sql: string, params: any[]) => {
        if (/inv_pending_confirms/.test(sql)) {
          H.pending.push(params)
          return { rowsAffected: 1 }
        }
        throw new Error('unexpected execute: ' + sql)
      },
    }),
  }
})

// ── Поддельная касса Pospoint ───────────────────────────────────────────────

const TEST_KEY = '41192fcccd93a9097843057e60e1da1904798f9f'
const MX_A = '08467000001000000'
const MX_B = '08205000002000000'
const MX_C = '03926000003000000'

type Fault =
  | { kind: 'error'; codes: number[]; commit?: boolean }
  | { kind: 'hang' }
  | { kind: 'commit-hang' }
  | { kind: 'commit-reset' }
  | { kind: 'refused' }
  | { kind: 'slow'; ms: number }
  | { kind: 'result'; result: unknown; commit?: boolean }
  /** ФМ подписал чек (счётчики смены сдвинулись), а номер документа Pospoint не записал; ответа нет. */
  | { kind: 'phantom' }

interface TillReceipt {
  id: number
  kind: 'sale' | 'refund'
  payCheckNumber: string
  params: any
  answer: any
  shift: number
  refundOf?: number
}

/**
 * Что делает кассир с предчеком в окне Pospoint (схема «Автоввод»):
 * оформляет (может поменять оплату или сумму), отменяет — касса отвечает
 * ошибкой, — или ничего не делает.
 */
type Cashier =
  | { do: 'pay'; afterMs: number; cash?: number; card?: number }
  | { do: 'fail'; afterMs: number; codes: number[]; message?: string }
  | { do: 'nothing' }

/**
 * Что делает кассир с предчеком sendPreReceipt: оформляет (может поменять
 * строки и оплату), отклоняет, откладывает в «Предчеки» или не трогает.
 */
type PreCashier =
  | { do: 'issue'; afterMs: number; items?: (items: any[]) => any[]; payments?: Array<{ type: string; amount: number }> }
  | { do: 'reject'; afterMs: number }
  | { do: 'postpone'; afterMs: number }
  | { do: 'nothing' }

interface PreDoc {
  method: 'sendPreReceipt' | 'sendRefundPreReceipt'
  params: any
  /** Строки, как их видит кассир (у возврата — строки продажи). */
  items: any[]
  saleId?: number
  status: 'WAITING' | 'ISSUED' | 'REJECTED'
  result?: any
}

class FakePospoint {
  /**
   * 'old' — пробивает сам; 'redirect' — старые методы открывают предчек, чек
   * оформляет кассир, признака в ответе нет; 'pre' — работают только методы
   * предчеков; 'reject' — нет ни тех, ни других.
   */
  scheme: 'old' | 'redirect' | 'pre' | 'reject' = 'old'
  preCashier: PreCashier = { do: 'issue', afterMs: 40_000 }
  pre = new Map<string, PreDoc>()
  cashier: Cashier = { do: 'pay', afterMs: 40_000 }
  /** Предчеки, открытые в окне Pospoint. */
  drafts: any[] = []
  /** Сколько раз спросили схему — и чем ответить вместо обычного ответа. */
  schemeProbes = 0
  schemeFaults: Array<{ codes: number[] } | 'hang'> = []
  shiftOpenedAt = 0
  key = 'REAL-KEY'
  nextId = 500
  receipts: TillReceipt[] = []
  shiftOpen = false
  shiftNo = 1
  unsent = 0
  ofdDown = false
  ofdNoProgress = false
  fmUnsentBlock = false
  fmNeedsSync = false
  fmConnected = true
  /**
   * Как настоящий ФМ: чек, пришедший при закрытой смене, Pospoint открывает
   * смену и отправляет в ту же секунду — ФМ отвергает его с 36888, смена
   * остаётся открытой и пустой.
   */
  timePastOnAutoOpen = false
  down = false
  strictRefundValue = false
  faults: Record<string, Fault[]> = {}
  calls: Array<{ method: string; params: any; t: number; served: boolean }> = []
  notes: string[] = []
  mxik: Record<string, Array<{ code: number; nameRu: string }>> = {}
  /** ИКПУ с обязательной маркировкой. */
  marked: string[] = []
  /** Коды, которые налоговая считает действительными. */
  goodCodes: string[] = []
  private chain: Promise<void> = Promise.resolve()

  inject(method: string, ...f: Fault[]) {
    ;(this.faults[method] ??= []).push(...f)
  }
  byPay(p: string) {
    return this.receipts.find((r) => r.payCheckNumber === p)
  }
  sales() {
    return this.receipts.filter((r) => r.kind === 'sale')
  }
  refundsOf(id: number) {
    return this.receipts.filter((r) => r.kind === 'refund' && r.refundOf === id)
  }
  count(method: string) {
    return this.calls.filter((c) => c.method === method).length
  }

  fetch = (url: string, init?: any): Promise<any> => {
    const reply = (payload: unknown) => ({
      ok: true,
      status: 200,
      text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
      json: async () => payload,
    })
    if (String(url).endsWith('/health')) {
      if (this.down) return Promise.reject(new Error('error sending request for url (http://127.0.0.1:6461/pospoint)'))
      return Promise.resolve(reply({ status: 'UP' }))
    }
    if (this.down) return Promise.reject(new Error('error sending request for url (http://127.0.0.1:6461/pospoint)'))
    const body = JSON.parse(String(init.body))
    // Проверка схемы — не поиск чека: сбои поиска, заданные тестом, не для неё.
    const probe = body.params?.payCheckNumber === 'scheme-check'
    if (probe) {
      this.schemeProbes++
      const f = this.schemeFaults.shift()
      if (f && f !== 'hang') {
        return Promise.resolve(reply({ id: 1, error: f.codes.map((c) => ({ code: c, message: `E${c}` })) }))
      }
      if (f === 'hang') {
        return new Promise((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('Request cancelled'))),
        )
      }
      return Promise.resolve(
        reply(this.scheme === 'old' ? { id: 1, result: {} } : { id: 1, error: [{ code: -32601, message: 'Method not found' }] }),
      )
    }
    const fault = this.faults[body.method]?.shift()
    if (fault?.kind === 'refused') {
      this.calls.push({ method: body.method, params: body.params, t: Date.now(), served: false })
      return Promise.reject(new Error('error sending request for url (http://127.0.0.1:6461/pospoint)'))
    }
    const signal: AbortSignal | undefined = init?.signal
    // Предчек других запросов не держит: пока он открыт, статус уже отвечает.
    if (!fault && this.scheme === 'pre' && /^send(Refund)?PreReceipt$/.test(body.method)) {
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('Request cancelled')))
        void this.openPre(body).then((r) => resolve(reply(r)))
      })
    }
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void) => {
        if (!settled) {
          settled = true
          fn()
        }
      }
      signal?.addEventListener('abort', () => finish(() => reject(new Error('Request cancelled'))))
      const run = async () => {
        if (fault?.kind === 'hang') {
          this.calls.push({ method: body.method, params: body.params, t: Date.now(), served: false })
          return
        }
        if (fault?.kind === 'phantom') {
          this.calls.push({ method: body.method, params: body.params, t: Date.now(), served: false })
          this.shiftOpen = true
          const rid = ++this.nextId
          this.receipts.push({ id: rid, kind: 'sale', payCheckNumber: `phantom-${rid}`, params: body.params, answer: this.answerFor(rid), shift: this.shiftNo })
          return
        }
        if (fault?.kind === 'slow') await new Promise((r) => setTimeout(r, fault.ms))
        let payload: any
        if (!fault && this.scheme === 'redirect' && /^register(Sale|Refund)Full$/.test(body.method)) {
          const answer = await this.byCashier(body, signal)
          if (answer) finish(() => resolve(reply(answer)))
          return
        }
        if (fault?.kind === 'error') {
          if (fault.commit) this.handle(body)
          else this.calls.push({ method: body.method, params: body.params, t: Date.now(), served: false })
          payload = { id: Number(body.id), error: fault.codes.map((c) => ({ code: c, message: `E${c}` })) }
        } else if (fault?.kind === 'result') {
          if (fault.commit) this.handle(body)
          else this.calls.push({ method: body.method, params: body.params, t: Date.now(), served: false })
          payload = { id: Number(body.id), result: fault.result }
        } else {
          payload = this.handle(body)
        }
        if (fault?.kind === 'commit-hang') return
        if (fault?.kind === 'commit-reset') {
          finish(() => reject(new Error('error sending request: connection closed before message completed')))
          return
        }
        finish(() => resolve(reply(payload)))
      }
      this.chain = this.chain.then(run, run)
    })
  }

  /** Проверка предчека, окно кассира и ответ — по документации от 17.11.2026. */
  private async openPre(body: any): Promise<any> {
    const p = body.params
    this.calls.push({ method: body.method, params: p, t: Date.now(), served: true })
    const err = (code: number) => ({ id: Number(body.id), error: [{ code, message: `E${code}` }] })
    if (body.key !== this.key) return err(14800)
    if (!p.payCheckNumber) return err(14804)
    const c = this.preCashier
    const old = this.pre.get(p.payCheckNumber)
    if (old?.status === 'ISSUED') return err(14824)
    if (old?.status === 'WAITING') return err(14827)
    const doc: PreDoc = { method: body.method, params: p, items: [], status: 'WAITING' }
    const bad = body.method === 'sendPreReceipt' ? this.checkPreSale(p, doc) : this.checkPreRefund(p, doc)
    if (bad) return err(bad)
    this.pre.set(p.payCheckNumber, doc)
    if (c.do === 'nothing' || c.do === 'postpone') {
      await new Promise((r) => setTimeout(r, c.do === 'postpone' ? c.afterMs : 90_000))
      if (doc.status === 'WAITING') return err(14827)
    } else {
      await new Promise((r) => setTimeout(r, c.afterMs))
      if (c.do === 'reject') doc.status = 'REJECTED'
      else this.issue(p.payCheckNumber, c)
    }
    return doc.status === 'REJECTED' ? err(14828) : { id: Number(body.id), result: doc.result }
  }

  private checkPreSale(p: any, doc: PreDoc): number | null {
    if (p.type !== 'SALE') return 14804
    if (!p.items?.length) return 14810
    let total = 0
    for (const [i, it] of p.items.entries()) {
      for (const f of ['name', 'mxik', 'unit', 'packageCode', 'ownerType', 'amount', 'price', 'taxPercent']) {
        if (it[f] === undefined) return 14804
      }
      if (!it.sku || it.sku.length > 64) this.notes.push(`items[${i}].sku=${it.sku}`)
      const known = this.mxik[it.mxik]
      if (known && !known.some((k) => k.code === it.packageCode)) return 14825
      if (it.mkCode && ![1, Math.ceil(it.amount)].includes(it.mkCode.length)) return 14817
      if (this.marked.includes(it.mxik) && !it.mkCode?.every((c: string) => this.goodCodes.includes(c))) return 14823
      const d = this.money(`items[${i}].discount`, it.discount ?? 0)
      total += this.money(`items[${i}].price`, it.price) * it.amount - d
    }
    if (new Set(p.items.map((i: any) => i.sku)).size !== p.items.length) this.notes.push('sku повторяется')
    const paid = this.money('byCash', p.byCash) + this.money('byCard', p.byCard)
    if (Math.abs(paid - total) > 5000) return 14807
    doc.items = structuredClone(p.items)
    return null
  }

  /** Сколько по строке продажи ещё можно вернуть. */
  private left(saleId: number, line: any): number {
    const back = this.refundsOf(saleId).flatMap((r) => r.params.items)
    return line.amount - back.filter((b: any) => b.sku === line.sku && b.name === line.name).reduce((t: number, b: any) => t + b.amount, 0)
  }

  private checkPreRefund(p: any, doc: PreDoc): number | null {
    const sale = this.receipts.find(
      (r) => r.kind === 'sale' && (p.salePayCheckNumber ? r.payCheckNumber === p.salePayCheckNumber : r.id === p.saleId),
    )
    if (!sale) return 14829
    doc.saleId = sale.id
    const lines = sale.params.items as any[]
    if (p.items === undefined) {
      doc.items = lines.map((l) => ({ ...l, amount: this.left(sale.id, l), was: l.amount })).filter((l) => l.amount > 0)
      return doc.items.length ? null : 14807
    }
    if (!p.items.length) return 14810
    for (const it of p.items) {
      let found = it.sku ? lines.filter((l) => l.sku === it.sku) : []
      if (!found.length && (it.mxik || it.barcode)) {
        found = lines.filter((l) => (it.mxik && l.mxik === it.mxik) || (it.barcode && l.barcode === it.barcode))
        if (found.length > 1) found = found.filter((l) => l.name === it.name)
      } else if (!found.length) found = lines.filter((l) => l.name === it.name)
      if (!found[0]) return 14811
      if (it.amount > this.left(sale.id, found[0]) + 1e-9) return 14807
      doc.items.push({ ...found[0], amount: it.amount, was: found[0].amount })
    }
    if (p.byCash !== undefined || p.byCard !== undefined) this.notes.push('возврат предчеком: оплату передавать не нужно')
    return null
  }

  /** Кассир нажал «Оплатить» в предчеке — сразу или позже, из раздела «Предчеки». */
  issue(payCheck: string, c: { items?: (i: any[]) => any[]; payments?: Array<{ type: string; amount: number }> } = {}): void {
    const doc = this.pre.get(payCheck)!
    const p = doc.params
    const items = (c.items ? c.items(structuredClone(doc.items)) : doc.items).map((i) => {
      const discount = Math.round((i.discount ?? 0) * 100 * (i.was ? i.amount / i.was : 1)) / 100
      return { ...i, discount, sum: Math.round((i.price * i.amount - discount) * 100) / 100 }
    })
    const total = Math.round(items.reduce((t, i) => t + i.sum, 0) * 100) / 100
    const sent = [
      { type: 'CASH', amount: p.byCash ?? total },
      { type: 'CARD', amount: p.byCard ?? 0 },
    ].filter((x) => x.amount > 0)
    const payments = c.payments ?? sent
    const of = (...t: string[]) => payments.filter((x) => t.includes(x.type)).reduce((a, x) => a + x.amount, 0)
    this.openShift()
    const rid = ++this.nextId
    this.receipts.push({
      id: rid,
      kind: doc.method === 'sendPreReceipt' ? 'sale' : 'refund',
      payCheckNumber: payCheck,
      params: { ...p, items, byCash: of('CASH'), byCard: of('CARD', 'ONLINE') },
      answer: null,
      shift: this.shiftNo,
      ...(doc.saleId ? { refundOf: doc.saleId } : {}),
    })
    doc.status = 'ISSUED'
    doc.result = {
      payCheckNumber: payCheck,
      status: 'ISSUED',
      type: 'SALE',
      changed: !!(c.items || c.payments),
      items: items.map(({ sku, name, amount, price, discount, sum }) => ({ sku, name, amount, price, discount, sum })),
      payments,
      total,
    }
  }

  /** Кассир отклонил предчек в разделе «Предчеки». */
  rejectPre(payCheck: string): void {
    this.pre.get(payCheck)!.status = 'REJECTED'
  }

  /** Предчек открыт — касса занята им, пока кассир не закончит или не перестанут ждать. */
  private async byCashier(body: any, signal?: AbortSignal): Promise<any> {
    // Проверка самого запроса — как в старой схеме, до предчека.
    const c = this.cashier
    this.calls.push({ method: body.method, params: body.params, t: Date.now(), served: true })
    this.drafts.push(body)
    const stopped = new Promise<'stopped'>((r) => signal?.addEventListener('abort', () => r('stopped')))
    if (c.do === 'nothing') {
      await stopped
      return null
    }
    const done = await Promise.race([new Promise<'done'>((r) => setTimeout(() => r('done'), c.afterMs)), stopped])
    if (done === 'stopped') return null
    if (c.do === 'fail') {
      this.drafts = this.drafts.filter((d) => d !== body)
      return { id: Number(body.id), error: c.codes.map((code) => ({ code, message: c.message ?? `E${code}` })) }
    }
    return this.payDraft(body, c)
  }

  /** Кассир нажал «Оплатить»: чек в ОФД, в ответе — только номер и время. */
  payDraft(body: any, change: { cash?: number; card?: number } = {}): any {
    this.drafts = this.drafts.filter((d) => d !== body)
    const params = { ...structuredClone(body.params), byCash: change.cash ?? body.params.byCash, byCard: change.card ?? body.params.byCard }
    const kind = body.method === 'registerSaleFull' ? 'sale' : 'refund'
    this.openShift()
    const rid = ++this.nextId
    const answer = { id: rid, time: Date.now(), fmNo: null, kkmNo: null, shiftNumber: null, url: null, fiscalSign: null }
    this.receipts.push({
      id: rid,
      kind,
      payCheckNumber: params.payCheckNumber,
      params,
      answer,
      shift: this.shiftNo,
      ...(kind === 'refund' ? { refundOf: params.idRefundReceipt } : {}),
    })
    return { id: Number(body.id), result: answer }
  }

  private openShift() {
    if (this.shiftOpen) return
    this.shiftOpen = true
    this.shiftOpenedAt = Date.now()
  }

  private money(label: string, v: unknown): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      this.notes.push(`${label}: не число (${String(v)})`)
      return Number.NaN
    }
    const t = v * 100
    if (Math.abs(t - Math.round(t)) > 1e-6) this.notes.push(`${label}: больше 2 знаков (${v})`)
    return Math.round(t)
  }

  private answerFor(rid: number) {
    return {
      id: rid,
      fmNo: 'LG420230637667',
      kkmNo: 'KKM001',
      time: Date.now(),
      url: `https://ofd.soliq.uz/check?t=LG420230637667&r=${rid}`,
      fiscalSign: String(800_000_000_000 + rid),
    }
  }

  handle(b: any): any {
    this.calls.push({ method: b.method, params: b.params, t: Date.now(), served: true })
    const err = (id: number | null, ...codes: number[]) => ({ id, error: codes.map((c) => ({ code: c, message: `E${c}` })) })
    if (b.version !== '1.0.2') return err(0, 14801)
    if (!/^\d+$/.test(String(b.id))) return err(0, 14822)
    const isTest = b.key === TEST_KEY
    if (!isTest && b.key !== this.key) return err(0, 14800)
    const id = Number(b.id)
    const p = b.params ?? {}
    if (this.scheme !== 'old' && ['getReceipt', 'getReceiptByPayCheckNumber'].includes(b.method)) return err(id, -32601)
    if ((this.scheme === 'reject' || this.scheme === 'pre') && /^register/.test(b.method)) return err(id, -32601)
    if (this.scheme === 'pre' && b.method === 'getPreReceiptStatus') {
      const doc = this.pre.get(p.payCheckNumber)
      if (!doc) return err(id, 14829)
      return { id, result: doc.result ?? { payCheckNumber: p.payCheckNumber, status: doc.status } }
    }
    switch (b.method) {
      case 'registerSaleFull':
        return this.sale(id, p, isTest)
      case 'registerRefundFull':
        return this.refund(id, p, isTest)
      case 'getReceiptByPayCheckNumber': {
        if (!p.payCheckNumber) return err(0, 14809)
        if (isTest) return { id, result: this.answerFor(1 + Math.floor(Math.random() * 1000)) }
        const r = this.byPay(p.payCheckNumber)
        return { id, result: r ? r.answer : {} }
      }
      case 'getReceipt': {
        const r = this.receipts.find((x) => x.id === p.billId)
        return r ? { id, result: r.answer } : err(id, -18)
      }
      case 'getXReport': {
        if (!this.shiftOpen) return err(id, -14)
        const inShift = this.receipts.filter((r) => r.shift === this.shiftNo)
        const s = inShift.filter((r) => r.kind === 'sale')
        const rf = inShift.filter((r) => r.kind === 'refund')
        const t = (xs: TillReceipt[], k: 'byCash' | 'byCard') => xs.reduce((a, r) => a + Math.round(r.params[k] * 100), 0)
        return {
          id,
          result: {
            terminalId: 'LG420230637667',
            openTime: this.shiftOpenedAt || Date.now() - 3600_000,
            saleCount: s.length,
            saleCashTotal: t(s, 'byCash'),
            saleCardTotal: t(s, 'byCard'),
            refundCount: rf.length,
            refundCashTotal: t(rf, 'byCash'),
            refundCardTotal: t(rf, 'byCard'),
            totalVat: 0,
            // Настоящий Pospoint у пустой смены отдаёт 0, а не пустое значение.
            firstReceiptSeq: inShift[0]?.id ?? 0,
            lastReceiptSeq: inShift.at(-1)?.id ?? 0,
          },
        }
      }
      case 'openZReport':
        this.openShift()
        return { id, result: { success: true, time: Date.now() } }
      case 'closeZReport': {
        if (!this.shiftOpen) return err(id, 36909)
        const inShift = this.receipts.filter((r) => r.shift === this.shiftNo)
        if (inShift.length === 0) return err(id, 36907)
        this.shiftOpen = false
        this.shiftNo++
        return { id, result: { success: true, reportNumber: this.shiftNo - 1, terminalId: 'LG420230637667', closeTime: Date.now() } }
      }
      case 'checkFmStatus':
        return {
          id,
          result: { isConnected: this.fmConnected, terminalId: 'LG420230637667', serialNumber: 'S1', appletVersion: '400', unsentReceiptCount: this.unsent },
        }
      case 'syncWithOfd': {
        if (this.ofdDown) return err(id, -17)
        const sent = this.ofdNoProgress ? 0 : Math.min(32, this.unsent)
        this.unsent -= sent
        return { id, result: { terminalId: 'LG420230637667', sentCount: sent, unsentCount: this.unsent, zReportsSent: true } }
      }
      case 'syncFmState':
        this.fmNeedsSync = false
        return { id, result: { terminalId: 'LG420230637667', synced: true } }
      case 'getMxikInfo': {
        const pk = this.mxik[p.mxik]
        return { id, result: pk ? [{ mxik: p.mxik, name: 'X', packages: pk, label: this.marked.includes(p.mxik) ? 1 : 0 }] : [] }
      }
      case 'validateMarkCode':
        return { id, result: this.goodCodes.includes(p.mkCode) ? { valid: true, message: '' } : { valid: false, message: 'Код не найден' } }
      default:
        return err(id, -32601)
    }
  }

  private sale(id: number, p: any, isTest: boolean): any {
    const err = (rid: number | null, ...codes: number[]) => ({ id: rid, error: codes.map((c) => ({ code: c, message: `E${c}` })) })
    if (p.type === undefined) return err(id, -32099)
    if (p.type !== 'SALE') return err(0, 14808)
    if (!Array.isArray(p.items) || p.items.length === 0) return err(0, 14810)
    let totalT = 0
    for (const [i, it] of p.items.entries()) {
      for (const f of ['name', 'mxik', 'unit', 'packageCode', 'ownerType', 'taxPercent']) {
        if (it[f] === undefined) this.notes.push(`items[${i}].${f} не передано`)
      }
      if (!Number.isInteger(it.packageCode) || it.packageCode <= 0) this.notes.push(`items[${i}].packageCode=${it.packageCode}`)
      if (typeof it.mxik !== 'string' || !/^\d{17}$/.test(it.mxik)) this.notes.push(`items[${i}].mxik=${JSON.stringify(it.mxik)}`)
      if (!(it.amount > 0)) return err(0, 14813)
      if (!(it.price > 0)) return err(0, 14812)
      if (![0, 6, 12].includes(it.taxPercent)) return err(0, 14814)
      const priceT = this.money(`items[${i}].price`, it.price)
      const discT = it.discount === undefined ? 0 : this.money(`items[${i}].discount`, it.discount)
      if (discT < 0 || discT > priceT * it.amount + 1e-6) return err(0, 14815)
      totalT += priceT * it.amount - discT
    }
    const cash = this.money('byCash', p.byCash)
    const card = this.money('byCard', p.byCard)
    if (cash < 0 || card < 0) return err(0, 14805)
    if (Math.abs(cash + card - totalT) > 5000) return err(0, 14807)
    if (isTest) return { id, result: this.answerFor(1 + Math.floor(Math.random() * 1000)) }
    if (p.payCheckNumber && this.byPay(p.payCheckNumber)) return err(id, 14824)
    if (this.fmNeedsSync) return err(id, 37008)
    if (this.fmUnsentBlock && this.unsent > 0) return err(id, 36889)
    if (!this.shiftOpen && this.timePastOnAutoOpen) {
      this.shiftOpen = true
      return err(id, 36888)
    }
    this.shiftOpen = true
    const rid = ++this.nextId
    const answer = this.answerFor(rid)
    this.receipts.push({ id: rid, kind: 'sale', payCheckNumber: p.payCheckNumber, params: structuredClone(p), answer, shift: this.shiftNo })
    this.unsent++
    return { id, result: answer }
  }

  private refund(id: number, p: any, isTest: boolean): any {
    const err = (rid: number | null, ...codes: number[]) => ({ id: rid, error: codes.map((c) => ({ code: c, message: `E${c}` })) })
    if (!Array.isArray(p.items) || p.items.length === 0) return err(0, 14810)
    if (isTest) return { id, result: this.answerFor(1 + Math.floor(Math.random() * 1000)) }
    const sale = this.receipts.find((r) => r.kind === 'sale' && r.id === p.idRefundReceipt)
    if (!sale) return err(id, 36872)
    if (p.payCheckNumber && this.byPay(p.payCheckNumber)) return err(id, 14824)
    const lines = sale.params.items as any[]
    const used = new Map<number, number>()
    let valueT = 0
    for (const it of p.items) {
      if (!(it.amount > 0)) return err(0, 14813)
      // Документация: позиция ищется в чеке продажи по mxik или barcode,
      // по name — только если ни один не передан. Модель: первая подходящая строка.
      let idx = -1
      if (it.mxik) idx = lines.findIndex((l) => l.mxik === it.mxik)
      else if (it.barcode) idx = lines.findIndex((l) => l.barcode === it.barcode)
      else idx = lines.findIndex((l) => l.name === it.name)
      if (idx < 0) return err(id, 14811)
      const u = (used.get(idx) ?? 0) + it.amount
      if (u > lines[idx].amount + 1e-9) return err(id, 14811)
      used.set(idx, u)
      const line = lines[idx]
      const priceT = this.money('refund price', it.price)
      if (priceT !== Math.round(line.price * 100)) this.notes.push(`цена возврата ${it.price} ≠ цене продажи ${line.price} («${it.name}»)`)
      const lineDiscT = Math.round((line.discount ?? 0) * 100)
      valueT += priceT * it.amount - (lineDiscT * it.amount) / line.amount
    }
    const cash = this.money('refund byCash', p.byCash)
    const card = this.money('refund byCard', p.byCard)
    const saleT = Math.round(sale.params.byCash * 100) + Math.round(sale.params.byCard * 100)
    if (cash + card > saleT) return err(id, 14807)
    if (cash + card > valueT + 1e-9) {
      this.notes.push(`сумма возврата ${cash + card} > стоимости позиций с учётом скидок ${valueT.toFixed(3)} (тийины)`)
      if (this.strictRefundValue) return err(id, 14807)
    }
    if (!this.shiftOpen && this.timePastOnAutoOpen) {
      this.shiftOpen = true
      return err(id, 36888)
    }
    this.shiftOpen = true
    const rid = ++this.nextId
    const answer = this.answerFor(rid)
    this.receipts.push({ id: rid, kind: 'refund', payCheckNumber: p.payCheckNumber, params: structuredClone(p), answer, shift: this.shiftNo, refundOf: sale.id })
    this.unsent++
    return { id, result: answer }
  }
}

// ── Модули под тестом (перезагружаемые — для «перезапуска программы») ─────

let M: any
async function loadModules() {
  const f = await import('../fiscalize')
  const r = await import('../refund')
  const pp = await import('../pospoint')
  const ppc = await import('../pospoint-client')
  const sync = await import('../pospoint-sync')
  const auto = await import('../pospoint-autoinput')
  const settleMod = await import('../pospoint-settle')
  const marking = await import('../marking')
  const markCheck = await import('../marking-check')
  M = { marking, markCheck, fiscalize: f.fiscalize, processRefund: r.processRefund, pp, ppc, sync, f, r, auto, settle: settleMod }
}
await loadModules()

// ── Вспомогательное ─────────────────────────────────────────────────────────

let fake: FakePospoint
let urlSeq = 0

async function settle<T>(p: Promise<T>, maxMs = 60 * 60_000): Promise<any> {
  const t0 = Date.now()
  let out: any = null
  p.then(
    (value) => (out = { ok: true, value }),
    (error) => (out = { ok: false, error }),
  )
  while (!out && Date.now() - t0 < maxMs) await vi.advanceTimersByTimeAsync(250)
  if (!out) throw new Error(`не завершилось за ${maxMs} мс`)
  return { ...out, ms: Date.now() - t0 }
}

function esf(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    source: 'remote',
    external_id: null,
    name: `Товар-${id}`,
    barcode: null,
    class_code: MX_A,
    package_code: '1461415',
    vat_percent: 12,
    owner_type: 0,
    unit_price_tiyin: 500_000,
    qty_received: 100_000,
    qty_consumed: 0,
    received_at: 0,
    imported_at: 0,
    notes: null,
    server_item_id: 9000 + id,
    ...over,
  }
}
function cand(e: any, quantity: number, priceTiyin: number, discountTiyin = 0) {
  return {
    esfItem: e,
    quantity,
    priceTiyin,
    discountTiyin,
    vatTiyin: Math.round(((priceTiyin - discountTiyin) * e.vat_percent) / (100 + e.vat_percent)),
  }
}
let docSeq = 0
function mkBuild(lines: any[], docId?: string) {
  const id = docId ?? `0b6c1a2e-0000-4000-8000-${String(++docSeq).padStart(12, '0')}`
  const total = lines.reduce((s, c) => s + c.priceTiyin - c.discountTiyin, 0)
  return {
    receipt: { id, name: `Отгрузка ${id.slice(-4)}`, sum: total },
    positions: lines.map((c) => ({
      source: { name: 'МС ' + c.esfItem.name },
      candidates: [c],
      strategy: 'passthrough',
      diffTiyin: 0,
      warnings: [],
      swappable: false,
      alternatives: [],
    })),
    overallStrategy: 'passthrough',
    totalDiffTiyin: 0,
    originalTotalTiyin: total,
    matchedTotalTiyin: total,
    canAutoFiscalize: true,
    warnings: [],
    mode: 'classic',
  } as any
}
function register(b: any) {
  for (const pm of b.positions)
    for (const c of pm.candidates) {
      const e = c.esfItem
      if (!H.esf.some((x) => x.id === e.id)) H.esf.push(e)
      if (!H.inv.stock.has(e.server_item_id)) H.inv.stock.set(e.server_item_id, { received: 1_000_000, consumed: 0, reserved: 0 })
    }
}
function addMs(b: any) {
  const id = H.ms.length + 1
  H.ms.push({ id, ms_id: b.receipt.id, ms_name: b.receipt.name, status: 'pending', raw_json: '{}' })
  return id
}
async function sell(b: any, opts: any = {}) {
  register(b)
  const msReceiptId = opts.msReceiptId ?? addMs(b)
  const total = b.matchedTotalTiyin
  const res = await settle(M.fiscalize(b, { msReceiptId, payment: { cashTiyin: total, cardTiyin: 0 }, ...opts }))
  return { ...res, msReceiptId }
}
async function saleFor(lines: any[], payment: { cashTiyin: number; cardTiyin: number }, cardKind?: 'fiz' | 'corp') {
  const b = mkBuild(lines)
  const r = await sell(b, { payment, cardKind })
  if (!r.ok) throw r.error
  const row = H.fr.at(-1)
  const sale = fake.sales().at(-1)!
  return { b, row, sale }
}
const inv = (op: string) => H.inv.calls.filter((c) => c.op === op)
const errLogs = () => H.logs.filter((l) => l.level === 'error')
const alarms = () => H.logs.filter((l) => l.message.includes('🚨'))
const hang3 = (): Fault[] => [{ kind: 'hang' }, { kind: 'hang' }, { kind: 'hang' }]
const msg = (r: any) => (r.ok ? '' : String(r.error?.message ?? r.error))

beforeEach(() => {
  vi.useFakeTimers({
    now: new Date(2026, 10, 9, 10, 0, 0),
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })
  H.settings.clear()
  H.logs.length = 0
  H.fr.length = 0
  H.refunds.length = 0
  H.matches.length = 0
  H.ms.length = 0
  H.esf.length = 0
  H.pending.length = 0
  H.prints.length = 0
  H.inv.calls.length = 0
  H.inv.stock.clear()
  H.inv.resv.clear()
  H.inv.unconsumed.clear()
  H.inv.failRelease = 0
  H.failInserts = 0
  H.inv.failReserve = 0
  fake = new FakePospoint()
  H.fetch = fake.fetch
  H.invoke = null
  urlSeq++
  const nowSec = Math.floor(Date.now() / 1000)
  const set = (k: string, v: string) => H.settings.set(k, v)
  set(SettingKey.FiscalBackend, 'pospoint')
  set(SettingKey.PospointKey, 'REAL-KEY')
  // Кассир уже работал через Pospoint — фоновая проверка смотрит ФМ.
  set(SettingKey.PospointFmHandedOver, 'true')
  set(SettingKey.PospointUrl, `http://127.0.${Math.floor(urlSeq / 250)}.${(urlSeq % 250) + 1}:6461`)
  set(SettingKey.PrinterAutoPrint, 'true')
  set(SettingKey.PrinterName, 'XP-80')
  set(SettingKey.CompanyName, 'ООО Тулбокс')
  set(SettingKey.CompanyInn, '123456789')
  set(SettingKey.CompanyAddress, 'Бухара')
  set(SettingKey.MoyskladEmployeeName, 'Кассир')
  set(
    SettingKey.PospointUnitsCache,
    JSON.stringify({
      [MX_A]: { at: nowSec, packages: [{ code: 1461415, name: 'шт' }], label: 0 },
      [MX_B]: { at: nowSec, packages: [{ code: 1461415, name: 'шт' }], label: 0 },
      [MX_C]: { at: nowSec, packages: [{ code: 1461415, name: 'шт' }], label: 0 },
    }),
  )
})
afterEach(() => {
  vi.useRealTimers()
})

const pendingNames = async () => (await M.pp.listPendingAttempts()).map(([n]: [string, unknown]) => n).sort()
const cash = (t: number) => ({ payment: { cashTiyin: t, cardTiyin: 0 } })

// ── Продажа ─────────────────────────────────────────────────────────────────

describe('продажа', () => {
  it('один чек, журнал пуст, лента — как ушло в ОФД, резерв на 20 минут', async () => {
    const b = mkBuild([cand(esf(1), 2000, 4_800_000), cand(esf(2, { class_code: MX_B }), 3000, 1_000_000)])
    const r = await sell(b, cash(5_800_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    // 10 000 сум за 3 шт → 3 334 сум за штуку, излишек 2 сума — скидкой.
    expect(fake.sales()[0]!.params.items[1]).toMatchObject({ amount: 3, price: 3334, discount: 2 })
    expect(fake.notes).toEqual([])
    expect(await pendingNames()).toEqual([])
    expect(inv('reserve')[0]!.args.ttl_seconds).toBe(1200)
    expect(H.prints[0].items[1]).toMatchObject({ price_str: '10002.00', discount_str: '2.00' })
    expect(H.fr[0].request_json).not.toContain('REAL-KEY')
    expect(H.fr[0].response_json).not.toContain('REAL-KEY')
    expect(errLogs()).toEqual([])
  })

  it('тестовый ключ из документации — чек не отправляется и склад не трогается', async () => {
    H.settings.set(SettingKey.PospointKey, TEST_KEY)
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)]), cash(2_400_000))
    expect(r.ok).toBe(false)
    expect(msg(r)).toMatch(/тестовый ключ/)
    expect(fake.calls).toHaveLength(0)
    expect(inv('reserve')).toHaveLength(0)
  })

  it('ответа нет, но чек пробит — сохранён один раз, второй не отправлен', async () => {
    fake.inject('registerSaleFull', { kind: 'commit-hang' })
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)]), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.count('registerSaleFull')).toBe(1)
    expect(H.fr).toHaveLength(1)
    expect(H.fr[0].fiscal_sign).toBe(fake.sales()[0]!.answer.fiscalSign)
    expect(await pendingNames()).toEqual([])
  })

  it('обрыв соединения после отправки — тоже ищем, а не считаем «не пробит»', async () => {
    fake.inject('registerSaleFull', { kind: 'commit-reset' })
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)]), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    expect(H.fr).toHaveLength(1)
  })

  it('ответа нет и чек не пробит — «нажмите ещё раз», повтор пробивает один чек', async () => {
    fake.inject('registerSaleFull', { kind: 'hang' })
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)])
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.ok).toBe(false)
    expect(r1.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r1)).toMatch(/не пробит/)
    expect(await pendingNames()).toEqual([])
    expect(inv('release')).toHaveLength(1)
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    expect(H.fr).toHaveLength(1)
  })

  it('Pospoint выключен в момент чека — «не отвечает», документ не блокируется; включили — один чек', async () => {
    // Хазрати Имом, 17.11.2026: сервер интеграции не поднялся, а отказ в
    // соединении приходит без причины в тексте — чек считался «исход
    // неизвестен» и блокировался до сверки.
    fake.down = true
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-off')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.ok).toBe(false)
    expect(r1.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r1)).toMatch(/Pospoint не отвечает.*Чек не пробит/s)
    expect(await pendingNames()).toEqual([])
    expect(alarms()).toEqual([])
    expect(H.fr).toHaveLength(0)

    fake.down = false
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    expect(H.fr).toHaveLength(1)
    expect(await pendingNames()).toEqual([])
  })

  it('исход неизвестен (касса молчит и на поиск) — повтор с другим подбором сохраняет ПРОШЛЫЙ чек', async () => {
    fake.inject('registerSaleFull', { kind: 'commit-hang' })
    fake.inject('getReceiptByPayCheckNumber', ...hang3())
    const e1 = esf(1)
    const e2 = esf(2, { class_code: MX_B })
    const r1 = await sell(mkBuild([cand(e1, 1000, 2_400_000)], 'doc-D'), cash(2_400_000))
    expect(r1.ok).toBe(false)
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(H.fr).toHaveLength(0)
    expect(await pendingNames()).toEqual(['doc-D'])
    // error на сервер, но без 🚨: повтор кассира сам разберётся.
    expect(errLogs().some((l) => /неизвестно, пробит ли чек/.test(l.message))).toBe(true)
    expect(alarms()).toEqual([])

    // Кассир пересобрал чек другим товаром и нажал ещё раз.
    const r2 = await sell(mkBuild([cand(e2, 1000, 2_400_000)], 'doc-D'), { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.count('registerSaleFull')).toBe(1)
    expect(H.fr).toHaveLength(1)
    expect(H.fr[0].fiscal_sign).toBe(fake.sales()[0]!.answer.fiscalSign)
    expect(JSON.parse(H.fr[0].request_json).receipt.Items[0].SPIC).toBe(MX_A)
    expect(inv('reserve').at(-1)!.args.items).toEqual([{ inv_item_id: 9001, quantity: 1000 }])
    expect(inv('confirm')).toHaveLength(1)
    expect(H.ms[0].status).toBe('fiscalized')
    expect(await pendingNames()).toEqual([])
  })

  it('первый чек дня при закрытой смене — открываем смену сами и ждём; ФМ не отвергает чек', async () => {
    // Хонабод 20.11, Донбозор 21.11: Pospoint открывал смену сам и в ту же
    // секунду слал чек — ФМ отвечал 36888, документ блокировался до сверки.
    fake.timePastOnAutoOpen = true
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-morning'), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.count('openZReport')).toBe(1)
    expect(fake.count('registerSaleFull')).toBe(1)
    const open = fake.calls.find((c) => c.method === 'openZReport')!
    const sale = fake.calls.find((c) => c.method === 'registerSaleFull')!
    expect(sale.t - open.t).toBeGreaterThanOrEqual(1_000)
    expect(fake.sales()).toHaveLength(1)
    expect(await pendingNames()).toEqual([])
    expect(alarms()).toEqual([])
  })

  it('смена уже открыта — лишний раз не открываем', async () => {
    fake.shiftOpen = true
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)]), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.count('openZReport')).toBe(0)
  })

  it('ФМ ответил «время чека в прошлом» (36888) — чек не пробит: повтор через 2 сек, без блокировки', async () => {
    fake.shiftOpen = true
    fake.inject('registerSaleFull', { kind: 'error', codes: [36888] })
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-tp'), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.count('registerSaleFull')).toBe(2)
    expect(fake.sales()).toHaveLength(1)
    expect(H.fr).toHaveLength(1)
    expect(await pendingNames()).toEqual([])
    expect(alarms()).toEqual([])
  })

  it('часы компьютера и правда отстают (36888 каждый раз) — «проверьте время», документ не блокируется', async () => {
    fake.shiftOpen = true
    fake.inject('registerSaleFull', { kind: 'error', codes: [36888] }, { kind: 'error', codes: [36888] })
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-clock'), cash(2_400_000))
    expect(r.ok).toBe(false)
    expect(r.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r)).toMatch(/Время на компьютере/)
    expect(fake.count('registerSaleFull')).toBe(2)
    expect(await pendingNames()).toEqual([])
    expect(alarms()).toEqual([])
  })

  it('смена закрыта и не открывается — понятная ошибка, чек не отправлен, документ не блокируется', async () => {
    fake.inject('openZReport', { kind: 'error', codes: [37011] })
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-noopen'), cash(2_400_000))
    expect(r.ok).toBe(false)
    expect(msg(r)).toMatch(/открыть её не удалось.*Чек не пробит/s)
    expect(fake.count('registerSaleFull')).toBe(0)
    expect(await pendingNames()).toEqual([])
  })

  it('ФМ подписал чек, а Pospoint номер не записал — документ заблокирован до сверки', async () => {
    fake.inject('registerSaleFull', { kind: 'phantom' })
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-E')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(r1.error.fmMaySigned).toBe(true)
    const [[, entry]] = await M.pp.listPendingAttempts()
    expect(entry.fmMaySigned).toBe(true)
    expect(alarms().some((l) => /мог быть подписан/.test(l.message))).toBe(true)

    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(fake.count('registerSaleFull')).toBe(1)

    // Администратор сверил чек и снял попытку — теперь документ пробивается.
    await M.pp.clearPendingAttempt('doc-E')
    const r3 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r3.ok, msg(r3)).toBe(true)
    expect(fake.count('registerSaleFull')).toBe(2)
  })

  it('ФМ не найден (ридер отключён) — «проверьте ридер», документ не блокируется, повтор пробивает', async () => {
    // Без ФМ не читается и X-отчёт — раньше «сравнить не по чему» блокировало
    // документ до сверки, а «чек по сумме» после этого не давал пробить новый.
    const gone: Fault = { kind: 'error', codes: [4240] }
    fake.inject('getXReport', gone)
    fake.inject('registerSaleFull', gone)
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-FM')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r1)).toMatch(/USB-ридер/)
    expect(await pendingNames()).toEqual([])
    expect(alarms()).toEqual([])

    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
  })

  it('ФМ не ответил на чек, а X-отчёт прочитался со второй попытки — «нажмите ещё раз», без блокировки', async () => {
    fake.shiftOpen = true
    fake.inject('registerSaleFull', { kind: 'error', codes: [-13] })
    // X-отчёт: до чека читается, сразу после сбоя — нет, через пару секунд — да.
    fake.inject('getXReport', { kind: 'result', result: { saleCount: 0, refundCount: 0 } }, { kind: 'error', codes: [-13] })
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-FM2')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(await pendingNames()).toEqual([])
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
  })

  it('журнал: одновременные правки не затирают друг друга', async () => {
    const a = (at: number) => ({ kind: 'sale' as const, inputFp: '', requestJson: '{}', snapshot: null, at })
    await M.pp.setPendingAttempt('doc-1', a(1))
    await Promise.all([
      M.pp.updatePendingAttempt('doc-1', { reportedAt: 5 }),
      M.pp.setPendingAttempt('doc-2', a(2)),
      M.pp.setPendingAttempt('doc-3', a(3)),
      M.pp.clearPendingAttempt('doc-1'),
    ])
    expect(await pendingNames()).toEqual(['doc-2', 'doc-3'])
  })

  it('БД занята на миг — запись чека повторяется, чек сохранён с первого нажатия', async () => {
    H.failInserts = 2
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)]), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(H.fr).toHaveLength(1)
    expect(await pendingNames()).toEqual([])
  })

  it('чек пробит, а в БД не записался — повтор сохраняет его без второго чека и второго списания', async () => {
    H.failInserts = 3
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-F')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.ok).toBe(false)
    expect(msg(r1)).toMatch(/database is locked/)
    expect(fake.sales()).toHaveLength(1)
    const [[n, entry]] = await M.pp.listPendingAttempts()
    expect(n).toBe('doc-F')
    expect(entry.reservations).toHaveLength(1)

    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(r2.value.recoveredPrior).toBe(true)
    expect(fake.count('registerSaleFull')).toBe(1)
    expect(H.fr).toHaveLength(1)
    expect(inv('reserve')).toHaveLength(1)
    // Повтор подтверждает тот же резерв (сервер отвечает «уже подтверждён»).
    expect(new Set(inv('confirm').flatMap((c) => c.args.reservation_ids)).size).toBe(1)
    expect(H.inv.stock.get(9001)!.consumed).toBe(1000)
    expect(await pendingNames()).toEqual([])
  })

  it('поиск не ответил, а счётчики смены сдвинулись — потом «не найден» не снимает блок', async () => {
    fake.inject('registerSaleFull', { kind: 'phantom' })
    fake.inject('getReceiptByPayCheckNumber', ...hang3())
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-A1')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(r1.error.fmMaySigned).toBe(true)
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(fake.count('registerSaleFull')).toBe(1)
    expect(await pendingNames()).toEqual(['doc-A1'])
  })

  it('поиск не ответил, счётчики не сдвинулись — повтор пробивает чек один раз', async () => {
    fake.inject('registerSaleFull', { kind: 'hang' })
    fake.inject('getReceiptByPayCheckNumber', ...hang3())
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-A1b')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(r1.error.fmMaySigned).toBe(false)
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
  })

  it('14824 «уже пробит», а поиск не ответил — потом «не найден» не снимает блок', async () => {
    fake.inject('registerSaleFull', { kind: 'error', codes: [14824] })
    fake.inject('getReceiptByPayCheckNumber', ...hang3())
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-14824')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(r1.error.fmMaySigned).toBe(true)
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(fake.count('registerSaleFull')).toBe(1)
  })

  it('резерв прошлой попытки не отпустился — повтор снимает его и резервирует заново', async () => {
    fake.inject('registerSaleFull', { kind: 'hang' })
    H.inv.failRelease = 1
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-replay')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.ok).toBe(false)
    expect([...H.inv.resv.values()].map((r) => r.status)).toEqual(['active'])
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect([...H.inv.resv.values()].map((r) => r.status)).toEqual(['released', 'confirmed'])
    expect(H.inv.stock.get(9001)).toMatchObject({ consumed: 1000, reserved: 0 })
  })

  it('касса переключена с Pospoint, а по документу осталась попытка — другая программа его не пробьёт', async () => {
    await M.pp.setPendingAttempt('doc-left', { kind: 'sale', inputFp: '', requestJson: '{}', snapshot: null, at: Date.now() })
    H.settings.set(SettingKey.FiscalBackend, 'epos')
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-left'), cash(2_400_000))
    expect(r.ok).toBe(false)
    expect(msg(r)).toMatch(/попытка Pospoint с неизвестным исходом/)
    expect(inv('reserve')).toHaveLength(0)
  })

  it('два нажатия одновременно — один чек, одно списание, второй получает «уже фискализирован»', async () => {
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)])
    register(b)
    const msId = addMs(b)
    const opts = { msReceiptId: msId, ...cash(2_400_000) }
    const both = await settle(Promise.allSettled([M.fiscalize(b, opts), M.fiscalize(b, opts)]))
    const [s1, s2] = both.value as PromiseSettledResult<unknown>[]
    expect(s1!.status).toBe('fulfilled')
    expect(s2!.status).toBe('rejected')
    expect((s2 as PromiseRejectedResult).reason).toBeInstanceOf(M.f.AlreadyFiscalizedError)
    expect(fake.sales()).toHaveLength(1)
    expect(H.fr).toHaveLength(1)
    expect(H.inv.stock.get(9001)!.consumed).toBe(1000)
    expect(alarms()).toEqual([])
  })

  it('ФМ ждёт отправки старых чеков — досылаем и пробиваем с первого нажатия', async () => {
    fake.unsent = 5
    fake.fmUnsentBlock = true
    fake.inject('registerSaleFull', { kind: 'error', codes: [36889] })
    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)]), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.count('syncWithOfd')).toBeGreaterThan(0)
    expect(fake.sales()).toHaveLength(1)
  })
})

// ── Возврат ─────────────────────────────────────────────────────────────────

describe('возврат', () => {
  it('полный: один возврат, журнал пуст, остатки вернулись', async () => {
    const { row, sale } = await saleFor(
      [cand(esf(1), 2000, 4_800_000), cand(esf(2, { class_code: MX_B }), 3000, 1_000_000)],
      { cashTiyin: 3_000_000, cardTiyin: 2_800_000 },
      'corp',
    )
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.refundsOf(sale.id)).toHaveLength(1)
    expect(fake.notes).toEqual([])
    expect(await pendingNames()).toEqual([])
    expect(inv('unconsume')).toHaveLength(1)
    expect(H.refunds[0].request_json).not.toContain('REAL-KEY')
  })

  it('возврат при закрытой смене — смену открываем сами, ФМ не отвергает возврат', async () => {
    const { row, sale } = await saleFor([cand(esf(1), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    // Смена закрылась (конец дня), возврат — утром.
    fake.shiftOpen = false
    fake.shiftNo++
    fake.timePastOnAutoOpen = true
    const opens = fake.count('openZReport')
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.count('openZReport')).toBe(opens + 1)
    expect(fake.refundsOf(sale.id)).toHaveLength(1)
    expect(await pendingNames()).toEqual([])
    expect(alarms()).toEqual([])
  })

  it('строки с одним ИКПУ: касса находит именно выбранную строку', async () => {
    const { row, sale } = await saleFor(
      [cand(esf(1, { class_code: MX_B }), 2000, 800_000), cand(esf(2, { class_code: MX_B }), 1000, 700_000)],
      { cashTiyin: 1_500_000, cardTiyin: 0 },
    )
    const r = await settle(M.processRefund({ originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 1, qtyMilli: 1000 }] }))
    expect(r.ok, msg(r)).toBe(true)
    const [ref] = fake.refundsOf(sale.id)
    expect(ref!.params.items).toEqual([{ name: 'Товар-2', amount: 1, price: 7000 }])
    // Касса сверяет цену со строкой, которую нашла: чужая строка дала бы расхождение.
    expect(fake.notes).toEqual([])
  })

  it('исход неизвестен — повтор с другим выбором сохраняет ПРОШЛЫЙ возврат', async () => {
    const { row, sale } = await saleFor(
      [cand(esf(1), 3000, 1_000_000), cand(esf(2, { class_code: MX_B }), 2000, 4_800_000)],
      { cashTiyin: 5_800_000, cardTiyin: 0 },
    )
    fake.inject('registerRefundFull', { kind: 'commit-hang' })
    fake.inject('getReceiptByPayCheckNumber', ...hang3())
    const r1 = await settle(M.processRefund({ originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 0, qtyMilli: 1000 }] }))
    expect(r1.ok).toBe(false)
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(H.refunds).toHaveLength(0)

    const r2 = await settle(M.processRefund({ originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 1, qtyMilli: 1000 }] }))
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.count('registerRefundFull')).toBe(1)
    expect(H.refunds).toHaveLength(1)
    expect(H.refunds[0].fiscal_sign).toBe(fake.refundsOf(sale.id)[0]!.answer.fiscalSign)
    expect(JSON.parse(H.refunds[0].refunded_items_snapshot)).toEqual([
      { originalItemIndex: 0, qtyMilli: 1000, refundTiyin: expect.any(Number) },
    ])
    expect(await pendingNames()).toEqual([])
  })

  it('два нажатия «Вернуть» одновременно — один возврат, без ложной тревоги', async () => {
    const { row, sale } = await saleFor([cand(esf(1), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    const both = await settle(
      Promise.allSettled([M.processRefund({ originalFiscalId: row.id }), M.processRefund({ originalFiscalId: row.id })]),
    )
    const statuses = (both.value as PromiseSettledResult<unknown>[]).map((x) => x.status)
    expect(statuses.sort()).toEqual(['fulfilled', 'rejected'])
    expect(fake.refundsOf(sale.id)).toHaveLength(1)
    expect(H.refunds).toHaveLength(1)
    expect(alarms()).toEqual([])
  })

  it('второй частичный возврат по чеку проходит, суммы по умолчанию — от оплаты продажи', async () => {
    const { row, sale } = await saleFor(
      [cand(esf(1), 2000, 4_800_000), cand(esf(2, { class_code: MX_B }), 1000, 1_000_000)],
      { cashTiyin: 2_900_000, cardTiyin: 2_900_000 },
      'fiz',
    )
    const r1 = await settle(M.processRefund({ originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 0, qtyMilli: 1000 }] }))
    expect(r1.ok, msg(r1)).toBe(true)
    const defaults = await M.r.getDefaultRefundAmounts(row.id)
    expect(defaults).toMatchObject({ cash: 2_900_000, card: 2_900_000 })
    const r2 = await settle(M.processRefund({ originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 1, qtyMilli: 1000 }] }))
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.refundsOf(sale.id)).toHaveLength(2)
    expect(H.refunds.map((x) => x.is_partial)).toEqual([1, 1])
  })

  it('под номером продажи в Pospoint теперь другой чек — возврат не отправляется', async () => {
    const { row, sale } = await saleFor([cand(esf(1), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    sale.answer.fiscalSign = 'ДРУГОЙ'
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok).toBe(false)
    expect(msg(r)).toMatch(/теперь другой чек/)
    expect(fake.count('registerRefundFull')).toBe(0)
  })
})

// ── Схема «Автоввод»: чек оформляет кассир в окне Pospoint ──────────────────

describe('Pospoint по новой схеме «Автоввод»', () => {
  const uid = '7f1f7a52-3a0e-4c53-9a3e-2d8f5f0c1a11'
  const freeId = `free-${uid}`
  const one = (docId?: string) => mkBuild([cand(esf(1), 1000, 2_400_000)], docId)
  const stock = () => H.inv.stock.get(9001)!
  const pendingOf = async (n: string) => (await M.pp.listPendingAttempts()).find(([k]: [string, any]) => k === n)?.[1]

  beforeEach(() => {
    fake.scheme = 'redirect'
    fake.shiftOpen = true
    fake.shiftOpenedAt = Date.now() - 3600_000
    M.auto.endPospointWait()
    M.auto.openPospointResolve(null)
  })

  it('кассир оформил через 40 секунд — чек сохранён, остатки списаны, нашей ленты нет', async () => {
    const seen: any[] = []
    const off = M.auto.subscribePospointUi(() => seen.push(M.auto.getPospointWait()))
    const r = await sell(one(freeId), cash(2_400_000))
    off()
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    expect(fake.sales()[0]!.params.print).toBe(true)
    expect(H.fr).toHaveLength(1)
    expect(H.fr[0]).toMatchObject({
      fiscal_sign: `pospoint:${freeId}`,
      receipt_seq: String(fake.sales()[0]!.id),
      terminal_id: 'LG420230637667',
      qr_code_url: '',
    })
    expect(H.fr[0].fiscal_sign.length).toBeLessThanOrEqual(64)
    expect(stock()).toMatchObject({ consumed: 1000, reserved: 0 })
    expect(H.prints).toEqual([])
    expect(r.value.printedByPospoint).toBe(true)
    expect(r.value.warning).toBeUndefined()
    expect(await pendingNames()).toEqual([])
    // Пока ждали, на экране было окно с суммой; потом исчезло.
    expect(seen.find((w) => w)).toMatchObject({ kind: 'sale', cash: 2_400_000, card: 0, lines: 1 })
    expect(M.auto.getPospointWait()).toBeNull()
    expect(inv('reserve')[0]!.args.ttl_seconds).toBe(2700)
    expect(errLogs()).toEqual([])
    expect(H.logs.filter((l) => l.source === 'pospoint.status' && l.details?.event === 'scheme')).toHaveLength(1)
  })

  it('кассир оформлял 20 минут — ждём, второй чек не уходит', async () => {
    fake.cashier = { do: 'pay', afterMs: 20 * 60_000 }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    expect(fake.count('registerSaleFull')).toBe(1)
    expect(H.fr).toHaveLength(1)
  })

  it('кассир поменял наличные на карту — сохраняем, как оплачено на деле', async () => {
    fake.cashier = { do: 'pay', afterMs: 5_000, cash: 0, card: 24_000 }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    const rj = JSON.parse(H.fr[0].request_json)
    expect(rj.receipt).toMatchObject({ ReceivedCash: 0, ReceivedCard: 2_400_000 })
    expect(rj.paymentChangedInPospoint).toBe(true)
    expect(r.value.warning).toBeUndefined()
    expect(errLogs()).toEqual([])
  })

  it('кассир поменял сумму — чек сохранён, кассиру и администратору сказано', async () => {
    fake.cashier = { do: 'pay', afterMs: 5_000, cash: 20_000, card: 0 }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(H.fr).toHaveLength(1)
    expect(r.value.warning).toMatch(/сумма получилась другая/)
    expect(JSON.parse(H.fr[0].request_json).pospointTotals).toEqual({ cash: 2_000_000, card: 0 })
    expect(errLogs().some((l: any) => /🚨.*другую сумму/.test(l.message))).toBe(true)
  })

  it('кассир перестал ждать, а чек оформил — «чека нет» не принимаем, «оформлен» сохраняет один чек', async () => {
    fake.cashier = { do: 'nothing' }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(M.auto.getPospointWait()).toMatchObject({ payCheckNumber: freeId })
    M.auto.stopPospointWait()
    const r = await p
    expect(r.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(M.auto.getPospointWait()).toBeNull()
    expect(M.auto.getPospointResolveTarget()).toBe(freeId)
    expect(await pendingNames()).toEqual([freeId])

    // Ничего ещё не оформлено — «оформлен» не принимаем.
    await expect(M.settle.decidePendingByHand(freeId, 'done')).rejects.toThrow(/не пробил ни одного чека/)
    expect(H.fr).toHaveLength(0)

    // Кассир всё-таки нажал «Оплатить» в Pospoint.
    fake.payDraft(fake.drafts[0])
    await expect(M.settle.decidePendingByHand(freeId, 'absent')).rejects.toThrow(/ровно один чек, и на ту же сумму/)
    expect(await pendingNames()).toEqual([freeId])
    const s = await settle(M.settle.decidePendingByHand(freeId, 'done'))
    expect(s.value).toMatchObject({ status: 'saved' })
    expect(H.fr).toHaveLength(1)
    expect(H.fr[0]).toMatchObject({ fiscal_sign: `pospoint:${freeId}`, receipt_seq: '', terminal_id: 'LG420230637667' })
    expect(stock()).toMatchObject({ consumed: 1000, reserved: 0 })
    expect(fake.sales()).toHaveLength(1)
    expect(await pendingNames()).toEqual([])
    expect(H.prints).toEqual([])
  })

  it('повтор до разбора не отправляет второй предчек, а «чека нет» без новых чеков снимает попытку', async () => {
    fake.cashier = { do: 'nothing' }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(10_000)
    M.auto.stopPospointWait()
    await p
    const r2 = await settle(M.fiscalize(b, { ...cash(2_400_000) }))
    expect(r2.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(fake.count('registerSaleFull')).toBe(1)
    expect(stock().reserved).toBe(0)

    const s = await settle(M.settle.decidePendingByHand(freeId, 'absent'))
    expect(s.value).toEqual({ status: 'cleared' })
    fake.cashier = { do: 'pay', afterMs: 3_000 }
    const r3 = await settle(M.fiscalize(b, { ...cash(2_400_000) }))
    expect(r3.ok, msg(r3)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    expect(H.fr).toHaveLength(1)
  })

  it('кассир отменил предчек, Pospoint ответил незнакомой ошибкой — решает кассир, чек не считаем пробитым', async () => {
    fake.cashier = { do: 'fail', afterMs: 10_000, codes: [-77], message: 'Отменено кассиром' }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r)).toMatch(/Отменено кассиром/)
    expect(H.fr).toHaveLength(0)
    expect(stock()).toMatchObject({ consumed: 0, reserved: 0 })
    const s = await settle(M.settle.decidePendingByHand(freeId, 'absent'))
    expect(s.value).toEqual({ status: 'cleared' })
  })

  it('Pospoint отверг чек сразу (ошибка в чеке) — не пробит, документ не блокируется', async () => {
    fake.cashier = { do: 'fail', afterMs: 100, codes: [14807] }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok).toBe(false)
    expect(r.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r)).toMatch(/предчек — удалите/)
    expect(await pendingNames()).toEqual([])
  })

  it('чек оформлен, а запись в базу упала — повтор сохраняет его из журнала, второй чек не уходит', async () => {
    H.failInserts = 3
    const b = one(freeId)
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.ok).toBe(false)
    expect(H.fr).toHaveLength(0)
    expect((await pendingOf(freeId)).answer).toMatchObject({ id: fake.sales()[0]!.id })
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(r2.value.recoveredPrior).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    expect(H.fr).toHaveLength(1)
    expect(stock()).toMatchObject({ consumed: 1000, reserved: 0 })
    expect(H.prints).toEqual([])
  })

  it('чек оформлен, а программу закрыли до записи — фоновая проверка сохраняет его сама', async () => {
    H.failInserts = 3
    await sell(one(freeId), cash(2_400_000))
    vi.setSystemTime(Date.now() + 11 * 60_000)
    await settle(M.sync.runPospointFmOnce())
    expect(H.fr).toHaveLength(1)
    expect(await pendingNames()).toEqual([])
  })

  it('программу закрыли, пока кассир оформлял, — фоновая проверка попытку не снимает и сама не решает', async () => {
    fake.cashier = { do: 'nothing' }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(10_000)
    M.auto.stopPospointWait()
    await p
    vi.setSystemTime(Date.now() + 11 * 60_000)
    await settle(M.sync.runPospointFmOnce())
    expect(await pendingNames()).toEqual([freeId])
    expect(H.fr).toHaveLength(0)
    expect(errLogs().filter((l: any) => /кассир ещё не ответил/.test(l.message))).toHaveLength(1)
    const rv = await settle(M.settle.reviewPendingAttempt(freeId))
    expect(rv.value).toMatchObject({ verdict: 'still', cash: 2_400_000, lines: 1 })
  })

  it('смену с тех пор закрыли — сравнить нельзя: ответ принимаем только повторный, и он виден на сервере', async () => {
    fake.cashier = { do: 'nothing' }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(10_000)
    M.auto.stopPospointWait()
    await p
    fake.shiftOpenedAt = Date.now() + 3 * 3600_000
    const rv = await settle(M.settle.reviewPendingAttempt(freeId))
    expect(rv.value.verdict).toBe('unknown')
    for (const d of ['absent', 'done'] as const) {
      await expect(M.settle.decidePendingByHand(freeId, d)).rejects.toThrow(/не подтвердилось/)
    }
    expect(await pendingNames()).toEqual([freeId])
    const before = errLogs().length
    const s = await settle(M.settle.decidePendingByHand(freeId, 'absent', { sure: true }))
    expect(s.value).toEqual({ status: 'cleared' })
    expect(errLogs()).toHaveLength(before + 1)
    expect(await pendingNames()).toEqual([])
  })

  it('касса сказала «такой чек уже пробит» — «чека нет» не принимаем и повторно', async () => {
    fake.cashier = { do: 'fail', afterMs: 1_000, codes: [14824] }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    await expect(M.settle.decidePendingByHand(freeId, 'absent', { sure: true })).rejects.toThrow(/администратор/)
    expect(await pendingNames()).toEqual([freeId])
  })

  it.each([14807, 36909])('отказ %i пришёл через минуты — предчек мог остаться открытым, второй чек не уходит', async (code) => {
    fake.cashier = { do: 'fail', afterMs: 5 * 60_000, codes: [code] }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(60_000)
    const draft = fake.drafts[0]
    expect((await p).error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(M.auto.getPospointResolveTarget()).toBe(freeId)
    fake.payDraft(draft) // кассир поправил предчек и оплатил
    fake.cashier = { do: 'pay', afterMs: 1_000 }
    expect((await settle(M.fiscalize(b, { ...cash(2_400_000) }))).error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(fake.sales()).toHaveLength(1)
    expect((await settle(M.settle.decidePendingByHand(freeId, 'done'))).value).toMatchObject({ status: 'saved' })
    expect(H.fr).toHaveLength(1)
  })

  it.each([14807, 4240])('отказ %i сразу — чек точно не пробит, документ не блокируется', async (code) => {
    fake.cashier = { do: 'fail', afterMs: 500, codes: [code] }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok).toBe(false)
    expect(r.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(await pendingNames()).toEqual([])
    expect(stock()).toMatchObject({ consumed: 0, reserved: 0 })
  })

  it('смена была закрыта до чека и закрыта потом — это не «ничего не пробито»', async () => {
    fake.shiftOpen = false
    fake.inject('openZReport', { kind: 'error', codes: [-32601] })
    fake.cashier = { do: 'nothing' }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(10_000)
    M.auto.stopPospointWait()
    await p
    fake.payDraft(fake.drafts[0])
    fake.shiftOpen = false
    fake.shiftNo++
    expect((await settle(M.settle.reviewPendingAttempt(freeId))).value.verdict).toBe('unknown')
    await expect(M.settle.decidePendingByHand(freeId, 'absent')).rejects.toThrow(/не подтвердилось/)
  })

  it('пока кассир оформляет, касса «занята» — уборка резервов этот резерв не отпустит', async () => {
    fake.cashier = { do: 'pay', afterMs: 20 * 60_000 }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(M.pp.isPospointForegroundBusy()).toBe(true)
    expect((await p).ok).toBe(true)
    expect(M.pp.isPospointForegroundBusy()).toBe(false)
  })

  it('старые методы отключены совсем — чек не пробит, документ не блокируется, сказано, что делать', async () => {
    fake.scheme = 'reject'
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok).toBe(false)
    expect(r.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r)).toMatch(/чек не пробит.*«Автоввод данных чека»/)
    expect(fake.sales()).toHaveLength(0)
    expect(await pendingNames()).toEqual([])
    expect(stock()).toMatchObject({ consumed: 0, reserved: 0 })
    expect(errLogs().length).toBeGreaterThan(0)
  })

  it('схему узнать не вышло, а она уже новая: ответ без признака — чек сохранён один раз', async () => {
    fake.schemeFaults = ['hang']
    fake.cashier = { do: 'pay', afterMs: 30_000 }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    expect(H.fr[0].fiscal_sign).toBe(`pospoint:${freeId}`)
    // Печатать Pospoint не просили, своей ленты нет — говорим кассиру.
    expect(r.value.warning).toMatch(/напечатайте его в Pospoint/)
    expect(H.settings.get(SettingKey.PospointScheme)).toBe('auto')
  })

  it('схему узнать не вышло, кассир поменял оплату — сохраняем, как оплачено на деле', async () => {
    fake.schemeFaults = ['hang']
    fake.cashier = { do: 'pay', afterMs: 5_000, cash: 0, card: 24_000 }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(JSON.parse(H.fr[0].request_json).receipt).toMatchObject({ ReceivedCash: 0, ReceivedCard: 2_400_000 })
  })

  it('чек «Автоввода», а Pospoint вернули на старую схему — возврат проходит', async () => {
    const { row, sale } = await saleFor([cand(esf(1), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    fake.scheme = 'old'
    sale.answer.fiscalSign = '800000000999' // старая схема признак показывает
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.receipts.at(-1)!.params.idRefundReceipt).toBe(sale.id)
  })

  it('то же, но под номером чека в Pospoint теперь другой — возврат не уходит', async () => {
    const { row, sale } = await saleFor([cand(esf(1), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    fake.scheme = 'old'
    sale.answer.id = sale.id + 77
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(msg(r)).toMatch(/теперь другой чек/)
    expect(fake.count('registerRefundFull')).toBe(0)
  })

  it('схему узнать не вышло, а кассир оформлял дольше 90 секунд — не «не пробит», а вопрос кассиру', async () => {
    fake.schemeFaults = ['hang']
    fake.cashier = { do: 'pay', afterMs: 5 * 60_000 }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(M.auto.getPospointResolveTarget()).toBe(freeId)
    expect(await pendingNames()).toEqual([freeId])
  })

  it('схема известна с прошлого раза — разовый сбой проверки её не сбрасывает', async () => {
    await sell(one(), cash(2_400_000))
    fake.schemeFaults = [{ codes: [-32603] }]
    fake.cashier = { do: 'pay', afterMs: 5 * 60_000 }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.sales()).toHaveLength(2)
  })

  it('тот же документ второй раз — «уже фискализирован», новый предчек не открывается', async () => {
    const b = one(freeId)
    register(b)
    const r1 = await settle(M.fiscalize(b, { ...cash(2_400_000) }))
    expect(r1.ok, msg(r1)).toBe(true)
    const r2 = await settle(M.fiscalize(b, { ...cash(2_400_000) }))
    expect(r2.error).toBeInstanceOf(M.f.AlreadyFiscalizedError)
    expect(fake.count('registerSaleFull')).toBe(1)
  })

  it('смена закрыта — открываем сами; не открылась — чек всё равно уходит', async () => {
    fake.shiftOpen = false
    fake.inject('openZReport', { kind: 'error', codes: [-32601] })
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(H.fr).toHaveLength(1)
  })

  it('чек со старой схемы без ответа, Pospoint тем временем обновили — решает кассир', async () => {
    fake.scheme = 'old'
    fake.inject('registerSaleFull', { kind: 'commit-hang' })
    fake.inject('getReceiptByPayCheckNumber', { kind: 'hang' }, { kind: 'hang' }, { kind: 'hang' })
    const b = one(freeId)
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    fake.scheme = 'redirect'
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(M.auto.getPospointResolveTarget()).toBe(freeId)
    expect(fake.sales()).toHaveLength(1)
    const s = await settle(M.settle.decidePendingByHand(freeId, 'done'))
    expect(s.value).toMatchObject({ status: 'saved' })
    expect(H.fr).toHaveLength(1)
  })

  it('в смене прибавилось несколько чеков — оплату и сумму чужого чека себе не приписываем', async () => {
    fake.cashier = { do: 'nothing' }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(10_000)
    M.auto.stopPospointWait()
    await p
    const draft = fake.drafts[0]
    fake.payDraft({ ...draft, params: { ...draft.params, payCheckNumber: 'чужой' } }, { cash: 0, card: 99_000 })
    fake.payDraft(draft)
    const s = await settle(M.settle.decidePendingByHand(freeId, 'done', { sure: true }))
    expect(s.value).toMatchObject({ status: 'saved' })
    expect(s.value.warning).toBeUndefined()
    expect(JSON.parse(H.fr[0].request_json).receipt).toMatchObject({ ReceivedCash: 2_400_000, ReceivedCard: 0 })
  })

  it('кассир подтвердил чек, оформленный на другую сумму, — говорим об этом', async () => {
    fake.cashier = { do: 'nothing' }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(10_000)
    M.auto.stopPospointWait()
    await p
    fake.payDraft(fake.drafts[0], { cash: 30_000 })
    const s = await settle(M.settle.decidePendingByHand(freeId, 'done', { sure: true }))
    expect(s.value).toMatchObject({ status: 'saved', warning: expect.stringMatching(/сумма получилась другая/) })
  })

  it('ответ Pospoint попадает в журнал сразу — раньше сверки по отчёту смены', async () => {
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(30_000)
    expect((await pendingOf(freeId)).answer).toBeUndefined()
    fake.inject('getXReport', { kind: 'hang' }) // отчёт завис — программу могут закрыть
    await vi.advanceTimersByTimeAsync(11_000)
    expect(H.fr).toHaveLength(0)
    expect((await pendingOf(freeId)).answer).toMatchObject({ id: fake.sales()[0]!.id, fiscalSign: `pospoint:${freeId}` })
    const r = await p
    expect(r.ok, msg(r)).toBe(true)
    expect(H.fr).toHaveLength(1)
  })

  it('Pospoint откатили на старую версию: «не найден» по чеку «Автоввода» попытку не снимает', async () => {
    fake.cashier = { do: 'nothing' }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(10_000)
    M.auto.stopPospointWait()
    await p
    fake.scheme = 'old'
    const s = await settle(M.settle.settlePendingAttempt(freeId))
    expect(s.value).toEqual({ status: 'manual' })
    expect(await pendingNames()).toEqual([freeId])
  })

  it('возврат: по номеру из ответа, остатки вернулись, второй раз не возвращаем', async () => {
    const { row, sale } = await saleFor([cand(esf(1), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok, msg(r)).toBe(true)
    const rf = fake.receipts.filter((x) => x.kind === 'refund')
    expect(rf).toHaveLength(1)
    expect(rf[0]!.params).toMatchObject({ idRefundReceipt: sale.id, print: true })
    expect(H.refunds[0].fiscal_sign).toBe(`pospoint:${sale.payCheckNumber}-R1`)
    expect(H.refunds[0].fiscal_sign.length).toBeLessThanOrEqual(64)
    expect(stock().consumed).toBe(0)
    expect(H.prints).toEqual([])
    expect(fake.count('getReceipt')).toBe(0)
    const again = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(again.error).toBeInstanceOf(M.r.RefundAlreadyExistsError)
    expect(fake.count('registerRefundFull')).toBe(1)
  })

  it('возврат без ответа — кассир подтверждает, сохраняется один раз', async () => {
    const { row, sale } = await saleFor([cand(esf(1), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    fake.cashier = { do: 'nothing' }
    const p = settle(M.processRefund({ originalFiscalId: row.id }))
    await vi.advanceTimersByTimeAsync(10_000)
    M.auto.stopPospointWait()
    expect((await p).error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    fake.payDraft(fake.drafts[0])
    const key = `${sale.payCheckNumber}-R1`
    const s = await settle(M.settle.decidePendingByHand(key, 'done'))
    expect(s.value).toMatchObject({ status: 'saved' })
    expect(H.refunds).toHaveLength(1)
    expect(stock().consumed).toBe(0)
  })

  it('номера чека в Pospoint не знаем (подтвердил кассир) — возврат отправляем оформлять в Pospoint', async () => {
    fake.cashier = { do: 'nothing' }
    const b = one(freeId)
    register(b)
    const p = settle(M.fiscalize(b, { ...cash(2_400_000) }))
    await vi.advanceTimersByTimeAsync(10_000)
    M.auto.stopPospointWait()
    await p
    fake.payDraft(fake.drafts[0])
    await settle(M.settle.decidePendingByHand(freeId, 'done'))
    const r = await settle(M.processRefund({ originalFiscalId: H.fr[0].id }))
    expect(msg(r)).toMatch(/прямо в Pospoint/)
    expect(fake.count('registerRefundFull')).toBe(0)
  })

  it('чек со старой схемы возвращается и после обновления Pospoint', async () => {
    fake.scheme = 'old'
    const { row, sale } = await saleFor([cand(esf(1), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    fake.scheme = 'redirect'
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.receipts.at(-1)!.params.idRefundReceipt).toBe(sale.id)
  })
})

// ── «Автоввод»: предчеки ────────────────────────────────────────────────────

describe('Pospoint «Автоввод» предчеками', () => {
  const freeId = 'free-7f1f7a52-3a0e-4c53-9a3e-2d8f5f0c1a22'
  const A = () => esf(1)
  const B = () => esf(2, { class_code: MX_B, name: 'Свёрла' })
  const one = (docId?: string) => mkBuild([cand(A(), 1000, 2_400_000)], docId)
  const two = (docId?: string) => mkBuild([cand(A(), 2000, 4_800_000), cand(B(), 1000, 1_000_000)], docId)
  const stockOf = (id: number) => H.inv.stock.get(9000 + id)!
  const pendingOf = async (n: string) => (await M.pp.listPendingAttempts()).find(([k]: [string, any]) => k === n)?.[1]
  const rjOf = (row: any) => JSON.parse(row.request_json)
  const matchOf = (row: any) => H.matches.find((m) => m.id === row.match_id).items
  /** Предчек, который остался открытым, хотя Pospoint ответил отказом. */
  const openDoc = (): any => ({
    method: 'sendPreReceipt',
    params: { byCash: 24_000, byCard: 0 },
    items: [{ sku: 'tb-9001', name: 'Товар-1', amount: 1, price: 24_000 }],
    status: 'WAITING',
  })
  /** Чек уходит, пока идёт — делаем что-то в Pospoint. */
  const start = (b: any, opts: any) => {
    register(b)
    return settle(M.fiscalize(b, { ...opts }))
  }

  beforeEach(() => {
    fake.scheme = 'pre'
    fake.shiftOpen = true
    fake.shiftOpenedAt = Date.now() - 3600_000
    M.auto.endPospointWait()
    M.auto.openPospointResolve(null)
  })
  afterEach(() => {
    expect(fake.notes).toEqual([])
    M.sync._resetPospointHealthForTests()
  })

  it('кассир оформил — чек сохранён, остатки списаны, нашей ленты нет', async () => {
    const r = await sell(two(freeId), { receivedCash: 3_000_000, receivedCard: 2_800_000, cardKind: 'corp' })
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.count('sendPreReceipt')).toBe(1)
    expect(fake.count('registerSaleFull')).toBe(0)
    const sent = fake.calls.find((c) => c.method === 'sendPreReceipt')!.params
    expect(sent).toMatchObject({ payCheckNumber: freeId, type: 'SALE', byCash: 30_000, byCard: 28_000, cardType: 1 })
    expect(sent.items.map((i: any) => i.sku)).toEqual(['tb-9001', 'tb-9002'])
    expect(H.fr).toHaveLength(1)
    // Своего номера у предчека нет — пишем номер чека ФМ из отчёта смены.
    expect(H.fr[0]).toMatchObject({
      fiscal_sign: `pospoint:${freeId}`,
      receipt_seq: String(fake.sales()[0]!.id),
      terminal_id: 'LG420230637667',
    })
    expect(rjOf(H.fr[0])).toMatchObject({
      method: 'sendPreReceipt',
      receipt: { ReceivedCash: 3_000_000, ReceivedCard: 2_800_000 },
      pospoint: { changed: false, total: 58_000 },
    })
    expect(H.fr[0].request_json).not.toContain(fake.key)
    expect(stockOf(1)).toMatchObject({ consumed: 2000, reserved: 0 })
    expect(H.prints).toEqual([])
    expect(r.value).toMatchObject({ printedByPospoint: true })
    expect(r.value.warning).toBeUndefined()
    expect(await pendingNames()).toEqual([])
    expect(errLogs()).toEqual([])
  })

  it('чек отложен в «Предчеки» и оформлен через 10 минут — дождались, второй не ушёл', async () => {
    fake.preCashier = { do: 'postpone', afterMs: 5_000 }
    const p = start(one(freeId), cash(2_400_000))
    await vi.advanceTimersByTimeAsync(4_000)
    expect(M.auto.getPospointWait()).toMatchObject({ payCheckNumber: freeId })
    expect(M.auto.getPospointWait().postponed).toBeUndefined()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(M.auto.getPospointWait()).toMatchObject({ postponed: true })
    expect(M.pp.isPospointForegroundBusy()).toBe(true)
    fake.issue(freeId)
    const r = await p
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.count('sendPreReceipt')).toBe(1)
    expect(H.fr).toHaveLength(1)
    expect(stockOf(1)).toMatchObject({ consumed: 1000, reserved: 0 })
    // Спрашиваем не чаще раза в 15 секунд.
    expect(fake.count('getPreReceiptStatus')).toBeLessThanOrEqual(42)
  })

  it('кассир 90 секунд ничего не делал, а потом оформил — чек сохранён', async () => {
    fake.preCashier = { do: 'nothing' }
    const p = start(one(freeId), cash(2_400_000))
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    fake.issue(freeId)
    expect((await p).ok).toBe(true)
    expect(H.fr).toHaveLength(1)
  })

  it('кассир отклонил — чек не пробит, документ свободен, повтор проходит под тем же номером', async () => {
    fake.preCashier = { do: 'reject', afterMs: 8_000 }
    const b = one(freeId)
    const r = await sell(b, cash(2_400_000))
    expect(r.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r)).toMatch(/отклонён в Pospoint — он не пробит/)
    expect(await pendingNames()).toEqual([])
    expect(stockOf(1)).toMatchObject({ consumed: 0, reserved: 0 })
    fake.preCashier = { do: 'issue', afterMs: 1_000 }
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.sales()).toHaveLength(1)
    expect(H.fr).toHaveLength(1)
  })

  it('связь оборвалась, пока кассир оформлял, — узнаём статус и сохраняем', async () => {
    fake.preCashier = { do: 'postpone', afterMs: 200_000 }
    const p = start(one(freeId), cash(2_400_000)) // ответа нет дольше 150 секунд
    await vi.advanceTimersByTimeAsync(160_000)
    fake.issue(freeId)
    const r = await p
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.count('sendPreReceipt')).toBe(1)
    expect(H.fr).toHaveLength(1)
  })

  it('ответа не было и предчека в Pospoint нет — чек не пробит, документ свободен', async () => {
    fake.inject('sendPreReceipt', { kind: 'hang' })
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok).toBe(false)
    expect(r.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r)).toMatch(/чек не пробит/)
    expect(await pendingNames()).toEqual([])
  })

  it('ответа не было, предчека нет, а в смене прибавился чек — «не пробит» не говорим', async () => {
    fake.inject('sendPreReceipt', { kind: 'phantom' })
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(await pendingNames()).toEqual([freeId])
    expect((await settle(M.settle.settlePendingAttempt(freeId))).value).toEqual({ status: 'manual' })
  })

  it.each([-32603, 36888])('ошибка %i, предчека нет, а отчёт смены не ответил — «не пробит» не говорим', async (code) => {
    fake.inject('sendPreReceipt', { kind: 'error', codes: [code] })
    fake.inject('getXReport', { kind: 'error', codes: [-32603] })
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(await pendingNames()).toEqual([freeId])
    // Отчёт прежний не снят — сравнить не с чем: решает кассир.
    expect((await settle(M.settle.settlePendingAttempt(freeId))).value).toEqual({ status: 'manual' })
  })

  it('Pospoint закрыли посреди чека и открыли снова — ждём дальше и сохраняем', async () => {
    fake.preCashier = { do: 'postpone', afterMs: 5_000 }
    const p = start(one(freeId), cash(2_400_000))
    await vi.advanceTimersByTimeAsync(30_000)
    fake.down = true
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    fake.down = false
    fake.issue(freeId)
    const r = await p
    expect(r.ok, msg(r)).toBe(true)
    expect(H.fr).toHaveLength(1)
  })

  it('«Не ждать» при открытом предчеке: повтор не шлёт второй, оформили позже — сохраняется сам за минуту', async () => {
    fake.preCashier = { do: 'postpone', afterMs: 2_000 }
    const b = one(freeId)
    const p = start(b, cash(2_400_000))
    await vi.advanceTimersByTimeAsync(20_000)
    M.auto.stopPospointWait()
    const r = await p
    expect(r.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r)).toMatch(/«Предчеки»/)
    expect(M.auto.getPospointResolveTarget()).toBe(freeId)
    expect(stockOf(1).reserved).toBe(0)
    expect((await settle(M.settle.settlePendingAttempt(freeId))).value).toEqual({ status: 'waiting' })
    // «Чека нет» и «оформлен» не принимаем: Pospoint сам говорит, что ждёт.
    expect((await settle(M.settle.decidePendingByHand(freeId, 'absent', { sure: true }))).value).toEqual({ status: 'waiting' })
    const again = await settle(M.fiscalize(b, { ...cash(2_400_000) }))
    expect(again.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(fake.count('sendPreReceipt')).toBe(1)

    fake.issue(freeId)
    vi.setSystemTime(Date.now() + 61_000)
    await settle(M.sync.runPospointHealthOnce())
    expect(H.fr).toHaveLength(1)
    expect(await pendingNames()).toEqual([])
    expect(stockOf(1)).toMatchObject({ consumed: 1000, reserved: 0 })
  })

  it('«Не ждать», потом отклонил в «Предчеках» — попытка снимается сама', async () => {
    fake.preCashier = { do: 'postpone', afterMs: 2_000 }
    const p = start(one(freeId), cash(2_400_000))
    await vi.advanceTimersByTimeAsync(20_000)
    M.auto.stopPospointWait()
    await p
    fake.rejectPre(freeId)
    expect((await settle(M.settle.settlePendingAttempt(freeId))).value).toEqual({ status: 'cleared' })
    expect(H.fr).toHaveLength(0)
  })

  it('Pospoint стёр свою базу: чеков в смене не прибавилось — снимаем, прибавился — решает кассир', async () => {
    fake.preCashier = { do: 'postpone', afterMs: 2_000 }
    const p = start(one(freeId), cash(2_400_000))
    await vi.advanceTimersByTimeAsync(20_000)
    M.auto.stopPospointWait()
    await p
    const journal = H.settings.get(SettingKey.PospointPending)!
    fake.pre.clear()
    expect((await settle(M.settle.settlePendingAttempt(freeId))).value).toEqual({ status: 'cleared' })

    H.settings.set(SettingKey.PospointPending, journal)
    fake.pre.set(freeId, { method: 'sendPreReceipt', params: { byCash: 24_000, byCard: 0 }, items: [{ name: 'Товар-1', amount: 1, price: 24_000 }], status: 'WAITING' })
    fake.issue(freeId)
    fake.pre.clear()
    expect((await settle(M.settle.settlePendingAttempt(freeId))).value).toEqual({ status: 'manual' })
    expect((await settle(M.settle.decidePendingByHand(freeId, 'done'))).value).toMatchObject({ status: 'saved' })
    expect(H.fr).toHaveLength(1)
  })

  it('кассир убрал строку и уменьшил количество — у нас чек, подбор и остатки как в ОФД', async () => {
    fake.preCashier = {
      do: 'issue',
      afterMs: 5_000,
      items: (i) => [{ ...i[0], amount: 1 }],
      payments: [{ type: 'CASH', amount: 24_000 }],
    }
    const r = await sell(two(freeId), cash(5_800_000))
    expect(r.ok, msg(r)).toBe(true)
    const rj = rjOf(H.fr[0])
    expect(rj.receipt).toMatchObject({ ReceivedCash: 2_400_000, ReceivedCard: 0 })
    expect(rj.receipt.Items).toHaveLength(1)
    expect(rj.receipt.Items[0]).toMatchObject({ Name: 'Товар-1', SPIC: MX_A, Amount: 1000, Price: 2_400_000, VAT: 257_143 })
    expect(rj.params.items).toHaveLength(1)
    expect(rj.pospoint.sent.items).toHaveLength(2)
    expect(matchOf(H.fr[0])).toMatchObject([{ esf_item_id: 1, quantity: 1000, price_tiyin: 2_400_000 }])
    expect(H.matches.at(-1)).toMatchObject({ total_tiyin: 2_400_000, diff_tiyin: -3_400_000 })
    expect(stockOf(1)).toMatchObject({ consumed: 1000, reserved: 0 })
    expect(stockOf(2)).toMatchObject({ consumed: 0, reserved: 0 })
    expect(r.value.warning).toMatch(/изменили/)
    expect(errLogs().some((l: any) => /🚨.*не так, как отправляла касса/.test(l.message))).toBe(true)
  })

  it('кассир изменил состав, а запись в базу упала — повтор сохраняет и списывает то же, один раз', async () => {
    H.failInserts = 3
    fake.preCashier = { do: 'issue', afterMs: 5_000, items: (i) => [i[1]], payments: [{ type: 'CARD', amount: 10_000 }] }
    const b = two(freeId)
    const r1 = await sell(b, cash(5_800_000))
    expect(r1.ok).toBe(false)
    const r2 = await sell(b, { ...cash(5_800_000), msReceiptId: r1.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(r2.value.warning).toMatch(/изменили/)
    expect(H.fr).toHaveLength(1)
    expect(rjOf(H.fr[0]).receipt).toMatchObject({ ReceivedCash: 0, ReceivedCard: 1_000_000 })
    expect(matchOf(H.fr[0])).toMatchObject([{ esf_item_id: 2, quantity: 1000 }])
    expect(stockOf(1)).toMatchObject({ consumed: 0, reserved: 0 })
    expect(stockOf(2)).toMatchObject({ consumed: 1000, reserved: 0 })
    expect(fake.sales()).toHaveLength(1)
  })

  it('кассир добавил свой товар — он в чеке есть, остатки списаны по нашим, админу сказано', async () => {
    fake.preCashier = {
      do: 'issue',
      afterMs: 5_000,
      items: (i) => [...i, { name: 'Пакет', amount: 1, price: 1_000 }],
      payments: [{ type: 'CASH', amount: 25_000 }],
    }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(rjOf(H.fr[0]).receipt.Items.map((i: any) => i.Name)).toEqual(['Товар-1', 'Пакет'])
    expect(rjOf(H.fr[0]).receipt.ReceivedCash).toBe(2_500_000)
    expect(stockOf(1)).toMatchObject({ consumed: 1000, reserved: 0 })
    expect(r.value.warning).toMatch(/изменили/)
  })

  it('поменял только оплату (часть онлайн) — сохраняем, как оплачено, без тревоги', async () => {
    fake.preCashier = {
      do: 'issue',
      afterMs: 5_000,
      payments: [
        { type: 'CARD', amount: 14_000 },
        { type: 'ONLINE', amount: 10_000 },
      ],
    }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(rjOf(H.fr[0]).receipt).toMatchObject({ ReceivedCash: 0, ReceivedCard: 2_400_000 })
    expect(r.value.warning).toBeUndefined()
    expect(errLogs()).toEqual([])
  })

  it('часть оформлена в долг — деньгами её не считаем и говорим об этом', async () => {
    fake.preCashier = {
      do: 'issue',
      afterMs: 5_000,
      payments: [
        { type: 'CASH', amount: 20_000 },
        { type: 'DEBT', amount: 4_000 },
      ],
    }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(rjOf(H.fr[0]).receipt).toMatchObject({ ReceivedCash: 2_000_000, ReceivedCard: 0 })
    expect(r.value.warning).toMatch(/в долг/)
  })

  it('один товар двумя строками — у каждой свой артикул, состав не путается', async () => {
    const b = mkBuild([cand(A(), 1000, 2_400_000), cand(A(), 3000, 6_000_000)], freeId)
    const r = await sell(b, cash(8_400_000))
    expect(r.ok, msg(r)).toBe(true)
    const sent = fake.calls.find((c) => c.method === 'sendPreReceipt')!.params
    expect(sent.items.map((i: any) => i.sku)).toEqual(['tb-9001', 'tb-9001-2'])
    expect(rjOf(H.fr[0]).receipt.Items.map((i: any) => i.Amount)).toEqual([1000, 3000])
    expect(r.value.warning).toBeUndefined()
  })

  it('единица из прихода не из справочника — берём из справочника, иначе Pospoint отвергнет чек', async () => {
    fake.mxik[MX_A] = [
      { code: 111, nameRu: 'кг' },
      { code: 222, nameRu: 'шт' },
    ]
    H.settings.delete(SettingKey.PospointUnitsCache)
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.sales()[0]!.params.items[0]).toMatchObject({ packageCode: 222, unit: 'шт' })
  })

  it('справочник единиц у нас устарел — чек отвергнут, а повтор уходит уже с верной единицей', async () => {
    fake.mxik[MX_A] = [{ code: 222, nameRu: 'шт' }] // в кэше кассы — 1461415
    const b = one(freeId)
    const r = await sell(b, cash(2_400_000))
    expect(msg(r)).toMatch(/Чек не пробит/)
    expect(await pendingNames()).toEqual([])
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r.msReceiptId })
    expect(r2.ok, msg(r2)).toBe(true)
    expect(fake.sales()[0]!.params.items[0].packageCode).toBe(222)
  })

  describe('маркированный товар', () => {
    const C1 = '010478002340001221AAAA0001'
    const C2 = '010478002340001221AAAA0002'
    const C3 = '010478002340001221AAAA0003'
    const setCache = (over: Record<string, unknown>) => {
      const c = JSON.parse(H.settings.get(SettingKey.PospointUnitsCache)!)
      H.settings.set(SettingKey.PospointUnitsCache, JSON.stringify({ ...c, ...over }))
    }
    const at = () => Math.floor(Date.now() / 1000)
    /** Свёрла (MX_B) маркированные; на каждый запрос кассир «сканирует» answer. */
    const asked: any[] = []
    let stop = () => {}
    const cashier = (answer: (r: any) => Record<number, string[]> | null) => {
      stop()
      stop = M.marking.subscribeMarkRequest(() => {
        const r = M.marking.getMarkRequest()
        if (!r) return
        asked.push(r)
        const a = answer(r)
        if (a) M.marking.answerMarkCodes(a)
        else M.marking.cancelMarkCodes()
      })
    }
    const pcs = (n: number) => mkBuild([cand(A(), 1000, 2_400_000), cand(B(), n * 1000, n * 1_000_000)], freeId)
    const soldWith = async (codes: string[]) => {
      cashier(() => ({ 1: codes }))
      const r = await sell(pcs(codes.length), cash(2_400_000 + codes.length * 1_000_000))
      expect(r.ok, msg(r)).toBe(true)
      asked.length = 0
      return H.fr.at(-1)
    }
    const refundCalls = () => fake.calls.filter((c) => c.method === 'sendRefundPreReceipt')

    beforeEach(() => {
      asked.length = 0
      fake.marked = [MX_B]
      fake.goodCodes = [C1, C2, C3]
      fake.preCashier = { do: 'issue', afterMs: 1_000 }
      setCache({ [MX_B]: { at: at(), packages: [{ code: 1461415, name: 'шт' }], label: 1 } })
    })
    afterEach(() => stop())

    it('кассир закрыл сканирование — в Pospoint ничего не ушло, остатки не тронуты', async () => {
      cashier(() => null)
      const r = await sell(two(freeId), cash(5_800_000))
      expect(r.ok).toBe(false)
      expect(msg(r)).toMatch(/Чек не пробит.*коды маркировки не отсканированы/)
      expect(fake.count('sendPreReceipt')).toBe(0)
      expect(inv('reserve')).toHaveLength(0)
      expect(await pendingNames()).toEqual([])
      expect(H.fr).toHaveLength(0)
    })

    it('спросить некого (окна нет) — чек не уходит', async () => {
      stop()
      const r = await sell(two(freeId), cash(5_800_000))
      expect(r.error.name).toBe('MarkCodesCancelledError')
      expect(fake.count('sendPreReceipt')).toBe(0)
    })

    it('коды отсканированы — ушли в чек и сохранены, спрошено только о маркированном', async () => {
      cashier(() => ({ 1: [C1, C2] }))
      const r = await sell(pcs(2), cash(4_400_000))
      expect(r.ok, msg(r)).toBe(true)
      expect(asked).toHaveLength(1)
      expect(asked[0]).toMatchObject({ kind: 'sale', lines: [{ index: 1, name: 'Свёрла', mxik: MX_B, packageCode: 1461415, need: 2 }] })
      const sent = fake.calls.find((c) => c.method === 'sendPreReceipt')!.params
      expect(sent.mkDetailed).toBe(true)
      expect(sent.items[0].mkCode).toBeUndefined()
      expect(sent.items[1].mkCode).toEqual([C1, C2])
      const rj = rjOf(H.fr[0])
      expect(rj.receipt.Items.map((i: any) => i.Labels)).toEqual([undefined, [C1, C2]])
      expect(stockOf(2)).toMatchObject({ consumed: 2000, reserved: 0 })
    })

    it('кодов меньше, чем штук, или один дважды — спрашивает снова, чек с ними не уходит', async () => {
      const answers = [{ 1: [C1] }, { 1: [C1, C1] }, null]
      cashier(() => answers.shift() ?? null)
      const r = await sell(pcs(2), cash(4_400_000))
      expect(r.ok).toBe(false)
      expect(asked).toHaveLength(3)
      expect(fake.count('sendPreReceipt')).toBe(0)
    })

    it('обычный товар — ничего не спрашивает', async () => {
      cashier(() => null)
      const r = await sell(one(freeId), cash(2_400_000))
      expect(r.ok, msg(r)).toBe(true)
      expect(asked).toHaveLength(0)
      const sent = fake.calls.find((c) => c.method === 'sendPreReceipt')!.params
      expect(sent.mkDetailed).toBeUndefined()
    })

    it('признака ещё нет в кэше — узнаёт у справочника до отправки', async () => {
      setCache({ [MX_B]: { at: at(), packages: [{ code: 1461415, name: 'шт' }] } })
      fake.mxik[MX_B] = [{ code: 1461415, nameRu: 'шт' }]
      cashier(() => ({ 1: [C1] }))
      const r = await sell(two(freeId), cash(5_800_000))
      expect(r.ok, msg(r)).toBe(true)
      expect(asked).toHaveLength(1)
    })

    it('признака нет и справочник молчит — чек не уходит наугад', async () => {
      setCache({ [MX_B]: { at: at(), packages: [{ code: 1461415, name: 'шт' }] } })
      fake.inject('getMxikInfo', { kind: 'error', codes: [-16] })
      cashier(() => null)
      const r = await sell(two(freeId), cash(5_800_000))
      expect(msg(r)).toMatch(/нужен ли код маркировки: «Свёрла».*Чек не пробит/)
      expect(fake.count('sendPreReceipt')).toBe(0)
      expect(inv('reserve')).toHaveLength(0)
    })

    it('признака нет, а Pospoint закрыт — говорит про Pospoint, а не про код', async () => {
      setCache({ [MX_B]: { at: at(), packages: [], label: undefined } })
      fake.down = true
      const r = await sell(two(freeId), cash(5_800_000))
      expect(msg(r)).toMatch(/Pospoint/)
      expect(msg(r)).not.toMatch(/маркировки/)
    })

    it('товар стал маркированным недавно: первый чек отвергнут, повтор уже спрашивает код', async () => {
      setCache({ [MX_B]: { at: at(), packages: [{ code: 1461415, name: 'шт' }], label: 0 } })
      fake.mxik[MX_B] = [{ code: 1461415, nameRu: 'шт' }]
      cashier(() => ({ 1: [C1] }))
      const b = two(freeId)
      const r = await sell(b, cash(5_800_000))
      expect(msg(r)).toMatch(/не принял код маркировки.*«Свёрла»/)
      expect(asked).toHaveLength(0)
      expect(await pendingNames()).toEqual([])
      const r2 = await sell(b, { ...cash(5_800_000), msReceiptId: r.msReceiptId })
      expect(r2.ok, msg(r2)).toBe(true)
      expect(asked).toHaveLength(1)
    })

    it('старая схема Pospoint — код уходит и туда', async () => {
      fake.scheme = 'old'
      cashier(() => ({ 1: [C1] }))
      const r = await sell(two(freeId), cash(5_800_000))
      expect(r.ok, msg(r)).toBe(true)
      expect(fake.sales()[0]!.params.items[1].mkCode).toEqual([C1])
    })

    it('ответа не было, чек нашёлся позже — сохранён с кодами, второй раз не спрашивает', async () => {
      fake.preCashier = { do: 'postpone', afterMs: 1_000 }
      cashier(() => ({ 1: [C1] }))
      const p = start(two(freeId), cash(5_800_000))
      await vi.advanceTimersByTimeAsync(20_000)
      M.auto.stopPospointWait()
      expect((await p).error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
      fake.issue(freeId)
      expect((await settle(M.settle.settlePendingAttempt(freeId))).value).toMatchObject({ status: 'saved' })
      expect(asked).toHaveLength(1)
      expect(rjOf(H.fr[0]).receipt.Items[1].Labels).toEqual([C1])
    })

    it('возврат: код спрошен, чужой не подходит, верный уходит и сохраняется', async () => {
      const row = await soldWith([C1, C2])
      const answers = [{ 0: [C3] }, { 0: [C2] }]
      cashier(() => answers.shift() ?? null)
      const part = { originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 1, qtyMilli: 1000 }] }
      const r = await settle(M.processRefund(part))
      expect(r.ok, msg(r)).toBe(true)
      expect(asked).toHaveLength(2)
      expect(asked[0]).toMatchObject({ kind: 'refund', lines: [{ index: 0, name: 'Свёрла', need: 1, allowed: [C1, C2] }] })
      expect(refundCalls()).toHaveLength(1)
      expect(refundCalls()[0]!.params.items).toEqual([{ sku: 'tb-9002', amount: 1, mkCode: [C2] }])
      expect(rjOf(H.refunds[0]).receipt.Items[0].Labels).toEqual([C2])
      // Второй раз вернуть можно только оставшуюся штуку.
      asked.length = 0
      cashier(() => ({ 0: [C1] }))
      expect((await settle(M.processRefund(part))).ok).toBe(true)
      expect(asked[0].lines[0].allowed).toEqual([C1])
    })

    it('возврат без кода — в Pospoint ничего не ушло', async () => {
      const row = await soldWith([C1])
      cashier(() => null)
      const r = await settle(M.processRefund({ originalFiscalId: row.id }))
      expect(msg(r)).toMatch(/Возврат не оформлен/)
      expect(refundCalls()).toHaveLength(0)
      expect(H.refunds).toHaveLength(0)
      expect(await pendingNames()).toEqual([])
    })

    it('возврат обычного товара из того же чека кода не требует', async () => {
      const row = await soldWith([C1])
      cashier(() => null)
      const r = await settle(M.processRefund({ originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 0, qtyMilli: 1000 }] }))
      expect(r.ok, msg(r)).toBe(true)
      expect(asked).toHaveLength(0)
    })

    it('продан без кода — вернуть может только администратор, и об этом узнаёт сервер', async () => {
      fake.marked = []
      setCache({ [MX_B]: { at: at(), packages: [{ code: 1461415, name: 'шт' }], label: 0 } })
      expect((await sell(two(freeId), cash(5_800_000))).ok).toBe(true)
      setCache({ [MX_B]: { at: at(), packages: [{ code: 1461415, name: 'шт' }], label: 1 } })
      const row = H.fr[0]
      const r = await settle(M.processRefund({ originalFiscalId: row.id }))
      expect(r.error.name).toBe('MarkedRefundBlockedError')
      expect(msg(r)).toMatch(/«Свёрла».*Позовите администратора/)
      expect(refundCalls()).toHaveLength(0)
      expect(errLogs()).toEqual([])
      const r2 = await settle(M.processRefund({ originalFiscalId: row.id, allowWithoutMarkCodes: true }))
      expect(r2.ok, msg(r2)).toBe(true)
      expect(errLogs().map((l) => l.message)).toEqual([expect.stringMatching(/без кода маркировки — разрешил администратор/)])
    })

    it('кассир поправил чек в Pospoint: коды остались при своей строке, добавленный им товар вернёт администратор', async () => {
      fake.preCashier = {
        do: 'issue',
        afterMs: 1_000,
        items: (xs) => [...xs, { name: 'Другой', amount: 1, price: 5_000 }],
        payments: [{ type: 'CASH', amount: 63_000 }],
      }
      cashier(() => ({ 1: [C1] }))
      const s = await sell(two(freeId), cash(5_800_000))
      expect(s.ok, msg(s)).toBe(true)
      const row = H.fr[0]
      expect(rjOf(row).receipt.Items.map((i: any) => i.Labels)).toEqual([undefined, [C1], undefined])
      fake.preCashier = { do: 'issue', afterMs: 1_000 }
      const added = { originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 2, qtyMilli: 1000 }] }
      const r = await settle(M.processRefund(added))
      expect(r.error.name).toBe('MarkedRefundBlockedError')
      expect(msg(r)).toMatch(/добавили в чек прямо в Pospoint.*«Другой»/)
      expect(refundCalls()).toHaveLength(0)
      expect((await settle(M.processRefund({ ...added, allowWithoutMarkCodes: true }))).ok).toBe(true)
    })

    it('код стёрт, возвращают всё — администратор разрешает, коды берём из чека продажи', async () => {
      const row = await soldWith([C1, C2])
      cashier(() => null)
      const r = await settle(M.processRefund({ originalFiscalId: row.id, allowWithoutMarkCodes: true }))
      expect(r.ok, msg(r)).toBe(true)
      expect(asked).toHaveLength(0)
      expect(rjOf(H.refunds[0]).receipt.Items[1].Labels).toEqual([C1, C2])
    })

    describe('проверка отсканированного кода', () => {
      const line = { index: 1, name: 'Свёрла', mxik: MX_B, packageCode: 1461415, need: 2 }
      const check = async (raw: string, taken: string[] = [], over: any = {}) =>
        (await settle(M.markCheck.checkMarkCode(over.allowed ? 'refund' : 'sale', { ...line, ...over }, raw, taken))).value

      it('действительный — принят; налоговая не знает — отказ с её причиной', async () => {
        expect(await check(C1)).toEqual({ ok: true, code: C1 })
        expect(await check('010478002340001221ZZZZ9999')).toMatchObject({ ok: false, reason: expect.stringMatching(/Код не найден/) })
      })
      it('штрихкод, повтор и проданный код — отказ без вопроса к налоговой', async () => {
        expect((await check('4780023400012')).reason).toMatch(/обычный штрихкод/)
        expect((await check(C1, [C1])).reason).toMatch(/уже отсканирован/)
        await soldWith([C1])
        const before = fake.count('validateMarkCode')
        expect((await check(C1)).reason).toMatch(/уже продан/)
        expect(fake.count('validateMarkCode')).toBe(before)
      })
      it('проданный и возвращённый код можно продать снова', async () => {
        const row = await soldWith([C1])
        cashier(() => ({ 1: [C1] }))
        expect((await settle(M.processRefund({ originalFiscalId: row.id }))).ok).toBe(true)
        expect(await check(C1)).toEqual({ ok: true, code: C1 })
      })
      it('налоговая недоступна или Pospoint закрыт — непроверенный код не принимаем', async () => {
        fake.inject('validateMarkCode', { kind: 'error', codes: [-16] })
        expect((await check(C1)).reason).toMatch(/Нет связи с налоговой/)
        fake.down = true
        expect((await check(C1)).reason).toMatch(/Pospoint не отвечает/)
      })
      it('возврат: подходит только код из чека продажи', async () => {
        expect(await check(C1, [], { allowed: [C1] })).toEqual({ ok: true, code: C1 })
        expect((await check(C2, [], { allowed: [C1] })).reason).toMatch(/нет в чеке продажи/)
      })
    })
  })

  for (const [name, bad] of [
    ['оплата не списком', { payments: { CASH: 24_000 } }],
    ['состав не списком', { items: { 0: { name: 'Товар-1' } } }],
    ['пустая строка в составе', { items: [null] }],
  ] as const) {
    it(`чек оформлен, а ответ незнакомого вида (${name}) — сохранён один раз, «не пробит» не говорим`, async () => {
      fake.preCashier = { do: 'issue', afterMs: 1_000 }
      const issue = fake.issue.bind(fake)
      fake.issue = (n: string, c?: any) => {
        issue(n, c)
        const doc = fake.pre.get(n)!
        doc.result = { ...doc.result, ...bad }
      }
      const r = await sell(one(freeId), cash(2_400_000))
      expect(r.ok, msg(r)).toBe(true)
      expect(H.fr).toHaveLength(1)
      expect(rjOf(H.fr[0]).receipt).toMatchObject({ ReceivedCash: 2_400_000, ReceivedCard: 0 })
      expect(rjOf(H.fr[0]).receipt.Items).toMatchObject([{ Name: 'Товар-1', Amount: 1000, Price: 2_400_000 }])
      expect(stockOf(1)).toMatchObject({ consumed: 1000, reserved: 0 })
      expect(await pendingNames()).toEqual([])
      if (!('payments' in bad)) expect(r.value.warning).toMatch(/не сказал, что в нём изменено/)
    })
  }

  for (const code of [4240, 14825, 14826, 36909]) {
    it(`код отказа ${code}, а предчек остался открытым, кассир оформил и база стёрлась — «не пробит» не говорим`, async () => {
      fake.preCashier = { do: 'nothing' }
      fake.inject('sendPreReceipt', { kind: 'error', codes: [code] })
      fake.pre.set(freeId, openDoc())
      const p = start(one(freeId), cash(2_400_000))
      await vi.advanceTimersByTimeAsync(20_000)
      fake.issue(freeId)
      fake.pre.clear()
      const r = await p
      expect(r.ok).toBe(false)
      expect(msg(r)).toMatch(/Неизвестно, оформлен ли чек/)
      expect(await pendingNames()).toEqual([freeId])
      expect(fake.sales()).toHaveLength(1)
    })

    it(`код отказа ${code}, а статус один раз не ответил — ждём открытый предчек и сохраняем его`, async () => {
      fake.inject('sendPreReceipt', { kind: 'error', codes: [code] })
      fake.inject('getPreReceiptStatus', { kind: 'hang' })
      fake.pre.set(freeId, openDoc())
      const p = start(one(freeId), cash(2_400_000))
      await vi.advanceTimersByTimeAsync(60_000)
      fake.issue(freeId)
      const r = await p
      expect(r.ok, msg(r)).toBe(true)
      expect(H.fr).toHaveLength(1)
      expect(fake.sales()).toHaveLength(1)
      expect(await pendingNames()).toEqual([])
    })
  }

  it('маркировка, предчек ждёт, Pospoint замолчал, «Не ждать» — исход неизвестен, попытка в журнале', async () => {
    fake.mxik[MX_A] = [{ code: 1461415, nameRu: 'шт' }]
    fake.inject('sendPreReceipt', { kind: 'error', codes: [14823] })
    fake.pre.set(freeId, openDoc())
    const p = start(one(freeId), cash(2_400_000))
    await vi.advanceTimersByTimeAsync(20_000)
    fake.issue(freeId)
    fake.down = true
    await vi.advanceTimersByTimeAsync(40_000)
    M.auto.stopPospointWait()
    const r = await p
    fake.down = false
    expect(r.ok).toBe(false)
    expect((r as any).error.outcomeUnknown).toBe(true)
    expect(await pendingNames()).toEqual([freeId])
  })

  it('оплата в ответе не сходится с суммой чека — сохранён, кассиру и админу сказано', async () => {
    fake.preCashier = { do: 'issue', afterMs: 1_000, payments: [{ type: 'CASH', amount: 30_000 }] }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(rjOf(H.fr[0]).receipt).toMatchObject({ ReceivedCash: 2_400_000, ReceivedCard: 0 })
    expect(r.value.warning).toMatch(/оплата не сходится/)
    expect(errLogs()).not.toEqual([])
  })

  it('незнакомый вид безналичной оплаты считаем картой', async () => {
    fake.preCashier = { do: 'issue', afterMs: 1_000, payments: [{ type: 'CASH', amount: 10_000 }, { type: 'UZCARD', amount: 14_000 }] }
    const r = await sell(one(freeId), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(rjOf(H.fr[0]).receipt).toMatchObject({ ReceivedCash: 1_000_000, ReceivedCard: 1_400_000 })
    expect(r.value.warning).toBeUndefined()
  })

  it('кассир изменил состав, а сервер остатков один раз не ответил — списано по оформленному', async () => {
    fake.preCashier = { do: 'issue', afterMs: 1_000, items: (i) => [{ ...i[0], amount: 1 }], payments: [{ type: 'CASH', amount: 24_000 }] }
    const issue = fake.issue.bind(fake)
    fake.issue = (n: string, c?: any) => {
      issue(n, c)
      H.inv.failReserve = 1
    }
    const r = await sell(two(freeId), cash(5_800_000))
    expect(r.ok, msg(r)).toBe(true)
    expect(stockOf(1)).toMatchObject({ consumed: 1000, reserved: 0 })
    expect(stockOf(2)).toMatchObject({ consumed: 0, reserved: 0 })
  })

  it('пока чек ждал, в смене прибавился возврат — чужой номер чека к продаже не пишем', async () => {
    fake.preCashier = { do: 'nothing' }
    const p = start(one(freeId), cash(2_400_000))
    await vi.advanceTimersByTimeAsync(100_000)
    fake.issue(freeId)
    fake.receipts.push({ ...fake.receipts.at(-1)!, id: ++fake.nextId, kind: 'refund', payCheckNumber: 'другой-R1' })
    const r = await p
    expect(r.ok, msg(r)).toBe(true)
    expect(H.fr[0].receipt_seq).not.toBe(String(fake.nextId))
  })

  it('Pospoint вернул не ту строку — сохраняем ту, что вернул; второй раз она не вернётся', async () => {
    const { row } = await saleFor(
      [cand(A(), 1000, 2_400_000), cand(B(), 1000, 1_000_000)],
      { cashTiyin: 3_400_000, cardTiyin: 0 },
    )
    fake.preCashier = { do: 'issue', afterMs: 1_000, items: () => [{ name: 'Товар-1', amount: 1, price: 24_000 }], payments: [{ type: 'CASH', amount: 24_000 }] }
    const opts = { originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 1, qtyMilli: 1000 }] }
    const r = await settle(M.processRefund(opts))
    expect(r.ok, msg(r)).toBe(true)
    expect(r.value.warning).toMatch(/изменили/)
    expect(JSON.parse(H.refunds[0].refunded_items_snapshot)).toEqual([{ originalItemIndex: 0, qtyMilli: 1000, refundTiyin: 2_400_000 }])
    expect(H.refunds[0]).toMatchObject({ refund_cash_tiyin: 2_400_000, is_partial: 1 })
  })

  it('Pospoint вернул товар, которого в чеке нет, — возврат не пустой, повторить его нельзя', async () => {
    const { row } = await saleFor([cand(A(), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    fake.preCashier = { do: 'issue', afterMs: 1_000, items: () => [{ name: 'Чужой', amount: 1, price: 24_000 }] }
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok, msg(r)).toBe(true)
    expect(r.value.warning).toMatch(/изменили/)
    expect(H.refunds[0]).toMatchObject({ is_partial: 0, refund_cash_tiyin: 2_400_000 })
    expect((await settle(M.processRefund({ originalFiscalId: row.id }))).ok).toBe(false)
    expect(fake.receipts.filter((x) => x.kind === 'refund')).toHaveLength(1)
  })

  it('неверный ключ — чек не пробит, документ свободен', async () => {
    fake.key = 'ДРУГОЙ'
    const r = await sell(one(freeId), cash(2_400_000))
    expect(msg(r)).toMatch(/ключ кассы/)
    expect(await pendingNames()).toEqual([])
  })

  it('чек со старой схемы без ответа, а Pospoint уже новый — предчек с этим номером сохраняем', async () => {
    fake.scheme = 'old'
    fake.inject('registerSaleFull', { kind: 'commit-hang' })
    fake.inject('getReceiptByPayCheckNumber', { kind: 'hang' }, { kind: 'hang' }, { kind: 'hang' })
    const b = one(freeId)
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    fake.scheme = 'pre'
    // Предчека с таким номером нет — решает кассир, второй чек не уходит.
    const r2 = await sell(b, { ...cash(2_400_000), msReceiptId: r1.msReceiptId })
    expect(r2.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(fake.count('sendPreReceipt')).toBe(0)
    expect((await pendingOf(freeId)).pre).toBeUndefined()
  })

  // ── Возвраты ──

  const sold = async (lines = [cand(A(), 2000, 4_800_000), cand(B(), 1000, 1_000_000)]) => {
    fake.preCashier = { do: 'issue', afterMs: 1_000 }
    const total = lines.reduce((t, l) => t + l.priceTiyin - l.discountTiyin, 0)
    return saleFor(lines, { cashTiyin: total, cardTiyin: 0 })
  }

  it('возврат всего чека — по нашему номеру продажи, без строк', async () => {
    const { row, sale } = await sold()
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok, msg(r)).toBe(true)
    const sent = fake.calls.find((c) => c.method === 'sendRefundPreReceipt')!.params
    expect(sent).toEqual({ payCheckNumber: `${sale.payCheckNumber}-R1`, salePayCheckNumber: sale.payCheckNumber })
    expect(H.refunds).toHaveLength(1)
    expect(H.refunds[0]).toMatchObject({ is_partial: 0, refund_cash_tiyin: 5_800_000, refund_card_tiyin: 0 })
    expect(H.refunds[0].fiscal_sign).toBe(`pospoint:${sale.payCheckNumber}-R1`)
    expect(stockOf(1).consumed).toBe(0)
    expect(H.prints).toEqual([])
    expect(r.value.warning).toBeUndefined()
  })

  it('частичный возврат — строка по нашему артикулу; деньги вернули картой — так и сохраняем', async () => {
    const { row } = await sold()
    fake.preCashier = { do: 'issue', afterMs: 1_000, payments: [{ type: 'CARD', amount: 24_000 }] }
    const r = await settle(M.processRefund({ originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 0, qtyMilli: 1000 }] }))
    expect(r.ok, msg(r)).toBe(true)
    expect(fake.calls.find((c) => c.method === 'sendRefundPreReceipt')!.params.items).toEqual([{ sku: 'tb-9001', amount: 1 }])
    expect(H.refunds[0]).toMatchObject({ is_partial: 1, refund_cash_tiyin: 0, refund_card_tiyin: 2_400_000 })
    expect(r.value.warning).toBeUndefined()
  })

  it('возвращали весь чек, а кассир оставил одну штуку — у нас частичный возврат, остаток вернуть можно', async () => {
    const { row } = await sold()
    fake.preCashier = { do: 'issue', afterMs: 1_000, items: (i) => [{ ...i[0], amount: 1 }], payments: [{ type: 'CASH', amount: 24_000 }] }
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok, msg(r)).toBe(true)
    expect(H.refunds[0]).toMatchObject({ is_partial: 1, refund_cash_tiyin: 2_400_000 })
    expect(JSON.parse(H.refunds[0].refunded_items_snapshot)).toEqual([{ originalItemIndex: 0, qtyMilli: 1000, refundTiyin: 2_400_000 }])
    expect(r.value.warning).toMatch(/возврат изменили/)
    fake.preCashier = { do: 'issue', afterMs: 1_000 }
    const rest = await settle(
      M.processRefund({
        originalFiscalId: row.id,
        selectedItems: [
          { originalItemIndex: 0, qtyMilli: 1000 },
          { originalItemIndex: 1, qtyMilli: 1000 },
        ],
      }),
    )
    expect(rest.ok, msg(rest)).toBe(true)
    expect(H.refunds).toHaveLength(2)
  })

  it('чек старой схемы возвращается предчеком по его номеру; ИКПУ повторяется — строка по названию', async () => {
    fake.scheme = 'old'
    const lines = [cand(A(), 1000, 2_400_000), cand(esf(2, { name: 'Другой' }), 1000, 1_000_000)]
    const { row, sale } = await saleFor(lines, { cashTiyin: 3_400_000, cardTiyin: 0 })
    fake.scheme = 'pre'
    fake.preCashier = { do: 'issue', afterMs: 1_000 }
    const r = await settle(M.processRefund({ originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 1, qtyMilli: 1000 }] }))
    expect(r.ok, msg(r)).toBe(true)
    const sent = fake.calls.find((c) => c.method === 'sendRefundPreReceipt')!.params
    expect(sent.saleId).toBe(sale.id)
    expect(H.refunds[0]).toMatchObject({ refund_cash_tiyin: 1_000_000 })
    expect(fake.receipts.at(-1)!.params.items[0].name).toBe('Другой')
  })

  it('чек старой схемы, а под его номером в Pospoint теперь чужой — весь чек не вернётся', async () => {
    fake.scheme = 'old'
    const { row, sale } = await saleFor([cand(A(), 1000, 2_400_000)], { cashTiyin: 2_400_000, cardTiyin: 0 })
    fake.scheme = 'pre'
    fake.preCashier = { do: 'issue', afterMs: 1_000 }
    sale.params.items = [{ name: 'Чужой', mxik: MX_C, amount: 1, price: 24_000 }]
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.ok).toBe(false)
    expect(fake.receipts.filter((x) => x.kind === 'refund')).toHaveLength(0)
    expect(H.refunds).toHaveLength(0)
    expect(await pendingNames()).toEqual([])
  })

  it('Pospoint стёр чек продажи — возврат не прошёл, сказано почему, документ свободен', async () => {
    const { row } = await sold()
    fake.receipts.length = 0
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(r.error).not.toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    expect(msg(r)).toMatch(/не нашёл чек продажи/)
    expect(await pendingNames()).toEqual([])
  })

  it('возврат отклонён — не сохранён, повторить можно', async () => {
    const { row } = await sold()
    fake.preCashier = { do: 'reject', afterMs: 1_000 }
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(msg(r)).toMatch(/Возврат отклонён/)
    expect(H.refunds).toHaveLength(0)
    expect(await pendingNames()).toEqual([])
    fake.preCashier = { do: 'issue', afterMs: 1_000 }
    expect((await settle(M.processRefund({ originalFiscalId: row.id }))).ok).toBe(true)
    expect(H.refunds).toHaveLength(1)
  })

  it('возврат отложен, не дождались, оформлен позже — сохраняется один раз', async () => {
    const { row, sale } = await sold()
    fake.preCashier = { do: 'postpone', afterMs: 1_000 }
    const p = settle(M.processRefund({ originalFiscalId: row.id }))
    await vi.advanceTimersByTimeAsync(20_000)
    M.auto.stopPospointWait()
    expect((await p).error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    const key = `${sale.payCheckNumber}-R1`
    fake.issue(key)
    expect((await settle(M.settle.settlePendingAttempt(key))).value).toMatchObject({ status: 'saved' })
    expect(H.refunds).toHaveLength(1)
    expect(stockOf(1).consumed).toBe(0)
  })

  it('чек предчеком, а Pospoint вернули на старую схему — возврат отправляем оформлять в Pospoint', async () => {
    const { row } = await sold()
    fake.scheme = 'old'
    const r = await settle(M.processRefund({ originalFiscalId: row.id }))
    expect(msg(r)).toMatch(/прямо в Pospoint/)
    expect(fake.count('registerRefundFull')).toBe(0)
  })
})

// ── Фоновая проверка ────────────────────────────────────────────────────────

describe('фоновая проверка Pospoint', () => {
  afterEach(() => M.sync._resetPospointHealthForTests())
  const attempt = (at: number, over: Record<string, unknown> = {}) => ({
    kind: 'sale',
    inputFp: '',
    requestJson: '{}',
    snapshot: null,
    at,
    ...over,
  })

  it('непробитую попытку снимает, пробитую — 🚨 один раз, «ФМ мог подписать» — держит', async () => {
    const now = Date.now()
    const old = now - 11 * 60_000
    await M.pp.setPendingAttempt('doc-absent', attempt(old))
    await M.pp.setPendingAttempt('doc-signed', attempt(old, { fmMaySigned: true }))
    await M.pp.setPendingAttempt('doc-fresh', attempt(now))
    fake.receipts.push({
      id: 900,
      kind: 'sale',
      payCheckNumber: 'doc-found',
      params: {},
      answer: { id: 900, fiscalSign: 'S900', fmNo: 'LG', time: now, url: 'u' },
      shift: 1,
    })
    await M.pp.setPendingAttempt('doc-found', attempt(old))

    await settle(M.sync.runPospointFmOnce())
    expect(await pendingNames()).toEqual(['doc-found', 'doc-fresh', 'doc-signed'])
    expect(alarms().filter((l) => l.message.includes('doc-found'))).toHaveLength(1)
    expect(alarms().filter((l) => l.message.includes('doc-signed'))).toHaveLength(1)
    expect(M.sync.getPospointHealth().pending).toBe(3)

    await settle(M.sync.runPospointFmOnce())
    expect(alarms().filter((l) => l.message.includes('doc-found'))).toHaveLength(1)
    expect(alarms().filter((l) => l.message.includes('doc-signed'))).toHaveLength(1)
  })

  it('кассир не повторил чек с неизвестным исходом — проверка сохраняет его сама, без печати', async () => {
    fake.inject('registerSaleFull', { kind: 'commit-hang' })
    fake.inject('getReceiptByPayCheckNumber', ...hang3())
    const b = mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-bg')
    const r1 = await sell(b, cash(2_400_000))
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    const printsBefore = H.prints.length

    vi.setSystemTime(Date.now() + 11 * 60_000)
    await settle(M.sync.runPospointFmOnce())
    expect(fake.count('registerSaleFull')).toBe(1)
    expect(H.fr).toHaveLength(1)
    expect(H.fr[0].fiscal_sign).toBe(fake.sales()[0]!.answer.fiscalSign)
    expect(H.ms[0].status).toBe('fiscalized')
    expect(H.inv.stock.get(9001)!.consumed).toBe(1000)
    expect(H.prints.length).toBe(printsBefore)
    expect(await pendingNames()).toEqual([])
    expect(alarms()).toEqual([])
  })

  it('тестовый режим включили — найденную попытку фоном не «сохраняет» и ничего не печатает', async () => {
    fake.inject('registerSaleFull', { kind: 'commit-hang' })
    fake.inject('getReceiptByPayCheckNumber', ...hang3())
    const r1 = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)], 'doc-test'), cash(2_400_000))
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)
    H.settings.set(SettingKey.TestMode, 'true')
    const printsBefore = H.prints.length
    vi.setSystemTime(Date.now() + 11 * 60_000)
    await settle(M.sync.runPospointFmOnce())
    expect(await pendingNames()).toEqual(['doc-test'])
    expect(H.fr).toHaveLength(0)
    expect(H.prints.length).toBe(printsBefore)
    expect(H.logs.some((l) => /сохранён фоновой проверкой/.test(l.message))).toBe(false)
  })

  it('кассир не повторил возврат с неизвестным исходом — проверка сохраняет его сама', async () => {
    const { row, sale } = await saleFor([cand(esf(1), 2000, 4_800_000)], { cashTiyin: 4_800_000, cardTiyin: 0 })
    fake.inject('registerRefundFull', { kind: 'commit-hang' })
    fake.inject('getReceiptByPayCheckNumber', ...hang3())
    const r1 = await settle(M.processRefund({ originalFiscalId: row.id, selectedItems: [{ originalItemIndex: 0, qtyMilli: 1000 }] }))
    expect(r1.error).toBeInstanceOf(M.pp.PospointOutcomeUnknownError)

    vi.setSystemTime(Date.now() + 11 * 60_000)
    await settle(M.sync.runPospointFmOnce())
    expect(fake.count('registerRefundFull')).toBe(1)
    expect(H.refunds).toHaveLength(1)
    expect(H.refunds[0].fiscal_sign).toBe(fake.refundsOf(sale.id)[0]!.answer.fiscalSign)
    expect(H.refunds[0].is_partial).toBe(1)
    expect(await pendingNames()).toEqual([])
  })

  it('пока кассир пробивает чек, журнал не трогает', async () => {
    await M.pp.setPendingAttempt('doc-busy', attempt(Date.now() - 11 * 60_000))
    await M.pp.runPospointForeground(async () => {
      await settle(M.sync.runPospointFmOnce())
    })
    expect(await pendingNames()).toEqual(['doc-busy'])
  })

  it('кратковременный сбой связи не стирает известную проблему с ФМ из панели', async () => {
    fake.fmConnected = false
    await settle(M.sync.runPospointFmOnce())
    expect(M.sync.getPospointHealth().state).toBe('fm-disconnected')
    fake.down = true
    await settle(M.sync.runPospointHealthOnce())
    expect(M.sync.getPospointHealth().state).toBe('down')
    fake.down = false
    await settle(M.sync.runPospointHealthOnce())
    expect(M.sync.getPospointHealth().state).toBe('fm-disconnected')
  })

  it('число незавершённых попыток в панели обновляется каждую минуту', async () => {
    await M.pp.setPendingAttempt('doc-p', attempt(Date.now()))
    await settle(M.sync.runPospointHealthOnce())
    expect(M.sync.getPospointHealth().pending).toBe(1)
  })

  it('ключ не принят — состояние bad-key и error на сервер', async () => {
    fake.key = 'OTHER'
    await settle(M.sync.runPospointFmOnce())
    expect(M.sync.getPospointHealth().state).toBe('bad-key')
    expect(errLogs().some((l) => /не принял ключ/.test(l.message))).toBe(true)
  })

  it('сразу после переключения ФМ фоном не трогаем; после первого чека кассира — смотрим', async () => {
    H.settings.set(SettingKey.PospointFmHandedOver, '')
    await settle(M.sync.runPospointFmOnce())
    expect(fake.count('checkFmStatus')).toBe(0)
    expect(fake.count('syncWithOfd')).toBe(0)
    expect(M.sync.getPospointHealth().state).toBe('up')

    const r = await sell(mkBuild([cand(esf(1), 1000, 2_400_000)]), cash(2_400_000))
    expect(r.ok, msg(r)).toBe(true)
    await settle(M.sync.runPospointFmOnce())
    expect(fake.count('checkFmStatus')).toBe(1)
  })

  it('до передачи ФМ неверный ключ всё равно виден в панели', async () => {
    H.settings.set(SettingKey.PospointFmHandedOver, '')
    fake.key = 'OTHER'
    await settle(M.sync.runPospointFmOnce())
    expect(M.sync.getPospointHealth().state).toBe('bad-key')
    expect(fake.count('checkFmStatus')).toBe(0)
  })

  it('тестовый ключ — состояние test-key, касса не опрашивается', async () => {
    H.settings.set(SettingKey.PospointKey, TEST_KEY)
    await settle(M.sync.runPospointFmOnce())
    expect(M.sync.getPospointHealth().state).toBe('test-key')
    expect(fake.calls).toHaveLength(0)
  })

  it('неотправленные чеки: время, с которого висят, переживает перезапуск; через сутки — 🚨', async () => {
    fake.unsent = 3
    fake.ofdNoProgress = true
    await settle(M.sync.runPospointFmOnce())
    const since = Number(H.settings.get(SettingKey.PospointUnsentSince))
    expect(since).toBeGreaterThan(0)
    expect(M.sync.getPospointHealth()).toMatchObject({ state: 'up', unsent: 3, unsentSince: since })

    M.sync._resetPospointHealthForTests() // перезапуск программы
    vi.setSystemTime(Date.now() + 25 * 3600_000)
    await settle(M.sync.runPospointFmOnce())
    expect(Number(H.settings.get(SettingKey.PospointUnsentSince))).toBe(since)
    expect(alarms().some((l) => /больше суток/.test(l.message))).toBe(true)
  })

  it('программа закрыта — «не отвечает»; error на сервер только после трёх проверок подряд', async () => {
    fake.down = true
    await settle(M.sync.runPospointHealthOnce())
    await settle(M.sync.runPospointHealthOnce())
    expect(M.sync.getPospointHealth().state).toBe('down')
    expect(errLogs()).toEqual([])
    await settle(M.sync.runPospointHealthOnce())
    expect(errLogs().some((l) => /не отвечает/.test(l.message))).toBe(true)
  })
})

// ── Переключение программы фискализации ─────────────────────────────────────

// ── Pospoint не принимает чеки: причина и самопочинка ───────────────────────

/**
 * Компьютер кассы глазами Rust-команд: netstat (6461 слушается, только пока
 * Pospoint «поднят» — fake.down = false), tasklist (Pospoint.exe запущен) и
 * окно Pospoint с переключателем «Режим интеграции».
 */
function fakeWindows(
  opts: { switchOn?: boolean; noSwitch?: boolean; onStartsServer?: boolean; onVanishes?: boolean } = {},
) {
  const st = {
    switchOn: opts.switchOn ?? true,
    calls: [] as string[],
    /** Что показывала полоса «касса сама включает…» в момент каждого вызова. */
    healingSeen: [] as Array<[string, boolean]>,
    args: [] as any[],
  }
  H.invoke = async (cmd: string, args?: any) => {
    if (cmd === 'pospoint_probe_raw') {
      const lines = ['  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1052']
      if (!fake.down) lines.push('  TCP    127.0.0.1:6461         0.0.0.0:0              LISTENING       8812')
      return {
        supported: true,
        netstat: lines.join('\r\n'),
        tasklist: '"Pospoint.exe","8812","Console","1","245 300 K","Running","DESKTOP\\Kassa","0:01:23","Pospoint"',
        uptime_sec: 1200,
        error: null,
      }
    }
    if (cmd === 'pospoint_ui') {
      st.calls.push(args.mode)
      st.args.push(args)
      st.healingSeen.push([args.mode, !!M.sync.getPospointHealth().healing])
      let action = 'none'
      if ((args.mode === 'off' || args.mode === 'invoke') && !fake.down) {
        action = 'port-listening'
      } else if (args.mode === 'off') {
        action = st.switchOn ? 'toggled-off' : 'already-off'
        st.switchOn = false
        fake.down = true
      } else if (args.mode === 'on' && !opts.onVanishes) {
        action = st.switchOn ? 'already-on' : 'toggled-on'
        if (!st.switchOn && opts.onStartsServer !== false) fake.down = false
        st.switchOn = true
      }
      const el = { name: 'Режим интеграции', type: 'ControlType.CheckBox', pattern: 'toggle', state: st.switchOn ? 'on' : 'off', enabled: true }
      return JSON.stringify({
        ok: true,
        windows: [{ pid: 8812, title: 'Pospoint', process: 'Pospoint' }],
        candidates: opts.noSwitch ? [] : [el],
        sample: opts.noSwitch ? [{ name: 'Продажа', type: 'ControlType.Button', pattern: 'invoke' }] : [],
        action,
        ...(action !== 'none' && action !== 'port-listening' ? { after: el } : {}),
      })
    }
    throw new Error(`unknown command ${cmd}`)
  }
  return st
}

describe('Pospoint не принимает чеки — причина и самопочинка', () => {
  afterEach(() => M.sync._resetPospointHealthForTests())
  const status = () => H.logs.filter((l) => l.source === 'pospoint.status')
  const down3 = async () => {
    for (let i = 0; i < 3; i++) await settle(M.sync.runPospointHealthOnce())
  }

  it('открыт, а приём чеков выключен (Хазрати) — касса сама выключает и включает режим; кассиру ни одной ошибки', async () => {
    fake.down = true
    const w = fakeWindows({ switchOn: true })
    await settle(M.sync.runPospointHealthOnce())
    await settle(M.sync.runPospointHealthOnce())
    expect(w.calls).toEqual([]) // до подтверждения сбоя — не трогаем
    await settle(M.sync.runPospointHealthOnce())
    expect(w.calls).toEqual(['find', 'off', 'on', 'find'])
    // Нажимаем — только по найденному переключателю и с портом кассы.
    expect(w.args[1]).toMatchObject({ mode: 'off', port: 6461, target: { name: 'Режим интеграции', type: 'ControlType.CheckBox' } })
    // «Касса сама включает…» — не во время поиска, а когда правда нажимаем.
    expect(w.healingSeen).toEqual([
      ['find', false],
      ['off', true],
      ['on', true],
      ['find', true],
    ])
    expect(M.sync.getPospointHealth()).toMatchObject({ state: 'up', autoHealed: true, downConfirmed: false, healing: false })
    expect(M.sync.getPospointHealth().recoveredAt).toBeTruthy()
    expect(errLogs()).toEqual([])
    expect(status().map((l) => l.details?.event)).toEqual(['healed', 'up'])
    expect(status()[0]!.details).toMatchObject({ kind: 'not-listening', uptimeMin: 20 })
    expect(status()[1]!.message).toMatch(/починила касса/)
  })

  it('после входа по паролю режим выключен — касса просто включает', async () => {
    fake.down = true
    const w = fakeWindows({ switchOn: false })
    await down3()
    expect(w.calls).toEqual(['find', 'on', 'find'])
    expect(M.sync.getPospointHealth().state).toBe('up')
  })

  it('переключатель не найден — error с причиной и образцом окна; кассиру — точное действие', async () => {
    fake.down = true
    const w = fakeWindows({ noSwitch: true })
    await down3()
    expect(w.calls).toEqual(['find'])
    expect(w.healingSeen).toEqual([['find', false]])
    const h = M.sync.getPospointHealth()
    expect(h).toMatchObject({ state: 'down', downConfirmed: true, healing: false })
    expect(h.diagnosis?.kind).toBe('not-listening')
    const e = errLogs().filter((l) => l.source === 'pospoint.status')
    expect(e).toHaveLength(1)
    expect(e[0]!.message).toMatch(/приём чеков выключен/)
    expect(e[0]!.details).toMatchObject({ event: 'down', kind: 'not-listening' })
    // Образец кнопок окна — без надписей (там бывают товары и имя кассира).
    expect(e[0]!.details.ui.sample[0]).toMatchObject({ type: 'ControlType.Button', nameLen: 7 })
    expect(JSON.stringify(e[0]!.details)).not.toMatch(/Продажа/)
    // Кассир нажал «Фискализировать» — причина и что сделать, а не общий текст.
    const err = M.pp.toUserError(new M.ppc.PospointUnavailableError('registerSaleFull', 'нет ответа на /health'), 'sale')
    expect(err.message).toMatch(/приём чеков выключен\. В Pospoint выключите и включите «Режим интеграции»/)
  })

  it('кассир починил сам — «снова принимает чеки» с простоем, касса себе не приписывает', async () => {
    fake.down = true
    fakeWindows({ noSwitch: true })
    await down3()
    vi.setSystemTime(Date.now() + 5 * 60_000)
    fake.down = false
    await settle(M.sync.runPospointHealthOnce())
    const up = status().find((l) => l.details?.event === 'up')
    expect(up?.message).toMatch(/снова принимает чеки \(простой \d+ мин\)/)
    expect(up?.details).toMatchObject({ autoHealed: false, kind: 'not-listening' })
    expect(M.sync.getPospointHealth()).toMatchObject({ state: 'up', autoHealed: false, diagnosis: null })
  })

  it('самопочинка выключена в настройках — только причина, ничего не нажимаем', async () => {
    H.settings.set(SettingKey.PospointAutoHeal, 'false')
    fake.down = true
    const w = fakeWindows()
    await down3()
    expect(w.calls).toEqual([])
    expect(M.sync.getPospointHealth().diagnosis?.kind).toBe('not-listening')
    expect(errLogs().some((l) => l.source === 'pospoint.status' && /приём чеков выключен/.test(l.message))).toBe(true)
  })

  it('не помогло — повтор не раньше чем через 3 минуты и не больше трёх раз за сбой; режим остаётся включённым', async () => {
    fake.down = true
    const w = fakeWindows({ switchOn: true, onStartsServer: false })
    await down3()
    const offs = () => w.calls.filter((m) => m === 'off').length
    expect(offs()).toBe(1)
    await settle(M.sync.runPospointHealthOnce()) // через 10 секунд — не повторяем
    expect(offs()).toBe(1)
    for (let k = 0; k < 5; k++) {
      vi.setSystemTime(Date.now() + 3 * 60_000 + 1_000)
      await settle(M.sync.runPospointHealthOnce())
    }
    expect(offs()).toBe(3)
    expect(w.switchOn).toBe(true)
    expect(errLogs().filter((l) => l.details?.event === 'heal-failed')).toHaveLength(2)
    expect(M.sync.getPospointHealth()).toMatchObject({ state: 'down', downConfirmed: true })
  })

  it('переключатель не найден — окно смотрим не чаще раза в 3 минуты, «Проверить» — сразу', async () => {
    fake.down = true
    const w = fakeWindows({ noSwitch: true })
    await down3()
    expect(w.calls).toEqual(['find'])
    for (let i = 0; i < 6; i++) await settle(M.sync.runPospointHealthOnce()) // ещё минута по 10 секунд
    expect(w.calls).toEqual(['find'])
    await settle(M.sync.recheckPospointNow()) // кассир нажал «Проверить»
    expect(w.calls).toEqual(['find', 'find'])
    vi.setSystemTime(Date.now() + 3 * 60_000 + 1_000)
    await settle(M.sync.runPospointHealthOnce())
    expect(w.calls).toEqual(['find', 'find', 'find'])
    expect(w.healingSeen.every(([, h]) => !h)).toBe(true)
  })

  it('«вкл» не подтвердилось — кассиру: режим мог остаться выключенным, проверьте значок', async () => {
    fake.down = true
    fakeWindows({ switchOn: true, onVanishes: true })
    await down3()
    const h = M.sync.getPospointHealth()
    expect(h.state).toBe('down')
    expect(h.diagnosis?.title).toMatch(/мог остаться выключенным/)
    expect(h.diagnosis?.action).toMatch(/включите его/)
    const e = errLogs().find((l) => l.source === 'pospoint.status')
    expect(e?.details).toMatchObject({ leftUnsure: true })
  })

  it('долгий сбой, починить не выходит — не больше 3 нажатий за весь сбой, и через час тоже', async () => {
    fake.down = true
    const w = fakeWindows({ switchOn: true, onStartsServer: false })
    await down3()
    for (let k = 0; k < 12; k++) {
      // 12 × 15 минут = 3 часа: часовой лимит обнулится, а лимит на сбой — нет
      vi.setSystemTime(Date.now() + 15 * 60_000)
      await settle(M.sync.runPospointHealthOnce())
    }
    expect(w.calls.filter((m) => m === 'off')).toHaveLength(3)
    expect(w.switchOn).toBe(true)
  })

  it('Pospoint «мигает» — нажимаем не больше 3 раз в час по всем сбоям', async () => {
    const w = fakeWindows({ switchOn: true })
    for (let k = 0; k < 5; k++) {
      fake.down = true
      w.switchOn = true // режим «включён», а сервер упал
      await down3()
      if (fake.down) {
        // касса не стала чинить (лимит) — кассир поднял сам
        fake.down = false
      }
      await settle(M.sync.runPospointHealthOnce())
      expect(M.sync.getPospointHealth().state).toBe('up')
      vi.setSystemTime(Date.now() + 5 * 60_000)
    }
    expect(w.calls.filter((m) => m === 'off')).toHaveLength(3)
  })

  it('сбоев много — подробных записей не больше 6 в час', async () => {
    H.settings.set(SettingKey.PospointAutoHeal, 'false')
    fakeWindows()
    for (let k = 0; k < 9; k++) {
      fake.down = true
      await down3()
      fake.down = false
      await settle(M.sync.runPospointHealthOnce())
      vi.setSystemTime(Date.now() + 2 * 60_000)
    }
    const ev = (e: string) => status().filter((l) => l.details?.event === e).length
    expect(ev('down')).toBe(6)
    expect(ev('up')).toBe(6)
  })

  it('Pospoint работает — раз в сутки запоминаем программу и видно ли переключатель, ничего не нажимая', async () => {
    const w = fakeWindows()
    await settle(M.sync.runPospointHealthOnce())
    expect(H.settings.get(SettingKey.PospointProcess)).toBe('Pospoint.exe')
    expect(w.calls).toEqual(['find'])
    const id = status().find((l) => l.details?.event === 'identity')
    expect(id?.message).toMatch(/Pospoint\.exe; переключатель «Режим интеграции» виден \(toggle, on\)/)
    expect(JSON.stringify(id?.details)).not.toMatch(/Kassa/) // пользователя Windows не шлём
    await settle(M.sync.runPospointHealthOnce())
    expect(w.calls).toEqual(['find'])
  })

  it('пока Pospoint лежит, проверяем каждые 10 секунд; ожил — снова раз в минуту', async () => {
    let n = 0
    const orig = fake.fetch
    H.fetch = (u: string, i?: any) => {
      if (String(u).endsWith('/health')) n++
      return orig(u, i)
    }
    fake.down = true
    M.sync.ensurePospointSyncStarted()
    await vi.advanceTimersByTimeAsync(65_000)
    expect(n).toBeGreaterThanOrEqual(7)
    fake.down = false
    await vi.advanceTimersByTimeAsync(15_000)
    n = 0
    await vi.advanceTimersByTimeAsync(120_000)
    expect(n).toBeLessThanOrEqual(3)
  })
})

describe('переключение кассы на другую программу', () => {
  let R: typeof import('../switch-readiness')
  beforeEach(async () => {
    R = await import('../switch-readiness')
  })

  const reply = (payload: unknown, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
    json: async () => payload,
  })

  function epos(state: { zOpen?: boolean; unsent?: number; down?: boolean; blank?: boolean }) {
    H.fetch = async (url: string, init?: any) => {
      if (state.down) throw new Error('error sending request for url (http://127.0.0.1:6461/pospoint)')
      const body = JSON.parse(String(init.body))
      if (body.method === 'Api.GetZReportInfo') {
        return reply({ jsonrpc: '2.0', id: body.id, result: state.blank
            ? { OpenTime: '', CloseTime: '', Number: 546 }
            : { OpenTime: '2026-11-09 09:00:00', CloseTime: state.zOpen ? '' : '2026-11-09 21:00:00', Number: 7 } })
      }
      if (body.method === 'Api.GetUnsentCount') {
        return reply({ jsonrpc: '2.0', id: body.id, result: { Count: state.unsent ?? 0, TerminalID: 'T' } })
      }
      throw new Error(`unexpected ${body.method} ${url}`)
    }
  }

  it('E-POS: смена закрыта, всё отправлено — можно', async () => {
    epos({})
    expect(await R.checkSwitchReadiness('epos', 'pospoint')).toEqual({ status: 'ready', notes: [] })
  })

  it('E-POS после закрытия отдаёт пустую запись смены (без времени) — это закрытая смена', async () => {
    epos({ blank: true })
    expect(await R.checkSwitchReadiness('epos', 'pospoint')).toEqual({ status: 'ready', notes: [] })
  })

  it('E-POS: открытая смена и неотправленные чеки — нельзя, с причинами', async () => {
    epos({ zOpen: true, unsent: 4 })
    const r = await R.checkSwitchReadiness('epos', 'pospoint')
    expect(r.status).toBe('blocked')
    expect((r as { reasons: string[] }).reasons.join(' ')).toMatch(/Закройте смену.*не отправлено в ОФД чеков: 4/s)
  })

  it('E-POS не отвечает — «не удалось проверить», решает кассир', async () => {
    epos({ down: true })
    expect((await R.checkSwitchReadiness('epos', 'pospoint')).status).toBe('unreachable')
  })

  it('FiscalDriveService: сначала отправляет накопленное, потом проверяет ФМ', async () => {
    H.settings.set(SettingKey.FiscalDriveFactoryId, 'LG4')
    const paths: string[] = []
    let memory = 6
    H.fetch = async (url: string) => {
      const path = new URL(url).pathname
      paths.push(path)
      if (path.includes('/Sync/FullReceipts')) {
        const sent = memory
        memory = 0
        return reply({ Items: new Array(sent).fill({}), SuccessfulsCount: sent })
      }
      if (path.includes('/Sync/ZReports')) return reply({ Items: [], SuccessfulsCount: 0 })
      if (path.includes('/ZReport/Info')) return reply({ CloseTime: '2026-11-09 21:00:00' })
      if (path.includes('/FiscalMemory/Info')) return reply({ ReceiptsCount: memory, ZReportsCount: 243 })
      throw new Error(`unexpected ${url}`)
    }
    const r = await R.checkSwitchReadiness('fiscaldrive', 'pospoint')
    expect(r.status).toBe('ready')
    expect((r as { notes: string[] }).notes.join(' ')).toMatch(/чеков 6/)
    expect(paths.findIndex((p) => p.includes('Sync'))).toBeLessThan(paths.findIndex((p) => p.includes('FiscalMemory')))
  })

  it('FiscalDriveService: в ФМ остались чеки — нельзя', async () => {
    H.settings.set(SettingKey.FiscalDriveFactoryId, 'LG4')
    H.fetch = async (url: string) => {
      const path = new URL(url).pathname
      if (path.includes('/Sync/')) return reply({ Items: [], SuccessfulsCount: 0 })
      if (path.includes('/ZReport/Info')) return reply({ CloseTime: '2026-11-09 21:00:00' })
      if (path.includes('/FiscalMemory/Info')) return reply({ ReceiptsCount: 2, ZReportsCount: 1 })
      throw new Error(`unexpected ${url}`)
    }
    const r = await R.checkSwitchReadiness('fiscaldrive', 'pospoint')
    expect(r.status).toBe('blocked')
    expect((r as { reasons: string[] }).reasons.join(' ')).toMatch(/чеки: 2/)
  })

  it('E-POS занят (не ответил вовремя) — «подождите», а не «выключен»', async () => {
    H.fetch = (_url: string, init?: any) =>
      new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('Request cancelled'))))
    const r = await settle(R.checkSwitchReadiness('epos', 'pospoint'))
    expect(r.value.status).toBe('blocked')
    expect(r.value.reasons.join(' ')).toMatch(/Подождите минуту/)
  })

  it('FiscalDriveService: сбой запроса смены — не «смена закрыта»', async () => {
    H.settings.set(SettingKey.FiscalDriveFactoryId, 'LG4')
    H.fetch = async (url: string) => {
      const path = new URL(url).pathname
      if (path.includes('/Sync/')) return reply({ Items: [], SuccessfulsCount: 0 })
      if (path.includes('/ZReport/Info')) return reply('Internal Server Error', 500)
      if (path.includes('/FiscalMemory/Info')) return reply({ ReceiptsCount: 0, ZReportsCount: 0 })
      throw new Error(`unexpected ${url}`)
    }
    expect((await R.checkSwitchReadiness('fiscaldrive', 'pospoint')).status).toBe('blocked')
  })

  it('E-POS отвечает ошибкой (так выглядит и отключённый) — проверить нельзя, решает кассир', async () => {
    H.fetch = async (_url: string, init?: any) => {
      const body = JSON.parse(String(init.body))
      return reply({ jsonrpc: '2.0', id: body.id, error: { code: 500, message: 'service disabled' } })
    }
    const r = await R.checkSwitchReadiness('epos', 'pospoint')
    expect(r.status).toBe('blocked')
    expect((r as { unverified?: string }).unverified).toMatch(/E-POS ответил ошибкой/)
  })

  it('E-POS: открытая смена — обхода нет', async () => {
    epos({ zOpen: true })
    const r = await R.checkSwitchReadiness('epos', 'pospoint')
    expect((r as { unverified?: string }).unverified).toBeUndefined()
  })

  it('обратно с Pospoint: есть попытки с неизвестным исходом — нельзя, даже если Pospoint выключен', async () => {
    await M.pp.setPendingAttempt('doc-x', { kind: 'sale', inputFp: '', requestJson: '{}', snapshot: null, at: Date.now() })
    fake.down = true
    const r = await R.checkSwitchReadiness('pospoint', 'epos')
    expect(r.status).toBe('blocked')
    expect((r as { reasons: string[] }).reasons.join(' ')).toMatch(/doc-x/)
  })

  it('обратно с Pospoint: открытая смена — нельзя', async () => {
    fake.shiftOpen = true
    const r = await R.checkSwitchReadiness('pospoint', 'epos')
    expect(r.status).toBe('blocked')
    expect((r as { reasons: string[] }).reasons.join(' ')).toMatch(/Закройте смену/)
  })
})
