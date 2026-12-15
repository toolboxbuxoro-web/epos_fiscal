import { useEffect, useRef, useState } from 'react'
import { CircleCheck, OctagonAlert, RefreshCw } from 'lucide-react'
import { getPospointHealth, recheckPospointNow, type PospointHealth } from '@/lib/epos/pospoint-sync'
import { Button } from '@/components/ui'

/** Сколько держать зелёную полосу «снова работает». */
const RECOVERED_SHOW_MS = 20_000

/**
 * Полоса сверху ВСЕХ страниц, пока Pospoint не принимает чеки (сбой
 * подтверждён — три проверки подряд).
 *
 * - Касса чинит сама — «касса сама включает «Режим интеграции»».
 * - Не вышло или чинить нечего — что случилось и одно конкретное действие
 *   (по тому, что видно на компьютере: закрыт, приём выключен, завис…).
 * - Pospoint ожил — зелёная полоса на 20 секунд и исчезает.
 *
 * Пока сбой, фоновая проверка идёт каждые 10 секунд — полоса гаснет сама.
 * Значок программы на панели задач мигает один раз за сбой, если касса не
 * смогла починить сама: кассир мог свернуть окно и работать в Pospoint.
 */
export function PospointBanner() {
  const [h, setH] = useState<PospointHealth>(() => getPospointHealth())
  const [now, setNow] = useState(() => Date.now())
  const [checking, setChecking] = useState(false)
  const flashedFor = useRef<number | null>(null)

  useEffect(() => {
    const t = setInterval(() => {
      setH(getPospointHealth())
      setNow(Date.now())
    }, 2000)
    return () => clearInterval(t)
  }, [])

  const down = h.state === 'down' && !!h.downConfirmed
  const needsCashier = down && !h.healing && !!h.diagnosis

  // Мигнуть значком один раз за сбой — когда понятно, что нужен кассир.
  useEffect(() => {
    if (!needsCashier || h.downSince == null || flashedFor.current === h.downSince) return
    flashedFor.current = h.downSince
    void (async () => {
      try {
        const { getCurrentWindow, UserAttentionType } = await import('@tauri-apps/api/window')
        await getCurrentWindow().requestUserAttention(UserAttentionType.Critical)
      } catch {
        // Не Tauri (разработка в браузере) — не страшно.
      }
    })()
  }, [needsCashier, h.downSince])

  async function checkNow() {
    setChecking(true)
    try {
      await recheckPospointNow()
    } finally {
      setH(getPospointHealth())
      setChecking(false)
    }
  }

  if (down) {
    const d = h.diagnosis
    return (
      <div className="border-b border-danger/30 bg-danger-soft text-danger">
        <div className="mx-auto flex max-w-6xl items-start gap-3 px-6 py-3 text-body">
          {h.healing ? (
            <RefreshCw size={18} className="mt-0.5 shrink-0 animate-spin" />
          ) : (
            <OctagonAlert size={18} className="mt-0.5 shrink-0" />
          )}
          <div className="flex-1">
            {h.healing ? (
              <>
                <strong>Pospoint не принимает чеки</strong>
                <span className="ml-1">— касса сама включает «Режим интеграции», подождите несколько секунд.</span>
              </>
            ) : (
              <>
                <strong>{d?.title ?? 'Pospoint не отвечает'}</strong>
                <span className="ml-1">— чеки сейчас не пробиваются.</span>
                <div className="mt-1 text-ink">
                  {d?.action ??
                    'Откройте Pospoint и войдите, включите «Режим интеграции» (значок вверху экрана). Уже включён — выключите и включите снова.'}
                </div>
                <div className="mt-1 text-caption text-ink-muted">
                  Как только Pospoint ответит, эта полоса исчезнет сама.
                </div>
              </>
            )}
          </div>
          {!h.healing && (
            <Button
              variant="ghost"
              size="sm"
              onClick={checkNow}
              loading={checking}
              className="text-danger hover:bg-danger/10"
            >
              Проверить
            </Button>
          )}
        </div>
      </div>
    )
  }

  if (h.recoveredAt && now - h.recoveredAt < RECOVERED_SHOW_MS) {
    return (
      <div className="border-b border-success/30 bg-success-soft text-success">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-6 py-2.5 text-body">
          <CircleCheck size={16} className="shrink-0" />
          <div className="flex-1">
            <strong>Pospoint снова принимает чеки</strong>
            {h.autoHealed && <span className="ml-1">— касса сама включила «Режим интеграции»</span>}
          </div>
        </div>
      </div>
    )
  }

  return null
}
