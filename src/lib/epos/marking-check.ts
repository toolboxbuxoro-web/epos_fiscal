/**
 * Проверка одного отсканированного кода до того, как чек уйдёт в Pospoint.
 *
 * Продажа: код не продан у нас и действителен в налоговой (`validateMarkCode`).
 * Сам Pospoint при продаже проверяет коды, только если проверка маркировки
 * включена у организации, а этот метод работает всегда. Не удалось проверить —
 * код не принимаем: непроверенный код и есть то, от чего защищаемся.
 *
 * Возврат: код должен быть из чека продажи. В налоговой он уже «продан», и
 * спрашивать её незачем.
 */
import { getDb } from '@/lib/db'
import { log } from '@/lib/log'
import { labelsOfRequest, readMarkCode, type MarkLine } from './marking'
import { getPospointClient } from './pospoint'
import { PospointError, PospointUnavailableError } from './pospoint-client'

export type MarkCheck = { ok: true; code: string } | { ok: false; reason: string }

export async function checkMarkCode(kind: 'sale' | 'refund', line: MarkLine, raw: string, taken: string[]): Promise<MarkCheck> {
  const read = readMarkCode(raw)
  if (!read.ok) return read
  if (read.codes.some((c) => taken.includes(c))) return { ok: false, reason: 'Этот код уже отсканирован. У каждой штуки свой код.' }

  if (kind === 'refund') {
    const code = read.codes.find((c) => line.allowed?.includes(c))
    return code
      ? { ok: true, code }
      : { ok: false, reason: 'Этого кода нет в чеке продажи. Проверьте, что покупатель вернул именно этот товар.' }
  }

  for (const code of read.codes) {
    const seq = await soldIn(code)
    if (seq !== null) return { ok: false, reason: `Этот код уже продан${seq ? ` в чеке № ${seq}` : ''}. Возьмите другую штуку.` }
  }

  let why = ''
  try {
    const client = await getPospointClient()
    for (const code of read.codes) {
      const r = await client.validateMarkCode({
        productCode: line.mxik,
        ...(line.packageCode > 0 ? { packageCode: line.packageCode } : {}),
        mkCode: code,
        mkCodeFull: read.full,
      })
      if (r.valid === true) return { ok: true, code }
      why ||= (r.message ?? '').trim()
    }
  } catch (e) {
    await log.warn('fiscalize', 'Pospoint: код маркировки проверить не удалось', {
      mxik: line.mxik,
      error: e instanceof Error ? e.message : String(e),
    })
    if (e instanceof PospointUnavailableError) return { ok: false, reason: 'Pospoint не отвечает. Откройте его и отсканируйте код ещё раз.' }
    if (e instanceof PospointError && e.has(-16)) {
      return { ok: false, reason: 'Нет связи с налоговой, код не проверен. Проверьте интернет и отсканируйте ещё раз.' }
    }
    return { ok: false, reason: 'Код проверить не удалось. Отсканируйте ещё раз; если повторится, сообщите администратору.' }
  }
  await log.warn('fiscalize', 'Налоговая не приняла код маркировки', { mxik: line.mxik, name: line.name, length: read.full.length, why })
  return { ok: false, reason: `Налоговая не приняла код${why ? `: ${why}` : ''}. Проверьте, что код от этого товара.` }
}

/**
 * Номер чека, в котором этот код продан и не возвращён; null — не продан. Чек мог
 * ещё не дойти до налоговой, и она о продаже не знает.
 */
async function soldIn(code: string): Promise<string | null> {
  const db = await getDb()
  const needle = JSON.stringify(code)
  const sales = await db.select<Array<{ id: number; receipt_seq: string | null; request_json: string }>>(
    'SELECT id, receipt_seq, request_json FROM fiscal_receipts WHERE instr(request_json, $1) > 0',
    [needle],
  )
  const sold = sales.filter((s) => labelsOfRequest(s.request_json).includes(code))
  if (!sold.length) return null
  const refunds = await db.select<Array<{ original_fiscal_id: number; request_json: string }>>(
    'SELECT original_fiscal_id, request_json FROM fiscal_refunds WHERE instr(request_json, $1) > 0',
    [needle],
  )
  const left = sold.find((s) => !refunds.some((r) => r.original_fiscal_id === s.id && labelsOfRequest(r.request_json).includes(code)))
  return left ? (left.receipt_seq ?? '') : null
}
