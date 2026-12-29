import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { AlertCircle, CheckCircle2, Loader2, ScanLine, X } from 'lucide-react'
import { Button, Input, Modal } from '@/components/ui'
import { cn } from '@/lib/cn'
import {
  answerMarkCodes,
  cancelMarkCodes,
  getMarkRequest,
  MARK_GS,
  subscribeMarkRequest,
  type MarkCodes,
  type MarkLine,
  type MarkRequest,
} from '@/lib/epos/marking'
import { checkMarkCode } from '@/lib/epos/marking-check'

/**
 * «Отсканируйте код маркировки»: чек или возврат с маркированным товаром дальше
 * этого окна без кодов не идёт. Закрыл окно — ничего не отправлено.
 */
export function MarkCodesDialog() {
  // Номер — чтобы новый запрос начинал с чистого окна, без кодов прошлого.
  const [asked, setAsked] = useState<{ n: number; request: MarkRequest | null }>({ n: 0, request: null })
  useEffect(() => {
    const sync = () => {
      const request = getMarkRequest()
      setAsked((a) => (a.request === request ? a : { n: a.n + 1, request }))
    }
    sync()
    return subscribeMarkRequest(sync)
  }, [])
  return asked.request ? <ScanDialog key={asked.n} request={asked.request} /> : null
}

function ScanDialog({ request }: { request: MarkRequest }) {
  const sale = request.kind === 'sale'
  const { lines } = request
  const [codes, setCodes] = useState<MarkCodes>({})
  const [picked, setPicked] = useState(lines[0]!.index)
  const [value, setValue] = useState('')
  const [checking, setChecking] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [caps, setCaps] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  // Сканер быстрее налоговой: следующий код может прийти, пока проверяется
  // прошлый, — проверяем по очереди и всегда по свежему списку.
  const latest = useRef({ codes, picked })
  latest.current = { codes, picked }
  const queue = useRef<Promise<void>>(Promise.resolve())
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    // Кликнули мимо поля — сканер всё равно должен попасть в него.
    const toInput = (e: globalThis.KeyboardEvent) => {
      if (e.key.length === 1 && e.key !== ' ' && document.activeElement !== input.current) input.current?.focus()
    }
    window.addEventListener('keydown', toInput, true)
    return () => {
      open.current = false
      window.removeEventListener('keydown', toInput, true)
    }
  }, [])

  const left = (l: MarkLine, c: MarkCodes = codes) => l.need - (c[l.index]?.length ?? 0)
  const current = lines.find((l) => l.index === picked && left(l) > 0) ?? lines.find((l) => left(l) > 0)

  function put(next: MarkCodes) {
    latest.current = { ...latest.current, codes: next }
    setCodes(next)
  }

  async function take(raw: string) {
    const { codes: have, picked: at } = latest.current
    const free = lines.filter((l) => left(l, have) > 0)
    const line = free.find((l) => l.index === at) ?? free[0]
    if (!line || !open.current) return
    const taken = Object.values(have).flat()
    // В возврате код сам говорит, от какой он строки.
    let where = line
    let r = await checkMarkCode(request.kind, line, raw, taken)
    for (const other of sale || r.ok ? [] : free) {
      const o = await checkMarkCode(request.kind, other, raw, taken)
      if (!o.ok) continue
      r = o
      where = other
      break
    }
    if (!open.current) return
    if (!r.ok) {
      setError(r.reason)
      return
    }
    setError(null)
    const next = { ...latest.current.codes, [where.index]: [...(latest.current.codes[where.index] ?? []), r.code] }
    put(next)
    if (lines.every((l) => left(l, next) === 0)) answerMarkCodes(next)
  }

  function submit(raw: string) {
    setValue('')
    if (!raw.trim()) return
    setError(null)
    setChecking((n) => n + 1)
    queue.current = queue.current
      .then(() => take(raw))
      .catch(() => setError('Код проверить не удалось. Отсканируйте ещё раз.'))
      .finally(() => setChecking((n) => n - 1))
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    setCaps(e.getModifierState('CapsLock'))
    const at = e.currentTarget
    // Разделитель внутри кода сканер шлёт как Ctrl+] — поле его само не вставит.
    if ((e.ctrlKey && e.code === 'BracketRight') || e.key === MARK_GS) {
      e.preventDefault()
      setValue(at.value + MARK_GS)
    } else if (e.key === 'Enter' || (e.key === 'Tab' && at.value)) {
      e.preventDefault()
      submit(at.value)
    }
  }

  return (
    <Modal
      open
      onClose={cancelMarkCodes}
      closeOnBackdropClick={false}
      title={sale ? 'Отсканируйте код маркировки' : 'Отсканируйте код возвращаемого товара'}
      description={
        sale
          ? 'Без кода этот товар продать нельзя. Нужен маленький квадратный код на упаковке, а не полосатый штрихкод.'
          : 'Без кода этот товар вернуть нельзя. Нужен маленький квадратный код на упаковке, а не полосатый штрихкод.'
      }
      footer={
        <Button variant="secondary" onClick={cancelMarkCodes}>
          Отмена
        </Button>
      }
    >
      <div className="space-y-4">
        <div className="space-y-2">
          {lines.map((l) => {
            const own = codes[l.index] ?? []
            const active = l === current
            return (
              <div
                key={l.index}
                className={cn(
                  'rounded-md border px-3 py-2',
                  active ? 'border-border-strong bg-surface-hover' : 'border-border bg-surface',
                )}
              >
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-3 text-left"
                  onClick={() => {
                    setPicked(l.index)
                    input.current?.focus()
                  }}
                >
                  <span className="min-w-0 truncate text-body text-ink">{l.name}</span>
                  <span className={`flex shrink-0 items-center gap-1 text-caption ${left(l) > 0 ? 'text-ink-muted' : 'text-success'}`}>
                    {left(l) === 0 && <CheckCircle2 size={14} />}
                    {own.length} из {l.need}
                  </span>
                </button>
                {own.map((code) => (
                  <div key={code} className="mt-1 flex items-center justify-between gap-2 text-caption text-ink-muted">
                    <span className="min-w-0 truncate font-mono">{code}</span>
                    <button
                      type="button"
                      aria-label="Убрать код"
                      className="shrink-0 rounded-md p-1 hover:bg-surface-hover hover:text-ink"
                      onClick={() => {
                        const now = latest.current.codes
                        put({ ...now, [l.index]: (now[l.index] ?? []).filter((c) => c !== code) })
                        input.current?.focus()
                      }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )
          })}
        </div>

        <div className="flex items-center gap-3">
          <span className="shrink-0 text-ink-muted">
            {checking > 0 ? <Loader2 size={20} className="animate-spin" /> : <ScanLine size={20} />}
          </span>
          <Input
            ref={input}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={value}
            placeholder="Наведите сканер на квадратный код"
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={onKeyDown}
          />
        </div>

        {checking > 0 && <div className="text-caption text-ink-muted">Проверяю код{sale ? ' в налоговой' : ''}…</div>}
        {error && (
          <div role="alert" className="flex items-start gap-2 rounded-md bg-danger-soft px-3 py-2 text-body text-danger">
            <AlertCircle size={16} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {caps && <div className="text-caption text-warning">Включён Caps Lock — выключите его, иначе код прочитается неверно.</div>}
        <div className="text-caption text-ink-muted">
          {sale
            ? 'Кода на товаре нет? Нажмите «Отмена» и уберите этот товар из чека.'
            : 'Код не читается? Нажмите «Отмена» и позовите администратора.'}
        </div>
      </div>
    </Modal>
  )
}
