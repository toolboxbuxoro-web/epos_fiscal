import { listEsfItems, type EsfItemWithAvailable } from '@/lib/db'
import { markedMxiks } from '@/lib/epos/marking'
import { log } from '@/lib/log'
import type {
  MatchCandidate,
  MatcherOptions,
  NormalizedPosition,
  PositionMatch,
} from './types'
import type { Tiyin } from '@/lib/db/types'

/** НДС из суммы с включённой ставкой: vat = total * percent / (100+percent). */
export function vatIncluded(totalTiyin: Tiyin, vatPercent: number): Tiyin {
  if (vatPercent <= 0) return 0
  return Math.round((totalTiyin * vatPercent) / (100 + vatPercent))
}

/** НДС начисленный сверху: vat = total * percent / 100. */
export function vatAddedOn(netTiyin: Tiyin, vatPercent: number): Tiyin {
  if (vatPercent <= 0) return 0
  return Math.round((netTiyin * vatPercent) / 100)
}

/**
 * Рассчитать продажную цену из приходной.
 *
 * Формула: round_up( unit_price × (1 + markup/100) × (1 + vat/100), step ).
 *
 *   1. К приходной цене добавляется наценка (markupPercent, по умолчанию 10%).
 *   2. К результату начисляется НДС товара (item.vat_percent — обычно 12%).
 *   3. Сумма округляется ВВЕРХ до шага roundUpToSum (в сумах, по умолчанию 1000).
 *
 * Пример: приход 595 928 тийинов (5 959.28 сум), наценка 10%, НДС 12%, шаг 1000:
 *   5959.28 × 1.10 × 1.12 = 7 341.63 сум  →  округление вверх до 1000  →  8000 сум
 */
export function calculateSellingPrice(
  unitPriceTiyin: Tiyin,
  vatPercent: number,
  markupPercent: number,
  roundUpToSum: number,
): Tiyin {
  if (unitPriceTiyin <= 0) return 0
  const withMarkup = (unitPriceTiyin * (100 + markupPercent)) / 100
  const withVat = (withMarkup * (100 + Math.max(0, vatPercent))) / 100
  const stepTiyin = Math.max(1, roundUpToSum) * 100
  return Math.ceil(withVat / stepTiyin) * stepTiyin
}

/** Общие дефолты ценообразования. */
const DEFAULT_MARKUP = 10
const DEFAULT_ROUND_UP_SUM = 1000

/**
 * Пул товаров с предрасчитанными продажными ценами.
 *
 * Загружается ОДИН РАЗ на чек в buildMatch и передаётся во все стратегии.
 * Раньше каждая стратегия для каждой позиции делала свой listEsfItems
 * с лимитом 5000 — на чеке из 5 позиций это 50000 строк через TS↔SQLite
 * мост, что давало заметные лаги UI.
 */
export interface MatcherPool {
  /** Все доступные товары (qty_received - qty_consumed >= 1000) с кэшем sellingPrice. */
  items: PoolItem[]
  /** Минимальная цена в пуле — для подсказок «нечем набрать по multi-item». */
  minSellingPrice: Tiyin
  /**
   * Мутабельная рабочая копия остатков (ключ = esfItem.id, значение = тийины).
   *
   * Инициализируется в `loadMatcherPool` из `item.available`.
   * После финализации каждой позиции buildMatch вычитает использованное qty
   * через `decrementPool()` — следующие стратегии видят актуальный остаток.
   * Это предотвращает переаллокацию одного прихода на несколько позиций
   * сверх реального доступного количества.
   *
   * Единицы: миллидоли (1000 = 1 шт) — такие же как `item.available`.
   */
  remainingById: Map<number, number>
  /**
   * Партия (esf_item.id), «залоченная» за товаром в рамках ТЕКУЩЕГО чека.
   * Ключ — нормализованное имя товара (`normalizeForLink`, та же нормализация
   * что для linked-ms). Значение — id конкретной партии (esf_item), которую
   * выбрала любая из стратегий для этого товара.
   *
   * Бизнес-правило владельца: один товар (по имени) = одна партия на весь
   * чек, даже если в чеке несколько позиций этого товара или несколько
   * стратегий его подбирают. ИКПУ не годится ключом — под одним ИКПУ
   * законно живут разные товары.
   *
   * Заполняется в `index.ts::lockChosenBatches` сразу после того как позиция
   * окончательно замэтчена (тем же местом где `decrementPool` списывает
   * остаток). Стратегии читают через `isBatchAllowed()` чтобы не предложить
   * другую партию того же товара следующей позиции.
   *
   * Optional — ad-hoc пулы (тесты, `ManualReceiptModal` subPool для
   * `planHolistic`) могут его не заполнять: `isBatchAllowed` трактует
   * отсутствие Map как «нет ограничений». `planHolistic` анти-микс партий
   * решает своим локальным дедупом (см. holistic.ts), это поле не читает.
   */
  chosenBatchByProduct?: Map<string, number>
}

export interface PoolItem {
  item: EsfItemWithAvailable
  sellingPrice: Tiyin
  /**
   * Маркированный товар: без кода с упаковки его не продать. Подбор «на сумму» его
   * не берёт — кода под рукой нет. Выбрать может кассир вручную или связка с
   * товаром из МойСклад, код тогда спросят перед пробитием.
   */
  marked?: boolean
}

/**
 * Вернуть текущий остаток товара из мутабельной рабочей копии пула.
 *
 * Если `remainingById` содержит запись — возвращает её (может быть < item.available
 * если предыдущие позиции уже «съели» часть). Fallback на `item.available` если
 * ключа нет (для обратной совместимости и тестов без remainingById).
 *
 * Единицы: миллидоли (1000 = 1 шт).
 */
export function poolRemaining(pool: MatcherPool, itemId: number): number {
  return pool.remainingById.get(itemId) ?? pool.items.find((p) => p.item.id === itemId)?.item.available ?? 0
}

/**
 * Загрузить пул и предрасчитать продажные цены. Один запрос в БД,
 * один проход для расчёта sellingPrice. Результат переиспользуется
 * во всех трёх стратегиях для всех позиций чека.
 */
export async function loadMatcherPool(opts: MatcherOptions = {}): Promise<MatcherPool> {
  // source='remote' — только товары синкнутые из mytoolbox (актуальный склад).
  // Это предотвращает «призраков» из legacy-excel импортов: исторически
  // программа умела импортировать Excel прямо в локальную DB; после миграции
  // на remote-only архитектуру (0.10+) эти записи могут содержать товары,
  // которых уже нет в фактическом учёте, но они засоряли подбор.
  const rawAll = await listEsfItems({
    minAvailable: 1000,
    limit: 5000,
    source: 'remote',
  })
  // Исключаем server_item_id'ы которые сервер только что отказал — даже
  // если локальный кэш ещё «думает» что они доступны (SSE не догнал).
  // Без этого retry после 409 сразу попадает в тот же конфликт.
  const excludeSet =
    opts.excludeServerItemIds && opts.excludeServerItemIds.length > 0
      ? new Set(opts.excludeServerItemIds)
      : null
  const rawFiltered = excludeSet
    ? rawAll.filter((i) => i.server_item_id == null || !excludeSet.has(i.server_item_id))
    : rawAll
  // **Критически важно**: исключаем товары без ИКПУ или кода упаковки —
  // Без ИКПУ их нельзя фискализировать: ОФД не начисляет кешбэк + ГНК
  // штраф 1% за пустой/чужой MXIK (ВМ-255 от 12.05.2022). E-POS Mobile API
  // подтверждает: `spic` (ИКПУ) — обязательное поле (E-013).
  //
  // ВАЖНО: `package_code` НЕ требуем. По таблице валидации E-POS Mobile API
  // (docs/external-apis/epos-mobile-api.md стр.140) packageCode помечен
  // ❌ = опциональное. E-014 срабатывает только если передан НЕВЕРНЫЙ
  // packageCode для данного ИКПУ, а не если его нет. Подтверждено
  // эмпирически — фискализация работала с приходами без package_code.
  // Поэтому фильтруем только по наличию ИКПУ, package_code best-effort.
  const rawWithIkpu = rawFiltered.filter(
    (i) => i.class_code && i.class_code.trim() !== '',
  )
  const skippedNoIkpu = rawFiltered.length - rawWithIkpu.length
  if (skippedNoIkpu > 0) {
    // Не блокирует подбор, просто info для админа — показывает что в склад
    // загружены товары без ИКПУ и они не используются matcher'ом.
    void import('@/lib/log').then(({ log }) =>
      log.info(
        'matcher',
        `[pool] пропущено ${skippedNoIkpu} товаров без ИКПУ — дозаполните в mytoolbox`,
      ),
    )
  }
  // Override НДС: магазин на общем режиме продаёт всё с одной ставкой
  // (default 12%) независимо от того что указал поставщик в ЭСФ
  // (упрощенцы шлют 0%). Это override на уровне пула — все downstream
  // расчёты (selling price, candidate, vatTiyin, fiscalize payload, печать)
  // используют `item.vat_percent` и автоматически подхватят новую ставку.
  //
  // Если opts.defaultVatPercent не задан — используем учётный vat (legacy
  // режим для магазинов на упрощёнке или для тестов).
  const overrideVat =
    typeof opts.defaultVatPercent === 'number' && opts.defaultVatPercent >= 0
      ? opts.defaultVatPercent
      : null
  const raw =
    overrideVat !== null
      ? rawWithIkpu.map((i) => ({ ...i, vat_percent: overrideVat }))
      : rawWithIkpu
  // Клампим наценку к MIN_MARKUP_PERCENT снизу. `markupPercent` — локальная
  // настройка магазина (Settings.tsx), у которой раньше не было нижней
  // границы. Замер на реальном пуле (см. также MIN_MARKUP_PERCENT ниже):
  // при наценке 10/8/5% floor-фильтры (введённые вместе с этим клампом)
  // инертны — отсекают 0% пула; при 3% отсекается 88.5% пула; при 0% —
  // 95.4% пула. Т.е. магазин, выставивший наценку ниже 5%, при floor-guard
  // без клампа получил бы почти полностью неработающий подбор (auto- и
  // classic-стратегии массово проваливаются в «не подобрано»/holistic
  // reject, потому что sellingPrice < priceFloorTiyin для почти всех
  // товаров). Settings.tsx запрещает сохранить < MIN_MARKUP_PERCENT в UI,
  // но этот кламп — независимая серверная (в смысле «в коде подбора»)
  // страховка: старые сохранённые значения до этого изменения, ручное
  // редактирование БД, или баг в форме не должны положить магазин.
  const markup = Math.max(opts.markupPercent ?? DEFAULT_MARKUP, MIN_MARKUP_PERCENT)
  const roundUp = opts.roundUpToSum ?? DEFAULT_ROUND_UP_SUM
  const marked = await markedMxiks()
  let minSellingPrice = Number.POSITIVE_INFINITY
  const items: PoolItem[] = raw.map((item) => {
    const sellingPrice = calculateSellingPrice(
      item.unit_price_tiyin,
      item.vat_percent,
      markup,
      roundUp,
    )
    if (sellingPrice > 0 && sellingPrice < minSellingPrice) {
      minSellingPrice = sellingPrice
    }
    return marked.has(item.class_code) ? { item, sellingPrice, marked: true } : { item, sellingPrice }
  })
  // Инициализируем мутабельную рабочую копию остатков.
  // Ключ = esfItem.id, значение = item.available в миллидолях.
  // buildMatch будет вычитать из этой Map после каждой финализированной позиции
  // чтобы следующие позиции видели актуальный остаток, а не исходный.
  const remainingById = new Map<number, number>(
    items.map((p) => [p.item.id, p.item.available]),
  )
  return {
    items,
    minSellingPrice: Number.isFinite(minSellingPrice) ? minSellingPrice : 0,
    remainingById,
    // Пустая на старте — заполняется по ходу buildMatch, см. lockChosenBatches.
    chosenBatchByProduct: new Map<string, number>(),
  }
}

// ── Smart-search helpers для linked-ms ──────────────────────────────────

/**
 * Нормализация для сравнения имён:
 *   - lowercase
 *   - ё → е
 *   - множественные пробелы → один пробел
 *   - trim
 *
 * НЕ удаляем знаки препинания — они часто различают модели
 * («HR-2470» vs «HR 2470» — отличаются только дефисом, но это та же модель,
 * а вот «ТЭПК-3000K» vs «ТЭПК-3000» — разные). Поэтому только
 * пробельная нормализация.
 *
 * ВАЖНО: это ЕДИНСТВЕННАЯ нормализация имени товара во всём matcher'е.
 * Используется и для linked-ms smart-search (см. `findLinkedCandidates`),
 * и как ключ группировки «одна и та же партия/товар» для анти-микс правила
 * (см. `isBatchAllowed`, `MatcherPool.chosenBatchByProduct`, `index.ts::
 * lockChosenBatches`, `holistic.ts`). Не создавай вторую нормализацию —
 * ключи должны совпадать между стратегиями.
 */
export function normalizeForLink(s: string): string {
  return s.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim()
}

/**
 * Можно ли использовать эту партию (esf_item/приход) для товара в рамках
 * ТЕКУЩЕГО чека — с учётом того, что уже выбрано для этого же товара
 * (по нормализованному имени) в других позициях чека.
 *
 * Бизнес-правило: один товар = одна партия на весь чек (не смешивать
 * партии с разной себестоимостью даже в пределах одного чека). См.
 * `MatcherPool.chosenBatchByProduct`.
 *
 * true если:
 *   - товар (по имени) ещё ни разу не выбирался в этом чеке, ИЛИ
 *   - уже выбрана именно ЭТА партия (тот же esf_item.id) — т.е. мы
 *     добираем из той же самой партии дальше.
 *
 * false если для этого товара уже залочена ДРУГАЯ партия (другой id).
 *
 * `pool.chosenBatchByProduct` optional — если Map отсутствует (ad-hoc
 * пул без locking, например в старых тестах), ограничений нет.
 */
export function isBatchAllowed(
  pool: MatcherPool,
  item: EsfItemWithAvailable,
): boolean {
  const locked = pool.chosenBatchByProduct?.get(normalizeForLink(item.name))
  return locked === undefined || locked === item.id
}

/**
 * Значимые токены имени (для fuzzy fallback):
 *   - длина >= 3
 *   - либо буква+цифра (model: HR2641, ARC-200)
 *   - либо просто слово >= 4 букв (тип товара: «перфоратор», «дрель»)
 *
 * Игнорируем bare 4-digit numbers (типа «400г», «2000вт») — это спецификации,
 * а не идентификаторы.
 */
function meaningfulTokens(name: string): string[] {
  const lower = normalizeForLink(name)
  const tokens = new Set<string>()
  // Model-tokens: смешение букв и цифр, длина >=4
  const reModel = /[a-zа-я]+[-]?\d+[a-zа-я\d-]*|\d+[-]?[a-zа-я]+[a-zа-я\d-]*/gi
  let m: RegExpExecArray | null
  while ((m = reModel.exec(lower)) !== null) {
    const t = m[0].replace(/[^a-zа-я\d-]/g, '')
    if (t.length >= 4) tokens.add(t)
  }
  // Type-words: чисто буквенные >= 4 символа
  const reWord = /[а-яa-z]{4,}/gi
  while ((m = reWord.exec(lower)) !== null) {
    tokens.add(m[0])
  }
  return [...tokens]
}

/**
 * Найти в пуле приходов inv_item чьё имя соответствует `linkedBuhName`.
 *
 * Стратегия (от самого надёжного к мягкому):
 *   1. **Exact** — нормализованные имена совпадают полностью.
 *   2. **Substring** — одно имя содержится в другом. Работает ТОЛЬКО при
 *      target ≥ 15 символов (защита от false-positive: бух-имя "Сварочный
 *      аппарат" — родовое слово, substring сматчит десятки разных welder'ов).
 *      Также: при substring match требуется наличие model-token (буква+цифра
 *      длиной ≥4) в общем подстроке — иначе тоже отвергаем.
 *   3. **Token-fuzzy** — ≥50% значимых токенов совпали И ≥1 model-token.
 *
 * Если найдено несколько кандидатов — caller (`tryLinkedMsVariant`) делает
 * FIFO по `received_at`.
 */
function findLinkedCandidates(
  buhName: string,
  pool: MatcherPool,
): PoolItem[] {
  const target = normalizeForLink(buhName)
  if (!target) return []

  // 1. Exact match — самый надёжный путь. Бухгалтер скопировал точное имя
  // из бух-файла в характеристику МС.
  const exact = pool.items.filter(
    (p) => normalizeForLink(p.item.name) === target,
  )
  if (exact.length > 0) return exact

  // 2. Substring match — только если target достаточно длинный (≥15 символов)
  // И содержит хотя бы один model-token. Без этих защит короткое значение
  // типа "Сварочный аппарат" сматчит десятки разных позиций.
  const MIN_SUBSTR_LEN = 15
  const targetTokens = new Set(meaningfulTokens(buhName))
  const targetHasModel = [...targetTokens].some(
    (t) => /\d/.test(t) && /[a-zа-я]/i.test(t) && t.replace(/\D/g, '').length >= 2,
  )
  if (target.length >= MIN_SUBSTR_LEN && targetHasModel) {
    const substr = pool.items.filter((p) => {
      const inv = normalizeForLink(p.item.name)
      return inv.includes(target) || target.includes(inv)
    })
    if (substr.length > 0) return substr
  }

  // 3. Token-based fuzzy: ≥50% совпадение И есть model-token
  if (targetTokens.size === 0) return []

  const scored = pool.items
    .map((p) => {
      const itemTokens = meaningfulTokens(p.item.name)
      const overlap = itemTokens.filter((t) => targetTokens.has(t))
      const hasModelToken = overlap.some(
        (t) => /\d/.test(t) && /[a-zа-я]/i.test(t) && t.replace(/\D/g, '').length >= 2,
      )
      return { p, score: overlap.length, hasModelToken }
    })
    .filter((s) => {
      const minOverlap = Math.max(2, Math.floor(targetTokens.size * 0.5))
      return s.score >= minOverlap && s.hasModelToken
    })
    .sort((a, b) => b.score - a.score)
    .map((s) => s.p)

  return scored
}

/**
 * Стратегия 0 (приоритет 1): linked-ms.
 *
 * Бухгалтер в МС у товара создаёт **модификацию** и в характеристике
 * (`SettingKey.MsLinkCharacteristicName`, default «Бухгалтерское наименование»)
 * записывает имя как в нашей `esf_items`. Tauri читает это значение и через
 * smart-search находит конкретный приход.
 *
 * Ключевая фишка: **цена в фискальном чеке = цена из чека МС** (`pos.totalTiyin`),
 * НЕ пересчитывается через markup×VAT. Это «реальная закупка с реальной маржой».
 *
 * Возвращает null если:
 *   - в позиции нет `linkedBuhName` (товар без модификации/характеристики)
 *   - smart-search не нашёл inv_item с этим именем
 *   - найдено, но нет остатка (qty_received - consumed < pos.quantity)
 *   - есть остаток, но НИ ОДНА подходящая партия не проходит по минимальной
 *     цене (`priceFloorTiyin` — себестоимость +5% — выше того, что заплатил
 *     клиент в МС), либо все партии уже «заняты» другим товаром через
 *     анти-микс правило (`isBatchAllowed`)
 *
 * В fallback кейсах matcher пойдёт дальше по pipeline: passthrough → price-bucket.
 */
export function tryLinkedMsVariant(
  pos: NormalizedPosition,
  pool: MatcherPool,
  opts: MatcherOptions = {},
): PositionMatch | null {
  void opts
  if (pos.totalTiyin <= 0) return null
  if (!pos.linkedBuhName) {
    // Normal-case: товар без МС-модификации/характеристики. Не логируем —
    // matcher пойдёт по passthrough/price-bucket/holistic.
    return null
  }

  // Находим всех кандидатов в пуле по имени
  const candidates = findLinkedCandidates(pos.linkedBuhName, pool)
  if (candidates.length === 0) {
    // Normal-case: бух привязал имя, которого нет в нашем inv_items. Это
    // бывает у каждого 2-3 чека (свежие модификации МС ещё не импортированы
    // на склад). Matcher идёт дальше по pipeline. Debug — не warn (не ошибка).
    void log.debug(
      'matcher',
      `[linked-ms] "${pos.linkedBuhName}" → нет кандидатов (fallback на price-bucket/holistic)`,
    )
    return null
  }

  // Фильтруем по остатку: должно хватить на нашу quantity.
  // Используем poolRemaining() — актуальный остаток после ранее матчнутых позиций,
  // а не статичный item.available (который не меняется после load).
  const withStock = candidates.filter(
    (p) => poolRemaining(pool, p.item.id) >= pos.quantity,
  )
  if (withStock.length === 0) {
    // Normal-case: товар связан, но остаток < нужного (например ушло на
    // другой магазин). Matcher fallback'ит на price-bucket. debug, не warn.
    void log.debug(
      'matcher',
      `[linked-ms] "${pos.linkedBuhName}" — найдено ${candidates.length}, но остатка не хватает`,
    )
    return null
  }

  // ЖЁСТКИЙ ЗАПРЕТ продажи ниже себестоимости (+5%) — цена linked-ms всегда
  // = pos.totalTiyin (то что заплатил клиент в МС), она НЕ пересчитывается.
  // Если партия дороже той цены — продажа была бы в убыток, такую партию
  // нельзя предлагать вообще (ни как выбор, ни как swap-альтернативу).
  //
  // Плюс анти-микс: партия того же товара уже могла быть «залочена» другой
  // позицией этого же чека (isBatchAllowed) — другие батчи исключаем.
  const eligible = withStock.filter((p) => {
    if (!isBatchAllowed(pool, p.item)) return false
    const floor = priceFloorTiyin(
      p.item.unit_price_tiyin,
      p.item.vat_percent,
      pos.quantity,
    )
    return floor <= pos.totalTiyin
  })
  if (eligible.length === 0) {
    // Все найденные партии либо ниже минимальной наценки (клиент заплатил
    // меньше чем себестоимость+5% этой партии), либо уже заняты другим
    // товаром чека. Fallback на passthrough/price-bucket/multi-item —
    // возможно среди обычного пула найдётся более дешёвая партия.
    void log.debug(
      'matcher',
      `[linked-ms] "${pos.linkedBuhName}" — ${withStock.length} партий с остатком, ` +
        `но ни одна не проходит по минимальной цене (клиент заплатил ` +
        `${pos.totalTiyin}) или уже занята другим товаром чека (анти-микс)`,
    )
    return null
  }

  // FIFO — самые старые приходы вначале (типичный учётный порядок).
  // Берём все батчи с остатком (прошедшие floor+анти-микс) как альтернативы
  // для swap-стрелок: например бухгалтер импортнул две партии «Сварочный
  // аппарат ARC-220 ALTECO» с разными received_at — кассир переключается
  // между ними ←/→. Партии ниже floor сюда не попадают — кассир не может
  // случайно свапнуть на убыточную.
  const sorted = [...eligible].sort(
    (a, b) => a.item.received_at - b.item.received_at,
  )
  const chosen = sorted[0]!

  void log.info(
    'matcher',
    `[linked-ms] ✓ "${pos.linkedBuhName}" → "${chosen.item.name}" (ИКПУ ${chosen.item.class_code})`,
    {
      ms_qty: pos.quantity,
      available: poolRemaining(pool, chosen.item.id),
      alternatives: sorted.length,
    },
  )

  // ВАЖНО: цена 1-в-1 как в чеке МС (не пересчитываем sellingPrice)
  const candidate = makeCandidate(chosen.item, pos.quantity, pos.totalTiyin)

  // Альтернативы для swap — все batches того же linkedBuhName с остатком.
  // Цена всегда = pos.totalTiyin (linked-ms смысл — 1:1 цена МС независимо
  // от батча), поэтому swap фактически меняет только source_doc/received_at/
  // partial id, но это нужно для FIFO-учёта складского остатка.
  const ALT_LIMIT = 10
  const alternatives: MatchCandidate[] = sorted
    .slice(0, ALT_LIMIT)
    .map((alt) => makeCandidate(alt.item, pos.quantity, pos.totalTiyin))

  return {
    source: pos,
    candidates: [candidate],
    strategy: 'linked-ms',
    diffTiyin: 0, // цена та же что и в МС — разницы нет
    warnings: [],
    // Swap включён если есть >1 батч под одно бух-имя — кассир выбирает
    // партию (например для FIFO learning или если хочет другой received_at).
    swappable: alternatives.length > 1,
    alternatives,
    selectedAlternativeIndex: 0,
    splitLevel: 1,
    // Split включён — позволяет кассиру при необходимости отказаться от
    // линковки и набрать набор из нескольких товаров (например если хочет
    // распределить нагрузку на склад). rebuildPositionWithSplit при возврате
    // на level=1 заново пробует tryLinkedMsVariant.
    canSplitMore: canSplitToLevel(pos, pool, opts, 2),
    splittable: true,
  }
}

/**
 * Стратегия 1: passthrough.
 *
 * Если позиция содержит валидный ИКПУ, который есть в нашем справочнике
 * с достаточными остатками — фискализируем «как есть» через найденный esf_item.
 * Цена в фискальном чеке — продажная (с наценкой и НДС).
 */
export function tryPassthrough(
  pos: NormalizedPosition,
  pool: MatcherPool,
  opts: MatcherOptions = {},
): PositionMatch | null {
  // Нулевая позиция (бесплатный товар по акции / бонусами) — не подбираем.
  // Иначе для pos.totalTiyin=0 matcher может подобрать дешёвые товары через
  // tolerance — это неправильно, нулевая позиция не должна занимать место в чеке.
  if (pos.totalTiyin <= 0) return null
  if (!pos.classCode) return null

  const strictVat = opts.vatStrict === true
  const candidates = pool.items.filter((p) => {
    if (p.item.class_code !== pos.classCode) return false
    if (poolRemaining(pool, p.item.id) < pos.quantity) return false
    if (strictVat && p.item.vat_percent !== pos.vatPercent) return false
    // Анти-микс: партия этого товара уже занята другой позицией чека.
    if (!isBatchAllowed(pool, p.item)) return false
    // Жёсткий запрет продажи ниже себестоимости+5%. Цена passthrough
    // расчётная (обычно ≥ floor при дефолтной наценке 10%), но проверяем
    // явно — магазин может выставить наценку < 5% (упрощёнка/ручная настройка).
    const totalSelling = p.sellingPrice * (pos.quantity / 1000)
    const floor = priceFloorTiyin(
      p.item.unit_price_tiyin,
      p.item.vat_percent,
      pos.quantity,
    )
    return totalSelling >= floor
  })

  if (candidates.length === 0) return null

  // FIFO — самый старый приход.
  const chosen = [...candidates].sort(
    (a, b) => a.item.received_at - b.item.received_at,
  )[0]
  if (!chosen) return null

  const totalSelling = chosen.sellingPrice * (pos.quantity / 1000)
  const candidate = makeCandidate(chosen.item, pos.quantity, totalSelling)

  return {
    source: pos,
    candidates: [candidate],
    strategy: 'passthrough',
    diffTiyin: totalSelling - pos.totalTiyin,
    warnings: [],
    swappable: false, // ИКПУ менять нельзя, даже если есть товары с такой же ценой
    alternatives: [],
    selectedAlternativeIndex: -1,
    splitLevel: 1,
    canSplitMore: false,
    splittable: false, // passthrough = ИКПУ совпадает, дробление нарушит учёт
  }
}

/**
 * Стратегия 2: price-bucket.
 *
 * Найти один товар, у которого РАСЧЁТНАЯ продажная цена близка к сумме
 * позиции из чека МойСклад (в пределах `toleranceTiyin`). Берём 1 шт.
 *
 * **Записываем в чек `pos.totalTiyin`, а не `best.sellingPrice`** — потому что
 * покупатель реально заплатил за эту позицию `pos.totalTiyin`, и фискальный
 * чек должен отразить именно эту сумму. Расчётная цена `sellingPrice`
 * (вычисленная из приходной с наценкой и НДС) использовалась ТОЛЬКО для
 * проверки «адекватности» замены. Если `pos.totalTiyin` чуть выше
 * `sellingPrice` — это просто означает чуть бо́льшую наценку на эту продажу
 * (что нормально и допустимо).
 *
 * Это убирает систематический микро-минус по сумме чека, когда замена
 * нашлась с ценой на 500–1000 сум ниже позиции.
 */
export function tryPriceBucket(
  pos: NormalizedPosition,
  pool: MatcherPool,
  opts: MatcherOptions = {},
): PositionMatch | null {
  // Нулевая позиция — не подбираем, см. tryPassthrough.
  if (pos.totalTiyin <= 0) return null
  const tolerance = opts.toleranceTiyin ?? 0
  const strictVat = opts.vatStrict === true

  // Свапу даём БОЛЬШИЙ tolerance чем основному match'у:
  //
  //   - matchTolerance — используется для проверки «хороший ли это match»
  //     (best должен быть в этом радиусе). По дефолту 100k тийинов = 1000 сум.
  //   - swapTolerance — радиус для поиска альтернатив. По дефолту 500k
  //     тийинов = 5000 сум. Даёт кассиру нормальный выбор (обычно 4-10
  //     товаров), а разницу в цене покрывает distributeDiscount/Bump
  //     с расширенным лимитом (см. recalculateAfterSwap, где opts
  //     получают maxDiscountPerItemTiyin = swapTolerance).
  //
  // Ниже мы сначала проверяем что best есть (matchTolerance), а потом
  // расширяем зону поиска до swapTolerance чтобы UI было что показывать.
  const matchTolerance = tolerance
  const SWAP_TOLERANCE_DEFAULT = 500_000 // 5000 сум
  const swapTolerance = Math.max(matchTolerance, SWAP_TOLERANCE_DEFAULT)

  // Собираем ВСЕХ кандидатов в пределах swapTolerance, отсортированных
  // по близости к target — первый = best.
  // Фильтруем по poolRemaining (1 шт = 1000 milli) — не предлагаем товары
  // которые уже «съедены» предыдущими позициями в этом чеке.
  const inRange: { item: EsfItemWithAvailable; sellingPrice: Tiyin; diff: number }[] = []
  for (const p of pool.items) {
    if (p.marked) continue
    if (strictVat && p.item.vat_percent !== pos.vatPercent) continue
    if (poolRemaining(pool, p.item.id) < 1000) continue // 1 шт минимум
    // Анти-микс: партия этого товара уже занята другой позицией чека.
    if (!isBatchAllowed(pool, p.item)) continue
    // Жёсткий запрет продажи ниже себестоимости+5%. В чек пишем
    // pos.totalTiyin (см. докстринг выше) — значит именно эту сумму и
    // сверяем с floor конкретного кандидата, а не с его sellingPrice.
    const floor = priceFloorTiyin(p.item.unit_price_tiyin, p.item.vat_percent, 1000)
    if (floor > pos.totalTiyin) continue
    const diff = Math.abs(p.sellingPrice - pos.totalTiyin)
    if (diff > swapTolerance) continue
    inRange.push({ item: p.item, sellingPrice: p.sellingPrice, diff })
  }
  if (inRange.length === 0) return null

  inRange.sort((a, b) => a.diff - b.diff)
  const best = inRange[0]!

  // Best должен быть в пределах ОСНОВНОГО tolerance — иначе price-bucket
  // вообще не подходит, лучше провалиться в multi-item стратегию.
  if (best.diff > matchTolerance) return null

  // Цена в чеке = pos.totalTiyin (что покупатель заплатил).
  // best.sellingPrice (расчётная) использовалась только для матчинга.
  const bestCandidate = makeCandidate(best.item, 1000, pos.totalTiyin)

  // Топ-N альтернатив (включая best) для UI swap. Limit 10 — баланс
  // между «достаточно выбора» и «UI не тормозит при рендере списка».
  const ALT_LIMIT = 10
  const alternatives: MatchCandidate[] = inRange
    .slice(0, ALT_LIMIT)
    .map((alt) => makeCandidate(alt.item, 1000, pos.totalTiyin))

  return {
    source: pos,
    candidates: [bestCandidate],
    strategy: 'price-bucket',
    diffTiyin: 0,
    warnings: pos.classCode
      ? [`ИКПУ заменён: ${pos.classCode} → ${best.item.class_code}`]
      : [`Без ИКПУ в исходной позиции, заменён на ${best.item.class_code}`],
    swappable: alternatives.length > 1,
    alternatives,
    selectedAlternativeIndex: 0,
    splitLevel: 1,
    // canSplitMore вычисляется в `enrichSplitInfo` после построения, потому что
    // зависит от состояния пула после всех других позиций.
    canSplitMore: canSplitToLevel(pos, pool, opts, 2),
    splittable: true,
  }
}

/**
 * Стратегия 3: multi-item (greedy knapsack).
 *
 * Набираем несколько товаров суммарно на нужную сумму (с допуском).
 * Жадный алгоритм по убыванию ПРОДАЖНОЙ цены.
 */
export function tryMultiItem(
  pos: NormalizedPosition,
  pool: MatcherPool,
  opts: MatcherOptions = {},
): PositionMatch | null {
  // Нулевая позиция — не подбираем, см. tryPassthrough.
  if (pos.totalTiyin <= 0) return null
  const tolerance = opts.toleranceTiyin ?? 0
  // Дефолт 10 (было 5): склады бывают «дырявые» по ценам, и чтобы
  // собрать сумму из мелочи (товары по 2-8к на чек 100-200к) нужно
  // больше слотов. 10 — баланс «достаёт больше чеков» vs «чек на ленте
  // не из 20 строк». При нехватке кассир добирает ручным подбором.
  const maxItems = opts.maxMultiItem ?? 10
  const strictVat = opts.vatStrict === true

  const filtered = pool.items.filter((p) => !p.marked && (!strictVat || p.item.vat_percent === pos.vatPercent))
  if (filtered.length === 0) return null

  // Сортируем по убыванию ПРОДАЖНОЙ цены (без копирования если можно).
  const sorted = [...filtered].sort((a, b) => b.sellingPrice - a.sellingPrice)

  const picks: { item: EsfItemWithAvailable; quantity: number; sellingPrice: Tiyin }[] = []
  let remaining = pos.totalTiyin
  // Анти-микс ЛОКАЛЬНО для этой позиции: knapsack не должен набрать 2 разные
  // партии ОДНОГО товара (реальный баг: 1 шт партии 191к + 4 шт партии 121к
  // в одном чеке). Ключ — нормализованное имя (та же нормализация что для
  // linked-ms). Кросс-позиционный анти-микс (через pool.chosenBatchByProduct)
  // проверяется через isBatchAllowed ниже.
  const usedProductKeys = new Set<string>()

  for (const { item, sellingPrice } of sorted) {
    if (picks.length >= maxItems) break
    if (remaining <= 0) break
    if (sellingPrice <= 0) continue
    if (sellingPrice > remaining + tolerance) continue
    // Анти-микс: партия этого товара уже занята другой позицией чека
    // (глобально) ИЛИ уже выбрана для этой же позиции другим SKU-слотом.
    if (!isBatchAllowed(pool, item)) continue
    const productKey = normalizeForLink(item.name)
    if (usedProductKeys.has(productKey)) continue
    // Жёсткий запрет продажи ниже себестоимости+5%. При дефолтной наценке
    // (≥10%) sellingPrice уже выше floor, но проверяем явно на случай
    // низкой наценки в настройках магазина.
    const floor = priceFloorTiyin(item.unit_price_tiyin, item.vat_percent, 1000)
    if (sellingPrice < floor) continue

    const fitsByPrice = Math.floor(remaining / sellingPrice)
    const fitsByStock = Math.floor(poolRemaining(pool, item.id) / 1000)
    const qty = Math.min(fitsByPrice, fitsByStock)
    if (qty <= 0) continue

    picks.push({ item, quantity: qty, sellingPrice })
    usedProductKeys.add(productKey)
    remaining -= qty * sellingPrice
  }

  if (picks.length === 0) return null
  if (Math.abs(remaining) > tolerance) return null

  const candidates: MatchCandidate[] = picks.map(({ item, quantity, sellingPrice }) => {
    const totalSelling = sellingPrice * quantity
    return makeCandidate(item, quantity * 1000, totalSelling)
  })

  const matchedSum = candidates.reduce((s, c) => s + c.priceTiyin, 0)
  const diffTiyin = matchedSum - pos.totalTiyin

  return {
    source: pos,
    candidates,
    strategy: 'multi-item',
    diffTiyin,
    warnings: [`Подобрано ${picks.length} позиций вместо одной`],
    swappable: false, // MVP: для multi-item swap пока не реализован (Phase 2)
    alternatives: [],
    selectedAlternativeIndex: -1,
    splitLevel: picks.length,
    canSplitMore: canSplitToLevel(pos, pool, opts, picks.length + 1),
    splittable: true,
  }
}

/**
 * Проверить можно ли в этом пуле подобрать N разных товаров на сумму
 * `pos.totalTiyin`. Используется для UI флага `canSplitMore`.
 *
 * Логика: считаем сколько товаров в пуле имеют sellingPrice близкую
 * к `targetAvg = totalTiyin / N` (в радиусе toleranceTiyin × N для гибкости).
 * Если их >= N — `true`.
 *
 * Дешёвый O(items) проход без сортировок и аллокаций — годится для вызова
 * на каждую позицию каждого чека.
 */
export function canSplitToLevel(
  pos: NormalizedPosition,
  pool: MatcherPool,
  opts: MatcherOptions,
  N: number,
): boolean {
  if (N < 2) return false
  if (pos.totalTiyin <= 0) return false
  const targetAvg = Math.floor(pos.totalTiyin / N)
  // Радиус расширяем пропорционально N — чем больше частей, тем больше
  // допустимая средняя погрешность по каждой (распределение скомпенсирует).
  const radius = Math.max(opts.toleranceTiyin ?? 100_000, 200_000) * N
  const strictVat = opts.vatStrict === true
  let cnt = 0
  for (const p of pool.items) {
    if (p.marked) continue
    if (strictVat && p.item.vat_percent !== pos.vatPercent) continue
    if (Math.floor(poolRemaining(pool, p.item.id) / 1000) < 1) continue
    if (Math.abs(p.sellingPrice - targetAvg) > radius) continue
    cnt++
    if (cnt >= N) return true
  }
  return false
}

/**
 * Собрать MatchCandidate.
 *
 * `priceTiyin` — продажная сумма за всё quantity (без скидки).
 * `discountTiyin = 0` по умолчанию — скидка распределяется потом
 * в distributeDiscount() если включено.
 * `vatTiyin` — НДС, рассчитанный от priceTiyin (т.е. без учёта скидки;
 * после распределения скидок vatTiyin будет пересчитан).
 */
function makeCandidate(
  item: EsfItemWithAvailable,
  quantity: number,
  sellingTotalTiyin: Tiyin,
): MatchCandidate {
  const vat = vatIncluded(sellingTotalTiyin, item.vat_percent)
  return {
    esfItem: item,
    quantity,
    priceTiyin: sellingTotalTiyin,
    discountTiyin: 0,
    vatTiyin: vat,
  }
}

/**
 * Себестоимость с НДС для всей позиции (за `quantity` единиц).
 * НДС применяется ПРАВИЛЬНО (последовательно, не суммой 22%):
 * unit_price × (1 + vat/100).
 *
 * Это «голая» себестоимость без наценки. Для нижней границы цены при подборе
 * используется `priceFloorTiyin` (= себестоимость × (1 + MIN_MARKUP/100)).
 */
export function costWithVat(
  unitPriceTiyin: Tiyin,
  vatPercent: number,
  quantityMilli: number,
): Tiyin {
  if (unitPriceTiyin <= 0) return 0
  const unitWithVat = (unitPriceTiyin * (100 + Math.max(0, vatPercent))) / 100
  return Math.round((unitWithVat * quantityMilli) / 1000)
}

/**
 * Минимальная наценка (%) которую магазин гарантированно держит при подборе.
 *
 * Бизнес-правило: товар НЕ должен продаваться ниже себестоимости. Хотя бы
 * +5% маржи. distributeDiscount/holistic phase-3 не срезают цену ниже этого
 * флора; manual picker и стратегии предупреждают если приход нельзя продать
 * с такой наценкой (клиент заплатил слишком мало).
 *
 * Хардкод (а не настройка) — осознанное решение пользователя: 5% это
 * минимальная допустимая маржа для всех 4 магазинов, единое правило.
 */
export const MIN_MARKUP_PERCENT = 5

/**
 * 1 сум = 100 тийинов. Цены на ленте всегда в целых сумах (без тийинов/
 * «копеек»). Любой расчёт цены (floor, скидка, надбавка) округляется до
 * кратного этой величины чтобы на фискальном чеке не было `.XX` сум.
 */
export const TIYIN_PER_SUM = 100

/** Округлить тийины ВВЕРХ до целого сума (кратно 100 тийинов). */
export function ceilToSum(tiyin: Tiyin): Tiyin {
  return Math.ceil(tiyin / TIYIN_PER_SUM) * TIYIN_PER_SUM
}

/** Округлить тийины ВНИЗ до целого сума (кратно 100 тийинов). */
export function floorToSum(tiyin: Tiyin): Tiyin {
  return Math.floor(tiyin / TIYIN_PER_SUM) * TIYIN_PER_SUM
}

/**
 * Нижняя граница продажной цены позиции = себестоимость с НДС × (1 + MIN_MARKUP/100),
 * округлённая ВВЕРХ до целого сума (без тийинов).
 *
 * Округление вверх: floor не должен опускаться ниже «себестоимость + 5%»,
 * поэтому ceil (а не round) — гарантирует ≥ cost×1.05 и кратность 1 суму.
 *
 * Ниже этой суммы продавать нельзя. Используется как floor в:
 *   - distributeDiscount (срезка скидкой)
 *   - holistic phase-3 (discount при перенаборе)
 *   - manual picker (предупреждение «ниже +5%»)
 *   - стратегии подбора (предупреждение если pos.totalTiyin < этого флора)
 */
export function priceFloorTiyin(
  unitPriceTiyin: Tiyin,
  vatPercent: number,
  quantityMilli: number,
): Tiyin {
  const cost = costWithVat(unitPriceTiyin, vatPercent, quantityMilli)
  if (cost <= 0) return 0
  return ceilToSum((cost * (100 + MIN_MARKUP_PERCENT)) / 100)
}
