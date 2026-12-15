# CLAUDE.md — заметки для разработчиков

Документ-памятка по проекту. Читать перед тем как трогать код. Обновлять
когда меняются ключевые архитектурные решения или внешние API.

---

## Одной фразой

Десктоп-приложение (Tauri 2) для магазинов в Узбекистане. Принимает
отгрузки из МойСклад (со своего склада, в выбранном статусе) → подбирает
товары с налоговыми приходами на полученную сумму (matcher) → фискализирует
через локальный EPOS Communicator → ОФД ГНК.

> **С 0.12 розницы нет.** Раньше касса пробивала розничные продажи
> (`retaildemand`) точки продаж. Теперь — отгрузки (`demand`), а вход — по
> коду из админки. См. раздел «Отгрузки вместо розницы» ниже.

## Стек

| Слой | Технология | Где |
|---|---|---|
| Каркас | Tauri 2 (Rust) | `src-tauri/` |
| UI | React 18 + TypeScript + Vite + Tailwind | `src/` |
| Локальная БД | SQLite через `tauri-plugin-sql` | `src-tauri/migrations/` |
| HTTP | `tauri-plugin-http` (reqwest, **с фичей `gzip`**) | client.ts/jsonrpc-client.ts |
| Excel | SheetJS (`xlsx` from CDN, не из npm) | `src/lib/esf/excel.ts` |
| Auto-update | `tauri-plugin-updater` + minisign | `src/lib/updater.ts` |
| Печать чека | crate `printers` + raw ESC/POS байты | `src-tauri/src/printer.rs` + `src/lib/printer/` |
| CI | GitHub Actions | `.github/workflows/release.yml` |

## Архитектура (один магазин)

```
МойСклад API ──────HTTPS──────► Toolbox Fiscal (наша программа на Win)
(розничная касса)                    │
                                     │ HTTP localhost
                                     ▼
                             EPOS Communicator (от E-POS Systems)
                                     │
                                     │ PC/SC + крипта
                                     ▼
                              USB-карта EPOS (физическая)
                                     │
                                     ▼
                              ОФД (s2.ofd.uz / soliq.uz)
```

Внутри нашей программы:

```
Polling МойСклад (раз в 30 сек, отгрузки: фильтр склад + статус)
       │
       ▼
ms_receipts (raw JSON отгрузок из МС; старые розничные чеки — там же)
       │
       ▼  на экране чека: свежая отгрузка + связанные платежи
       ▼  (cashin → нал, paymentin → по привязке расчётного счёта)
Matcher (4 стратегии classic + holistic fallback + manual picker)
       │  ↑    targetSumOverrideTiyin ← наличные + карта из платежей
       │  └── читает esf_items (mirror серверного inv_items, sync c reconcile)
       ▼
matches + match_items (план: чем подменить)
       │
       ▼  + AlreadyFiscalizedError guard (запрет повторной фискализации)
       ▼  + ShiftNotOpenError detect (понятный баннер «откройте смену»)
       ▼  + CardKindModal (Korporativ/Jismoniy shaxs — только на печать)
fiscalize() → JsonRpcEposClient.sendSaleReceipt (Api.SendSaleReceipt)
       │       + excludePaymentTiyin (вычитается из noCashSum при split)
       ▼
fiscal_receipts (FiscalSign, card_kind, excluded_payment_tiyin для аудита)
       │
       ▼
printer.rs::print_fiscal_receipt (ESC/POS + Karta turi + сумма без exclude)

Параллельная ветка — смена ККМ (роут /zreport):
   getZReportInfo (раз в 30 сек) → UI данные
   openShift → Api.OpenZReport
   closeShift → Api.CloseZReport → printer.rs::print_z_report (Z auto)

Ветка возврата (роут /refund/:fiscalReceiptId) — см. секцию «Возвраты»:
   Чеки → клик «Возврат» → processRefund()
        → Api.SendRefundReceipt + refundInfo (camelCase, dateTime 14 цифр)
        → fiscal_refunds (UNIQUE на original_fiscal_id — один refund на чек)
        → /api/v1/inventory/unconsume на сервер (idempotent, retry-очередь)
        → печать «ВОЗВРАТ ТОВАРА»
```

## Связанные проекты (где искать что)

| Проект | Локально | GitHub | Что там |
|---|---|---|---|
| **epos_fiscal** (этот) | `~/Desktop/Toolbox-projects/epos_fiscal` | `toolboxbuxoro-web/epos_fiscal` | Tauri-клиент магазинов — этот репо |
| **mytoolbox** (backend+frontend) | `~/Desktop/Toolbox-projects/My_toobox` | `toolboxbuxoro-web/mytoolbox` | Backend Express + Postgres + admin UI Next.js. **Это и есть «сервер mytoolbox»** на который мы ходим за inventory/telemetry. Деплой через Railway (auto-deploy при push в main) |

**Где что в mytoolbox-репо:**
- `backend/src/routes/inventory.js` — `shopRouter` (наш Tauri-клиент сюда ходит, auth по api_key через `requireShopApiKey`) + `adminRouter` (admin UI по JWT). Эндпоинты: `/reserve`, `/confirm`, `/release`, `/extend`, `/unconsume`, `/items`, `/shop/me`, `/events` (SSE), `/telemetry/logs`
- `backend/src/services/inventory/reservations.js` — атомарный reserve/confirm/release с `BEGIN/SELECT FOR UPDATE`
- `backend/src/services/inventory/items.js` — bulk import, item CRUD
- `backend/src/services/inventory/sse.js` — SSE broadcaster для `inv.items.updated`
- `backend/src/middleware/inventoryAuth.js` — `requireShopApiKey` (Bearer)
- `frontend/app/(admin)/inventory/` — admin-страница для бухгалтера (импорт Excel, корректировка приходов)
- `backend/src/db.js` — pg Pool, `db.query(text, params)` интерфейс

**Production-сервер:** Railway, Postgres @ `gondola.proxy.rlwy.net:30902` (login/pass в `mytoolbox/.env` или Railway Variables). Креды для админ-доступа есть в Postgres → Variables → Reset (см. секцию «Безопасность» внизу).

**Когда что менять:**
- Изменения в API контракте → сначала backend (mytoolbox), потом клиент (epos_fiscal)
- Новые поля в `inv_items` / `fiscal_receipts` локально → миграция в epos_fiscal `migrations/`
- Новые поля в `inv_items` / `inv_shops` / `inv_reservations` / `shop_logs` на сервере → миграция в Postgres напрямую (psql) + код в mytoolbox/backend
- Cross-cutting feature (телеметрия, refund-unconsume) → коммит в оба репо, проверить порядок: сначала задеплоить серверную часть, потом тегнуть клиент

## Multi-shop

Каждый магазин = своя Win-машина = свой USB-фискальный модуль = своя
инсталляция нашей программы. БД у каждой своя, в `%APPDATA%`. Между
магазинами — никакого общего состояния.

Если магазины под **одним МС-аккаунтом** — поллер фильтрует по складу
(`SettingKey.MoyskladStoreId`), иначе магазин 1 фискализировал бы отгрузки
магазина 3 через свою USB. Без выбранного склада и статуса опрос не идёт.

## EPOS Communicator: JSON-RPC API

Используем **только JSON-RPC** на `http://localhost:3448/rpc/api`. Legacy
`/uzpos` удалён в 0.10.13 потому что на актуальных версиях Communicator
(3.20+) он урезан — `NO_SUCH_METHOD_AVAILABLE` на `sale`/`fastSale`.

### Формат

JSON-RPC 2.0: `{jsonrpc: "2.0", id, method, params}`. Token не нужен.

Методы: `Api.SendSaleReceipt`, `Api.SendRefundReceipt`, `Api.OpenZReport`,
`Api.CloseZReport`, `Api.GetReceiptCount`, `Api.GetUnsentCount`,
`Api.Status`, `Api.GetZReportInfo` (текущий X/Z-отчёт со всеми тоталами).

**Чего НЕТ в Communicator JSON-RPC:** методов печати X/Z-отчёта. Проверили
4 кандидата (`Api.PrintXReport` / `Api.PrintZReport` / `Api.PrintCurrentZReport` /
`Api.PrintZReportInfo`) — все вернули `NO_SUCH_METHOD_AVAILABLE`. Поэтому
X/Z-отчёт печатаем сами через ESC/POS в `printer.rs` → см. секцию «Z-отчёт ККМ».

### ⚠️ Критичные имена полей в `params.Receipt.Items[]`

```ts
{
  Name: string,           // название товара
  Price: number,          // цена в тийинах за всё quantity (до скидки)
  Discount: number,       // размер скидки в тийинах (0 если нет)
  Amount: number,         // 1 шт = 1000 (миллидоли)
  Barcode: string,        // штрих-код или "0"
  VAT: number,            // сумма НДС в тийинах
  VATPercent: number,     // 0, 12, 15
  Other: number,          // 0
  OwnerType: 0|1|2,       // 0=перепродажа, 1=производитель, 2=услуга
  spic: string,           // ⭐ ИКПУ (17 цифр) — ИМЕННО `spic`, не classCode!
  packageCode: string,    // код упаковки из getICPCPackage(spic)
}
```

**`spic`** — ключевое поле для MXIK. Имя найдено через
`docs.epos.uz/ru/mobile-api/receipts-sale` (E-POS Mobile API того же
производителя). Подтверждено реальной фискализацией с TerminalID
`VG343420011189` в 0.10.12 — MXIK дошёл до ОФД, кешбэк начислился.

**Не менять имя `spic` без проверки!** Communicator JSON-RPC игнорирует
любые альтернативные имена (`classCode`, `Mxik`, `IKPU`, etc) — мы
проверили в 0.10.5–0.10.11 через shotgun-стратегию, ни одно не сработало.

### `params.Receipt` верхний уровень

```ts
{
  Time: string,           // Go-style "2026-05-08 10:57:46" (с пробелом!)
  Items: JsonRpcItem[],
  ReceivedCash: number,   // тийины
  ReceivedCard: number,
  Cashier?: string,       // ФИО — попадает на бумажный чек
}
```

Реквизиты компании (название/ИНН/адрес/телефон) **НЕ передаём** — Communicator
берёт их с физического USB-фискального модуля, привязанного к ГНК.

### В нашем коде
- `src/lib/epos/jsonrpc-client.ts` — типы и клиент
- `src/lib/epos/fiscalize.ts` — построение payload и отправка

### Документация
- `docs/external-apis/universal-communicator.md` — Communicator API (legacy + JSON-RPC)
- `docs/external-apis/epos-mobile-api.md` — E-POS Mobile API (источник имён `spic`, `packageCode`)
- `docs/external-apis/fiscal-drive-service.md` — FiscalDriveService (alt путь интеграции,
  open-source, на :3449/rpc REST, минует E-POS Communicator)

## Pospoint — переход с E-POS Communicator (0.13)

E-POS Communicator скоро отключат; все три кассы (и Хазрати Имом с
FiscalDriveService) переходят на **Pospoint** («мобильная касса», mobkassa.uz).
Это такая же программа на компьютере кассы: `http://127.0.0.1:6461/pospoint`,
подписывает чек ФМ и сама отправляет в ОФД. Бэкенд `FiscalBackend = 'pospoint'`,
переключается на каждой кассе отдельно. Чеки, пробитые до перехода, через
Pospoint не вернуть (владелец: старые чеки забыть). Выжимка API —
`docs/external-apis/pospoint-erp-api.md`, порядок перехода —
`docs/plans/pospoint-switch-checklist.md`.

**Главный инвариант: на документ в ОФД уходит не больше одного чека, а у нас
сохраняется ровно то, что ушло.** Всё ниже — ради него.

**Деньги и формат:**
- Суммы в **сумах**, цена — **за единицу**. Цена за единицу — вверх до
  **целого сума**, излишек — в скидку строки (`toPospointItem`): сумма чека
  совпадает до тийина, на ленте нет тийинов, возврат не упирается в потолок
  кассы. X-отчёт Pospoint в тийинах, Z-отчёт — в сумах.
- `request_json`: `{backend:'pospoint', method, payCheckNumber, params,
  receipt}` — `receipt` в формате FiscalDriveService (его читают История,
  возвраты, синк продаж, печать). **Ключа кассы нет нигде** (request_json,
  логи, телеметрия маскирует 40-hex). `receipt_seq` = `result.id` Pospoint.
- Ответ на чек без `id` или `fiscalSign` — не успех, а «исход неизвестен»
  (`validReceipt`). `success:false` у смены — ошибка.
- Тестовый ключ из документации как боевой не принимается (касса отвечает на
  него случайными данными, а мы считали бы чек пробитым).

**Неизвестный исход — не «не пробит»** (`sendWithRecovery`):
- Нет ответа, обрыв соединения после отправки, непонятный ответ, -13/-32603/
  -32099, код ФМ → поиск `getReceiptByPayCheckNumber`. Нашёлся — успех.
  Не нашёлся — сверяем X-отчёт до/после: счётчики сдвинулись (ФМ подписал
  мимо Pospoint) или сравнить не по чему → блок документа до сверки
  (`fmMaySigned`, 🚨). Не сдвинулись → точно не пробит; 36886/36889/37105
  (и 36913 по апплету) — досылка в ОФД с проверкой прогресса и один повтор;
  37008 — `syncFmState` и повтор.
- Поиск сам не ответил — X-отчёт всё равно сверяем: сдвинулся или не узнали →
  `fmMaySigned`. После 14824 флаг ставится всегда. С флагом «не найден» при
  следующем разборе НЕ значит «не пробит» (Pospoint стирает базу при входе
  по логину) — документ ждёт сверки человеком.
- «Соединение не установлено» (refused) — единственный транспортный сбой,
  когда чек точно не ушёл (`PospointUnavailableError`).
- 36912/36913/36897 значат разное на апплетах 3 и 4 — версию берёт фоновая
  проверка (`setPospointApplet`).

**Журнал попыток** (`SettingKey.PospointPending`, ключ — `payCheckNumber`):
пишется ДО отправки, со снимком «чем довести» (план чека/возврата и оплата) и
отпечатком. Снимается только после записи в БД; сама не истекает. Повтор
документа сначала разбирает прошлую попытку (`resolvePendingAttempt`):
нашлась в Pospoint — сохраняем **её** план, даже если кассир пересобрал чек
(экран говорит об этом — `recoveredPrior`); нет — пробиваем заново под тем
же номером; проверить нельзя — не пускаем. Резервы остатков пишутся в
журнал ДО confirm: упадёт запись чека — повтор подтвердит их же (confirm по
резерву идемпотентен), а не спишет второй раз; запись чека у Pospoint
повторяется (БД бывает занята). Уже сохранённый чек второй раз не пишется
(поиск по признаку). Разбор одной попытки — `pospoint-settle.ts`: фоновая
проверка через 10 минут (сохраняет без печати; 🚨 — только если не вышло
или `fmMaySigned`), кнопки «Проверить» в Настройки → Pospoint и на экране
«Чек по сумме» (он восстанавливает недоразобранный чек из журнала и не даёт
пробить новый, пока старый не проверен). В тестовом режиме попытки не
доводятся.

**Прочее, что нельзя ломать:**
- Операции с кассой строго по одной: очередь запросов в `PospointClient`
  (чек кассира — вперёд фоновых) и замок `runPospointForeground` на чек/
  возврат целиком (двойной клик, фоновое доведение). Только для Pospoint —
  у Communicator нет таймаутов.
- `payCheckNumber` = id документа МС (`build.receipt.id`, у чека по сумме —
  uid экрана; после неизвестного исхода uid не меняется). У возврата —
  `<номер продажи>-R<n>`.
- Возврат: строку продажи касса ищет по ИКПУ или штрихкоду, по названию —
  только если нет ни того, ни другого. В 15 % чеков ИКПУ повторяется — шлём
  только однозначный ключ (`buildPospointRefund`). Сумма — не больше
  стоимости позиций с учётом скидки (тийины округления урезаем, крупный
  перебор — ошибка кассиру). Перед возвратом сверяем, что под номером
  продажи в Pospoint тот же чек (после входа по логину Pospoint стирает базу).
- Возврат только той программой, которой пробита продажа (`fiscalFormatOf`).
- Резерв остатков для Pospoint — 20 минут (разбор сбоя бывает долгим). Если
  по документу остался активный резерв прошлой попытки (release не дошёл),
  сервер отвечает «повтором» без списка — `tryRemoteReserve` отпускает его и
  резервирует заново (раньше падало TypeError).
- Единица: код — из прихода, название — `getMxikInfo` (только точное
  совпадение ИКПУ; кэш в `SettingKey.PospointUnitsCache`, промахи — раз в
  сутки, греется фоном). Нет кода — касса пробьёт с кодом 0 (её право), мы
  пишем error раз в сутки на ИКПУ — бухгалтер правит единицу на soliq.uz.
- Переключение программы фискализации (`switch-readiness.ts`) — только когда
  старая закрыла смену и отправила всё в ОФД (FDS сначала досылаем сами), а
  с Pospoint — ещё и журнал попыток пуст. «Не отвечает» (можно «без
  проверки», это в логах) — только при отказе соединения; не ответила
  вовремя — значит занята отправкой, «подождите и повторите». Другие
  программы не пробивают документ, по которому осталась попытка Pospoint.
- Фоновая проверка (`pospoint-sync.ts`): раз в минуту `/health` (сбой —
  после трёх неудач подряд, дальше проверка каждые 10 секунд и самопочинка,
  см. ниже), раз в 10 минут — ключ/касса/ФМ (состояния
  bad-key, inactive, fiscal-off, demo-limit, pos-auth, fm-disconnected в
  панели), неотправленные чеки (время с которого висят — в
  `SettingKey.PospointUnsentSince`, досылка только если очередь стоит больше
  часа, 🚨 через сутки), журнал попыток, кэш единиц. Пока касса не на
  Pospoint — ФМ не трогает (кнопка «Проверить» до переключения тоже).
- Сторожа неотправленных для E-POS нет намеренно: лишние вызовы Communicator,
  читающие ФМ, расширяют окно «cannot connect card» (см. `getCommunicatorVersionCached`).
  Неотправленное E-POS проверяет переключение (`switch-readiness.ts`).

### Pospoint не принимает чеки: причина и самопочинка (0.13.5)

Хазрати Имом 15.12 простояла с 08:28 до вечера: Pospoint открыт, а сервер
интеграции на 6461 не слушает (так же 17.11, 26.11, 01.12). Pospoint сам
выключает «Режим интеграции» после входа по паролю, и бывает, что
переключатель «включён», а сервер после запуска не поднялся. Лечится
выключением и включением переключателя — кассир этого не делал часами.

- **Снимок системы** — Rust `pospoint_watch.rs`: `pospoint_probe_raw`
  (`netstat -ano`, `tasklist /V /FO CSV /NH`, время работы ПК; без окна
  консоли, с таймаутом). Разбор и диагноз — `pospoint-probe.ts`:
  `not-running` / `not-listening` / `other-address` (выключено «Использовать
  локальный адрес») / `hung` / `port-busy` / `unknown`, у каждого — текст
  кассиру. Слушающий сокет узнаём по внешнему адресу `0.0.0.0:0`, не по
  слову LISTENING (русская Windows). Pospoint опознаём по имени программы,
  запомненному в дни, когда он работал (`SettingKey.PospointProcess`,
  владелец порта), или по имени/заголовку «Pospoint…» — **окна браузеров,
  Проводника, мессенджеров и самой кассы не считаются** (список в
  `NOT_POSPOINT_RX` и в скрипте — держать одинаковыми). Не знаем имени —
  «закрыт» не утверждаем.
- **Самопочинка** — `pospoint-heal.ts` + UI Automation (`pospoint_ui`,
  Windows PowerShell 5.1; скрипт зашит в программу и идёт открытым текстом
  через `-Command`: **без -EncodedCommand и без `-ExecutionPolicy Bypass`** —
  их ловят антивирусы; в скрипте нет двойных кавычек и не-ASCII, тест следит).
  Нажимаем **только если порт никто не слушает** по netstat, и снимок
  достоверен (на Windows всегда есть слушающие порты: пустой netstat =
  команда не сработала → ничего не нажимаем). Перед «выкл» и нажатием кнопки
  скрипт сам смотрит порт ещё раз (.NET `GetActiveTcpListeners`) — слушается
  → `port-listening`, не трогаем. Первые 3 минуты после включения ПК не
  трогаем (`BOOT_GRACE_SEC`). Элемент с «интеграц»/«integra» в имени или
  подсказке, который переключается или нажимается, — ровно один и доступен;
  дальше **все нажатия только по нему** (имя, id, тип из поиска передаются в
  скрипт base64-строками). «Вкл» засчитывается, только если переключатель
  реально «вкл» (toggled-on / already-on / состояние после) — иначе до 5
  повторов и сверка поиском; не подтвердилось → кассиру «режим мог остаться
  выключенным, проверьте значок». После «выкл» «вкл» делаем всегда. Кнопка
  без состояния: первое нажатие должно пройти, иначе второе не делаем; второе
  обязано пройти (повторы). Лимиты: окно смотрим не чаще раза в 3 минуты (с
  нажатием или без), нажимаем не больше 3 раз за сбой и 3 раз в час по всем
  сбоям, не во время чека; весь разбор — в очереди запросов
  (`client.exclusive`). «Проверить» на полосе — свежий разбор сразу
  (`recheckPospointNow`). Выключается в Настройках → Pospoint
  (`SettingKey.PospointAutoHeal`, по умолчанию вкл).
- **Кассиру** — красная полоса сверху всех экранов (`PospointBanner.tsx`):
  «касса сама включает…» или причина и одно действие; гаснет сама (пока
  сбой — проверка каждые 10 с), после — зелёная «снова принимает чеки» на
  20 с. Значок на панели задач мигает один раз за сбой, если касса не
  справилась. «Фискализировать» во время сбоя говорит ту же причину
  (`getLastPospointDiagnosis` в `toUserError`).
- **Журнал** — источник `'pospoint.status'`, уходит на сервер **любого
  уровня** (`listUnsentLogsForServer`): `down` (error, с причиной, процессами,
  портами, временем работы ПК, ответом UI Automation), `healed` (info —
  починила касса, кассиру не ошибка), `heal-failed` (error), `up` (info,
  простой в минутах, кто починил), раз в сутки `identity` (info — имя
  программы и виден ли переключатель, **без нажатий**). Подробных записей —
  не больше 6 сбоев в час, дальше раз в час сводкой. **Что не шлём:**
  пользователя Windows, надписи кнопок окна Pospoint (там бывают товары и имя
  кассира — только тип, id и длина надписи), длинные числа и hex-строки
  вымарываем (`redactForLog`: ключ кассы мог бы быть виден в окне, обрезанный
  ключ серверный фильтр «ровно 40 hex» не поймал бы). Уведомлений владельцу
  нет — по его решению.

**Файлы:** `src/lib/epos/pospoint-client.ts` (протокол, очередь, ошибки),
`pospoint.ts` (перевод чека, журнал, защита от дублей, возврат, X/Z,
сообщения кассиру), `pospoint-sync.ts` (наблюдение), `pospoint-probe.ts` и
`pospoint-heal.ts` (причина сбоя, самопочинка), `src-tauri/src/pospoint_watch.rs`
(netstat/tasklist/UI Automation), `components/PospointBanner.tsx`, `pospoint-settle.ts`
(разбор одной попытки — фон, кнопки «Проверить»), `switch-readiness.ts`,
ветки в `fiscalize.ts`
(`completePospointSale`), `refund.ts` (`completePospointRefund`),
`routes/Zreport.tsx`, `routes/Settings/PospointSettings.tsx`. Тесты:
`epos/__tests__/pospoint.test.ts` (протокол, деньги, сообщения) и
`pospoint-flow.test.ts` (fiscalize/processRefund/фоновая проверка против
поддельной кассы: сбои, повторы, перезапуск, двойной клик, самопочинка),
`pospoint-probe.test.ts` (netstat/tasklist, диагноз), `pospoint-heal.test.ts`
(когда нажимаем и когда — нет).

## МойСклад API — критичные детали

### `Accept-Encoding: gzip` обязателен
Без этого заголовка МойСклад API возвращает **HTTP 415**. Решение:
`tauri-plugin-http = { version = "2", features = ["gzip"] }` в Cargo.toml.
Reqwest сам добавляет заголовок и распаковывает ответ.

### Basic Auth — современный путь
Метод `POST /security/token` через Tauri http возвращает 400 (мистика
Tauri/reqwest). Поэтому в каждом запросе шлём `Authorization: Basic <base64(login:pass)>`.
Хранится base64-credentials в `SettingKey.MoyskladCredentials`.

### Документ дотягивается заново при открытии чека
Отгрузку Receipt.tsx всегда перечитывает из МС (`getSaleDocument`) и
обновляет raw_json: платежи к ней привязывают уже после опроса, статус могли
сменить. Старую розничную продажу — только если нет inline-позиций. Уже
пробитый чек не перечитывается: «оригинал» должен остаться тем, что было
на момент фискализации.

### Polling-курсор
В `DEMAND_SYNC_KEY` (`moysklad.demand_last_sync_epoch_sec`) храним
epoch-секунды самой свежей увиденной отгрузки. Следующий запрос —
`filter=updated>{cursor};store=…;state=…`. Смена статуса двигает `updated`,
поэтому отгрузка, переведённая в «пробить», курсор не проскочит. Первый
запуск и смена склада/статуса — сутки назад. Старый розничный курсор
(`moysklad.last_sync_epoch_sec`) не используется.

## Доменные единицы (критично — не ломать!)

| Что | Единица | Пример |
|---|---|---|
| Денежные суммы | **тийины** (1 сум = 100 тийинов), целое | 5000000 = 50 000 сум |
| Количество товара | **тысячные** (1000 = 1 шт) | 2500 = 2.5 кг |
| Время в БД | **epoch секунды** | now() helper |
| Дата для МС filter | `YYYY-MM-DD HH:MM:SS.SSS` UTC | `formatMsMoment` |
| Дата `Receipt.Time` (JSON-RPC sale/refund) | **Go-style с пробелом**, локальное время | `2026-05-04 15:30:00` (через `formatGoTime`) |
| **`refundInfo.dateTime`** (внутри refund-payload) | **строго 14 цифр** YYYYMMDDHHMMSS без разделителей | `20260516095418` (через `toRefundDateTime` — выкидывает нецифры, первые 14) |
| `fiscal_receipts.fiscal_datetime` (хранилка) | Как вернул Communicator — может быть либо | `20260516095418` или `2026-05-16 09:54:18` |

Любой числовой расчёт с деньгами — в тийинах. Конвертация только на
вход (Excel) и UI-форматирование (`format.ts`).

**`refundInfo.dateTime` критично** — формат с разделителями (Go-style/ISO)
ОФД не парсит и refund попадает в «Бириктирилмаган» (не привязан к оригиналу).
`toRefundDateTime()` в `refund.ts` нормализует любой формат.

## ИКПУ и приходы

ИКПУ (17 цифр) и `packageCode` — обязательны для каждой позиции в чеке
по налоговому кодексу РУз. С 01.07.2022 штраф 1% за указание чужого ИКПУ.

В `esf_items` храним:
- `class_code` — ИКПУ
- `package_code` — код единицы измерения
- `qty_received` / `qty_consumed` — приход и сколько уже использовано

Matcher выбирает товары так, чтобы суммарно совпадало по цене и НДС
с оригинальным чеком из МойСклад.

**Юридический нюанс:** подмена ИКПУ — серая зона. Юзер взял на себя
ответственность. Журнал замен — `replacement_log` для аудита.

## Matcher: цена и четыре стратегии + manual

### Формула продажной цены

`selling = round_up(unit_price × (1 + markup/100) × (1 + vat/100), step)` —
**последовательно**, не суммой 22%. Дефолты: markup 10%, step 1000 сум.

Пример: приход 5959.28 сум, markup 10%, НДС 12%, шаг 1000 →
`5959.28 × 1.10 × 1.12 = 7341.63` → округление вверх → **8000 сум**.

Себестоимость с НДС: `unit_price × (1 + vat/100)` × quantity — функция
`costWithVat`. Голая себестоимость без наценки.

**Минимальная наценка (floor) = себестоимость × (1 + 5%)** — функция
`priceFloorTiyin`, константа `MIN_MARKUP_PERCENT = 5` (хардкод). Это
нижняя граница цены при подборе: товар не продаётся ниже «себестоимость
+ 5%». Применяется в:
- `distributeDiscount` — скидка не режет ниже floor (раньше резала до
  голой себестоимости = 0% маржи)
- `holistic` фаза-3 (discount при перенаборе) + global floor check
- `holistic` фаза-1 greedy (скипает товар если floor > sellingPrice)
- **post-match warning** в `buildMatch`: если `effectivePrice < floor`
  (бывает у linked-ms/price-bucket где цена = `pos.totalTiyin`, и клиент
  заплатил меньше чем себестоимость+5%) → жёлтый warning кассиру
  «продаётся ниже минимальной цены». НЕ блокируем — цену чека МС менять
  нельзя, клиент уже заплатил. Кассир может заменить товар через ручную
  сборку.

При наценке 10% (дефолт) calculated selling всегда выше floor (+5%),
поэтому floor влияет только когда `distributeDiscount` срезает цену
или когда цена = `pos.totalTiyin` (клиент заплатил мало).

### Округление цен — БЕЗ тийинов на ленте

Цена товара на фискальной ленте **никогда не имеет тийинов** (дробных
сум) — всё кратно 1 суму (100 тийинов). Хелперы в `strategies.ts`:
- `TIYIN_PER_SUM = 100`
- `ceilToSum(t)` — вверх до целого сума
- `floorToSum(t)` — вниз до целого сума

Где применяется:
- `calculateSellingPrice` — round_up до `roundUpToSum` (default 1000 сум),
  уже кратна шагу → без тийинов
- `priceFloorTiyin` — `ceilToSum(cost × 1.05)`, floor кратен 1 суму.
  Раньше был `Math.round` → floor имел тийины (705.**60** сум), и когда
  discount срезал до floor — цена на ленте получала тийины
- `distributeDiscount` / `distributeBump` — распределяют diff в **целых
  сумах** (`floorToSum(remaining)` дробится на whole-sum чанки). Сабсумный
  остаток (< 1 сум) для дробного target не распределяется — в UZ-рознице
  суммы всегда целые, поэтому остаток = 0 и сумма сходится ТОЧНО

**Валидация на проде:** 16179 реальных чеков (таблица `receipts` FinCore)
— **99.91% суммы кратны 1000 сум** (целые). 14 чеков (0.087%) с тийинами
— артефакты округления МС (бонусы/скидки/FX), все в пределах **1-2 тийинов**
от целого сума (.01/.98/.99). Для них сабсумный остаток не распределяется,
в пределах EPOS-tolerance (10000 тийинов = 100 сум). Допущение «UZ-розница
= целые сумы» подтверждено.

Тесты:
- `rounding-real-data.test.ts` — реальные приходы Xonabod из БД, 210
  selling-цен × markup/step, ноль тийинов
- `distribute-rounding.test.ts` — симуляция distribute, инвариант «нет
  тийинов + сумма сходится точно»
- `real-receipts-rounding.test.ts` — реальные суммы 27 чеков (целые +
  дробные), валидация остатка < 1 сум

### НДС override (общий режим магазина)

`SettingKey.DefaultVatPercent` (default `'12'`) — override `inv_item.vat_percent`
для **всех** товаров пула в `loadMatcherPool`. Магазин на общем режиме РУз
продаёт всё с НДС 12% независимо от того что указал поставщик в ЭСФ
(упрощенцы шлют 0%). Override применяется в pool → matcher → fiscalize →
печать одновременно. Если магазин на упрощёнке — поставь `'0'`.

### Стратегии (по очереди для каждой позиции)

1. **linked-ms** — в МС-модификации есть характеристика «Бухгалтерское
   наименование» (имя как в `esf_items.name`) → smart-search по пулу
   (exact → substring ≥15 символов с model-token → token-fuzzy ≥50%
   + model-token). Самая надёжная — явная связка от бухгалтера.
   Swap между **батчами** одного buh-name + split разрешены.
2. **passthrough** — есть приход с тем же ИКПУ и достаточным остатком →
   фискализируем «как есть». Цена = расчётная продажная.
3. **price-bucket** — нет ИКПУ или нет остатка → ищем товар, у которого
   расчётная цена близка к `pos.totalTiyin` в пределах `toleranceTiyin`.
   **В чек пишем `pos.totalTiyin` (не calculated)** — клиент заплатил
   эту сумму, фискализируем именно её.
4. **multi-item** — greedy knapsack по убыванию цены, набираем N товаров
   на сумму ± tolerance. Лимит N — `maxMultiItem` (default **10**, был 5).

**Manual picker (UI fallback)** — если ни одна не сработала, позиция
попадает в `match.positions` с пустым `candidates[]` (раньше уходила
только в warnings). UI рисует строку «не подобрано» + кнопку «Подобрать
вручную» → модалка с индексированным поиском по всему пулу + фильтром
по цене. `replacePositionManual()` атомарно заменяет позицию и
проверяет `costWithVat ≤ pos.totalTiyin` (нельзя в убыток).

### Pool-фильтр (важно)

`loadMatcherPool`:
- Только `source='remote'` (synced from mytoolbox), legacy excel-импорты
  с `server_item_id IS NULL` исключены — они не работают в multi-shop.
- Исключаем приходы без `class_code` (ИКПУ обязателен по mobile-api E-013).
- **`package_code` НЕ требуем** — по mobile-api он ❌ опциональное
  (E-014 только при НЕВЕРНОМ коде). Раньше зря фильтровали — товары с
  валидным ИКПУ но без package_code выпадали из подбора.
- НДС override (см. выше).

### Финальное выравнивание суммы

После основного цикла (если флаг `discountForExactSum=true`):

- `distributeDiscount` — matched > target → срезаем скидкой. Cap
  `maxDiscountPerItemTiyin` (default 200_000 = 2000 сум). Floor —
  себестоимость с НДС (нельзя продавать в убыток).
- `distributeBump` — matched < target → надбавка к цене. **Отдельный**
  cap `maxBumpPerItemTiyin` (default **1_000_000 = 10000 сум**, не общий
  с discount). Bump = легальная наценка, нет cost-floor — можно поднимать
  выше. Дефолт 10000 сум закрывает разрывы 20-54к при «дырявом» складе.

Один флаг → точное совпадение в обе стороны. По дефолту флаг **включён**
(в Receipt.tsx fallback `null → true`).

### tolerance дефолт

`Receipt.tsx::DEFAULT_TOLERANCE_TIYIN = 500_000` (5000 сум). Раньше 100k
(1000 сум) — при округлении цен до 1000 и редком складе ничего не
матчилось. ±5000 + bump 10000 закрывает разумные разрывы. В чек всё
равно пишется `pos.totalTiyin` (что заплатил клиент) — расширение
безопасно. Переопределяется через `SettingKey.MatchToleranceTiyin`.

### Holistic: мелочь только на хвост (0.12.2)

Когда позиции МС не сходятся, `holistic.ts` собирает чек на сумму: крупные
товары по убыванию цены, сколько влезает, а остаток — мелочью (≤ 20 000 сум)
**наименьшим числом штук**, недобор — надбавкой.

До 0.12.2 крупное намеренно не закрывало последние 30 000 сум (резерв под
мелочь), а остаток добирался первой найденной комбинацией. Итог: каждый чек
съедал 30–60 тысяч мелочи пачками по 10–20 штук, партия мелочи жила ~2 дня,
владелец дважды жаловался («суммы до 10 тысяч расходуются очень быстро»).
Потолок 20 штук в строке (0.11.34) лечил симптом — мелочь просто
размазалась по большему числу строк.

**Перед правкой подбора — прогон истории.** `__tests__/history-replay.test.ts`
гоняет реальные чеки с восстановленным по `inv_events` складом и сравнивает с
тем, что было в жизни. Данные не в репозитории (он публичный, в истории
себестоимость): выгрузка — четыре SELECT-а из шапки файла.

```bash
HISTORY_DIR=/путь/к/выгрузке npx vitest run history-replay --reporter=verbose
```

Цифры 0.12.2 на периоде 01.09–22.10.2026 (2 379 чеков): мелочи 20 724 шт →
2 306, строк больше 5 шт 1 198 → 11, все чеки собраны, себестоимость
списанного почти та же (+1%).

### Пул товаров — один запрос на чек

`loadMatcherPool` грузит все `esf_items` с `available >= 1000` ОДИН раз
и предрасчитывает `sellingPrice` для каждого. Все 3 стратегии работают
по этому пулу in-memory. Раньше каждая стратегия делала свой
`listEsfItems(limit:5000)` × N позиций — UI лагал на чеках 5+ позиций.

### «Подобрать» — без похода на сервер, пока кэш свежий (0.13.6)

Все чеки касс — «Чек по сумме». Его «Подобрать» (и «Собрать вручную»)
раньше на КАЖДОЕ нажатие делал `syncFromServer({ forceFull: true })`:
выгрузка всех ~1,5 тыс. приходов с сервера и по каждой строке свои SELECT и
UPDATE через плагин SQL (каждый UPDATE — транзакция с записью на диск), хотя
остаток был у 27. Сам подбор быстрый — замер 0.13.6: ≤ 1,4 мс на 2000
позиций и сумму 20 млн сум; ждали синхронизацию.

- `freshPool` (`FreeReceipt.tsx`): кэш свежий (`isInventoryCacheFresh()` —
  SSE на связи, полная синхронизация < 6 минут назад, кэш не под
  подозрением) → подбираем сразу. Иначе синхронизация, но ждём ≤ 8 с; не
  успела или упала (плохая сеть) — 2 минуты её не ждём, она идёт фоном
  (`ensureFreshForMatching`). Остатки перед пробитием всё равно сверяются с
  сервером (preflight).
- «Товара уже нет» (`InventoryConflictError`) → `markInventoryCacheSuspect()`
  + фоновая полная синхронизация: следующий подбор не возьмёт тот же кэш.
- Полная синхронизация читает локальное зеркало одним запросом и пишет
  только изменившиеся строки (`sameAsRemote` сравнивает всё, что пишет
  синхронизация; числа-строки из Postgres приводятся). Выгрузку «только
  изменений» для подбора НЕ используем: сервер не двигает `updated_at` при
  резервах и продажах — она не увидела бы, что другая касса продала
  последнюю штуку.

### Услуги (`assortment.meta.type === 'service'`)

В МС магазины используют тип service для нетоварных позиций: имя
кассира («Турсуной кушмуродова»), доставка, монтаж, гарантия.
**В фискальный чек УЗ услуги не идут** — кассовый аппарат пробивает
только товары с ИКПУ. `extractPositions` фильтрует их по
`assortment.meta.type === 'service'` ещё до matcher.

### Бонусы / частичная оплата

В МС `rd.sum` — что покупатель РЕАЛЬНО заплатил (после вычета бонусов).
Сумма позиций может быть **больше** — например покупка на 1 000 000,
100 000 закрыто баллами, к оплате 900 000.

- `rd.sum <= 0` → возврат пустого результата + warning (фискализация
  не нужна, ОФД не примет нулевой чек).
- `rd.sum < positionsSum` → **скейлим позиции пропорционально** до подбора:
  `pos.totalTiyin × (rd.sum / positionsSum)`. Matcher работает уже со
  скейленными позициями.

### Оплата: из связанных платежей отгрузки

У отгрузки нет `cashSum`/`noCashSum`/`qrSum`. Оплата — связанные документы
(`demand.payments`): приходный ордер (`cashin`) — всегда наличные, входящий
платёж (`paymentin`) — по расчётному счёту (`organizationAccount`) и
привязке счетов (`SettingKey.MoyskladPaymentAccounts`: cash / card /
exclude). Сумма по отгрузке — `operations[].linkedSum`, не `sum` платежа:
один платёж часто закрывает несколько документов.

Пробивается только **полностью оплаченная** отгрузка (Click/Payme — тоже
оплата). Частичную нельзя: чек на полученную часть пометил бы отгрузку
пробитой, а доплату потом не дала бы пробить защита от двойной
фискализации. Сумма чека = наличные + карта, но не больше суммы отгрузки
(переплату пробивать нечем); Click/Payme (exclude) в чек не входят. `fiscalize()` получает
`payment: {cashTiyin, cardTiyin}` и делит matchedTotal в той же пропорции
(`splitPayment`, остаток округления — в карту). Без оплаты fiscalize
бросает ошибку: молчаливый откат «всё наличными» у отгрузки без платежей
отправил бы в ОФД выдуманный тип оплаты.

Пробить нельзя (баннер + кнопка неактивна): нет проведённых платежей,
платёж на счёт без привязки, оплачено не полностью, отгрузку вывели из
статуса «пробить», платежи не дотянулись из МС. Код: `moysklad/demand-payment.ts` (арифметика),
`moysklad/document-payment.ts` (что видит экран; старые розничные чеки —
разбивка из самого чека).

## Click/Payme — частичная фискализация

Магазин в РУз часто принимает оплату через **Click / Payme / Apelsin** —
эти электронные платежи **НЕ фискализируются** через ОФД (магазин ведёт
их отдельно, обычно на упрощёнке или через другое юр.лицо). Нужен
механизм исключить такую сумму из фискального чека.

> **С 0.12 ручного поля нет.** Click/Payme определяется по счёту входящего
> платежа (привязка «Мимо ОФД» в Настройках → «Счета оплаты»), остальное в
> этом разделе описывает прежнюю схему: `excludePaymentTiyin` по-прежнему
> пишется в `fiscal_receipts.excluded_payment_tiyin`, но теперь это «всё
> непробитое» (Click/Payme + неоплаченный остаток), вычисленное из платежей.

### Семантика (до 0.12)

Кассир в Receipt.tsx видит мини-карточку «Сумма через Click/Payme» с
input-полем. Вводит сумму электронной оплаты — matcher пересобирает
план на оставшуюся (rd.sum − exclude), фискальный чек уходит в ОФД
только на эту меньшую сумму.

Пример: МС-чек 300 000 (150к нал + 150к Click) → кассир вводит 150 000
в поле → фискальный чек = 150 000 нал → ОФД получает 150 000.

### Flow

```
Receipt.tsx
  ├─ excludeTiyin state (default 0)
  ├─ input + debounced 400ms → load() → buildMatch
  │
  ▼  opts.targetSumOverrideTiyin = rd.sum − excludeTiyin
matcher/index.ts::buildMatch
  ├─ effectiveTarget = override ?? receipt.sum
  ├─ scaling позиций пропорционально к effectiveTarget
  ├─ holistic.planHolistic(effectiveTarget, ...) — если fallback нужен
  ├─ distributeDiscount/Bump → targetSum = effectiveTarget
  ▼  matchedTotal ≈ effectiveTarget
fiscalize() opts.excludePaymentTiyin
  ├─ determinePaymentFromMs(rd, matchedTotal, excludePayment):
  │    cash = rd.cashSum (как есть)
  │    effectiveCard = max(0, rd.noCashSum + rd.qrSum − excludePayment)
  │    total = cash + effectiveCard
  │    receivedCash/Card = пропорция от matchedTotal по этому split
  │
  ├─ Api.SendSaleReceipt → ОФД (только фискальная часть)
  ▼
fiscal_receipts INSERT:
  excluded_payment_tiyin = excludePayment  ← для аудита/отчётов
  card_kind                                 ← (если карта была)
```

### Граничные случаи

| Кейс | Поведение |
|---|---|
| `exclude = 0` | Всё как раньше, override не передаётся в matcher |
| `0 < exclude < rd.sum` | Фискальный чек на (rd.sum − exclude). Кнопка «Фискализировать» |
| `exclude >= rd.sum` | Effective = 0. Кнопка меняется на **«Отметить как не фискальный»** → `ms_receipts.status='not_required'`, ОФД ничего не получает |
| `exclude > noCashSum + qrSum` | Предупреждение в UI: «больше безналичной части МС». Не блок — кассир знает что делает. effectiveCard кэпится на 0 |
| `exclude < 0` или `> rd.sum` | Игнорируется (input заклампован; override в matcher тоже отбрасывается) |

### Refund / reprint

- **Refund** работает с **фискальным** итогом (150к), не с МС (300к).
  Excluded часть Click возвращается через кабинет Click — **вне нашего флоу**.
- **Reprint копии** из Истории — берёт сумму из `request_json`
  (это 150к, что ушло в ОФД). Никаких пересчётов.
- **excluded_payment_tiyin** хранится в БД для отчётов «сколько было
  Click/Payme за день/месяц» (отчёты в Phase 2, поле уже сохраняется).

### Юр.аспект

МС-чек 300к, фискальный 150к → расхождение видно при сверке. Магазин
принимает риск перед ГНК. Та же серая зона как и подмена ИКПУ. Юзер
дал на это согласие, программа — инструмент.

### Файлы

- `src/lib/matcher/types.ts` — `MatcherOptions.targetSumOverrideTiyin`
- `src/lib/matcher/index.ts` — `effectiveTarget` в `buildMatch` +
  `recalculateAfterSwap` / `rebuildPositionWithSplit` / `replacePositionManual`
- `src/lib/epos/fiscalize.ts` — `FiscalizeOptions.excludePaymentTiyin`,
  `determinePaymentFromMs` с третьим параметром
- `src/lib/db/types.ts` — `FiscalReceiptRow.excluded_payment_tiyin`,
  `MsReceiptStatus` += `'not_required'`
- `src/lib/db/fiscal-receipts.ts` — INSERT с новой колонкой
- `src/routes/Receipt.tsx` — input UI + `markNotRequired()` handler
- `src-tauri/migrations/010_fiscal_receipts_excluded_payment.sql` — ALTER ADD COLUMN

## Отгрузки вместо розницы (0.12)

Розничных продаж больше нет — касса пробивает **отгрузки** (`entity/demand`).

| Что | Где настраивается | Кто |
|---|---|---|
| Доступ к МойСклад (логин+пароль), кассир | админка mytoolbox → «Магазины» → «МС» | админ |
| Код подключения кассы | админка → «Магазины» → «Код» | админ |
| Склад, статус «пробить», привязка счетов к типу оплаты | касса → Настройки → МойСклад | кассир, один раз |

**Вход по коду.** Кассир вводит `ABCD-EFGH` (Crockford base32, без I/L/O/U)
→ `POST /api/v1/inventory/connect` → ключ магазина, доступ к МС и ранее
выбранные склад/статус/счета. Регистр, пробелы, дефис и русская раскладка
не важны (сервер нормализует, кириллическое «А» = латинское A). На сервере
хранится только sha256 кода; код многоразовый до перевыпуска, попытки
ограничены (10 на адрес и 100 всего за 15 мин). Старый `POST /login` по
паролю МС сервер ещё принимает — для касс, которые не обновились.

**Выбор кассы хранится на сервере** (`PATCH /shop/me/moysklad` →
`inv_shops.moysklad_store_* / demand_state_* / payment_accounts`). Списки
складов, статусов и счетов касса берёт из МС сама — она ходит туда напрямую,
а бэкенд работает через общий токен компании, не через учётки магазинов.
При старте (`syncShopConfig`) касса только заполняет пробелы с сервера и не
перетирает локальный выбор: отправка могла не пройти без связи.

**Раскатка.** Сначала сервер (новые колонки и эндпоинты добавочные, старые
кассы продолжают работать), потом релиз кассы. Обновившаяся касса без
выбранного склада и статуса ничего не опрашивает и показывает это в панели
состояния — кассир выбирает их в Настройках. Непробитые розничные чеки из
очереди пробиваются как раньше: разбивка оплаты берётся из самого чека.

**Файлы.** Касса: `moysklad/client.ts` (listRecentDemands, getSaleDocument,
listDemandPayments, справочники), `moysklad/demand-payment.ts`,
`moysklad/document-payment.ts`, `moysklad/poller.ts`, `routes/Receipt.tsx`
(DemandPaymentCard), `routes/Settings.tsx` (склад/статус/счета),
`inventory/login.ts` (signInWithCode), `routes/Login.tsx`. Сервер:
`services/inventory/connectCode.js`, `shops.js` (signInWithCode,
generateConnectCode, setDemandConfig), маршруты `/connect`,
`/shop/me/moysklad`, `/admin/.../shops/:id/connect-code`. Розничная смена
МС (`shift-runtime.ts`) удалена — у отгрузок смены нет.

## Телеметрия — error-логи на mytoolbox

С 0.10.31 шлём `level='error'` логи на сервер для централизованного
debugging'а 4 магазинов. Админ видит ошибки всех в одной admin-панели
mytoolbox без подключения к каждой Win-машине отдельно. Critical-ошибки
типа `🚨 refund в ОФД но не сохранён локально` → Telegram-алерт сразу.

### Что шлётся

- `level='error'` (включая помеченные как CRITICAL — это всё ещё error
  по уровню, но с маркером 🚨 в message)
- info/debug/warn остаются **локально** в `logs` таблице SQLite
- ПД клиента (`pinfl`, `tin`, телефон, email) предварительно убираются
  `scrubText` через regex-замену

### Архитектура

```
log.error(...) → INSERT logs (sent_to_server=0)
                       │
                       ▼  раз в 30 сек
              src/lib/telemetry.ts::flushLogsToServer
                       │
                       ├─ listUnsentLogsForServer(limit=50)
                       ├─ scrubText(message) + scrubText(details)
                       ├─ POST /api/v1/inventory/telemetry/logs
                       │     Bearer <InventoryShopApiKey>
                       │     { shop_slug, app_version, logs: [...] }
                       ├─ 200 OK → markLogsSentToServer(ids)
                       ├─ 404 → markSent (endpoint не задеплоен — не циклимся)
                       └─ 5xx/network → exp backoff (1/2, 1/4, ... шанс на следующий тик)
                       ▼
              mytoolbox.shop_logs (TTL 90 дней)
                       │
                       ▼
              admin UI + Telegram-бот на CRITICAL
```

### Серверный контракт (для mytoolbox-репо)

**Endpoint:** `POST /api/v1/inventory/telemetry/logs`

**Auth:** `Authorization: Bearer <api_key>` — тот же что для inventory.

**Request body:**
```json
{
  "shop_slug": "toolbox-honabod",
  "app_version": "0.10.31",
  "logs": [
    {
      "ts": 1735056000,
      "level": "error",
      "source": "refund",
      "message": "🚨 КРИТИЧНО: refund в ОФД (FiscalSign=ABC123) ...",
      "details": "{\"fiscal\":{...},\"originalFiscalId\":42}",
      "local_log_id": 1234
    }
  ]
}
```

**Response:** `{ "ok": true }` на success. Body не обязателен для клиента —
Tauri проверяет только status 2xx.

**Серверная таблица (примерная схема):**
```sql
CREATE TABLE shop_logs (
  id              BIGSERIAL PRIMARY KEY,
  shop_id         INT NOT NULL REFERENCES inv_shops(id),
  ts              TIMESTAMP NOT NULL,
  level           VARCHAR(10) NOT NULL,
  source          VARCHAR(50) NOT NULL,
  message         TEXT NOT NULL,
  details         JSONB,
  app_version     VARCHAR(20),
  local_log_id    INT, -- для дедупа + трассировки
  received_at     TIMESTAMP DEFAULT NOW(),

  UNIQUE (shop_id, local_log_id)  -- дедуп при retry клиента
);
CREATE INDEX idx_shop_logs_ts ON shop_logs(ts DESC);
CREATE INDEX idx_shop_logs_critical ON shop_logs(received_at)
  WHERE message LIKE '%🚨%' OR message LIKE '%КРИТИЧНО%';
```

**TTL:** удалять `received_at < NOW() - 90 days` (job раз в день).

**Telegram-бот** слушает `INSERT` через triggers/notify где message
содержит `🚨` или `КРИТИЧНО` → шлёт в чат админа. Spam-protection:
дедуп по message-fingerprint не чаще 1/час.

**Дедуп:** на сервере `UNIQUE(shop_id, local_log_id)` — повторный
POST одного и того же лога (например после ретрая при network glitch)
не создаст дубликат.

### Opt-out

`SettingKey.TelemetryEnabled` (default 'true'). Магазин может выключить
через Настройки → секция «Inventory» → «Отправлять ошибки на сервер
для анализа». Tauri-клиент мгновенно остановит flush на следующем тике
(не сразу — настройка читается каждый цикл).

### Файлы

- `src-tauri/migrations/011_logs_telemetry.sql` — ALTER TABLE logs ADD COLUMN sent_to_server
- `src/lib/log.ts` — `listUnsentLogsForServer`, `markLogsSentToServer`
- `src/lib/telemetry.ts` — главный модуль, flusher, scrubText, ensureTelemetryStarted
- `src/lib/db/types.ts` — `SettingKey.TelemetryEnabled`
- `src/routes/Settings.tsx` — selector «Отправлять ошибки на сервер»
- `src/App.tsx` — `ensureTelemetryStarted()` в useEffect

## Тестовый режим (`SettingKey.TestMode`)

Флаг в Настройках. Если включён — fiscalize.ts:
- НЕ дёргает Communicator
- НЕ пишет в `fiscal_receipts` реальный TerminalID/FiscalSign
- Печатает чек на термопринтер с шапкой **«ТЕСТ — НЕ ФИСКАЛЬНЫЙ ЧЕК»**

Цель — проверить подбор + раскладку по позициям без реальной отправки
в ОФД (карта USB в этот момент может ещё не быть подключена). По
дефолту флаг сбрасывается в false при чистой установке.

## Печать чека (Xprinter XP-80 USB)

Подсистема в `src-tauri/src/printer.rs` + JS-обёртка `src/lib/printer/`.

### Технические детали

- **Crate `printers`** — обёртка над winspool на Win, CUPS на Mac/Linux.
- **На Win — raw_properties = `{}` (пустой)**. winspool ожидает «RAW»
  сам по себе и валится с `StartDocPrinterW failed` если передать ему
  `application/vnd.cups-raw`. Поэтому `cfg(windows)` ветка пустая.
- **Кодировка кириллицы — CP866 (DOS Cyrillic)**. На Xprinter код 17.
  Конвертация через `encoding_rs::IBM866`. Пробовали WCP1251 (код 46) —
  на этой модели маппится на греческий/математические символы.
- **ESC/POS** — посылаем raw байты: cut, размер шрифта, выравнивание,
  и **native QR через `GS ( k`** (без рендера PNG).

### Когда печатается

После успешной фискализации (или сразу в тестовом режиме). Печать
«fire-and-forget» — ошибка принтера не ломает фискализацию (в логах).

### Что показывает

- Реквизиты компании / магазина / кассира (из Settings)
- Дата+время фискализации
- Список позиций: имя, ИКПУ, qty, цена, **скидка отдельной строкой
  («Skidka:»)** если distributeDiscount/Bump применили, итого позиции
- ИТОГО, тип оплаты, сумма НДС
- TerminalID / ReceiptSeq / FiscalSign
- QR-код на ОФД-сайт (https://ofd.soliq.uz/...)

В тестовом режиме вместо TerminalID/FiscalSign — заглушка.

## Z-отчёт ККМ

Раздел «Смена» (роут `/zreport`, пункт «Смена» в сайдбаре с иконкой
`ClipboardList`). UI повторяет E-POS Cashdesk: 2×2 сетка (инфо смены /
чеки / продажи / возвраты) + большая кнопка «Закрыть смену» + иконка
принтера для X-отчёта. Auto-refresh каждые 30 сек.

### Архитектура: данные от Communicator, печать сами

Communicator JSON-RPC даёт **только данные** (`Api.GetZReportInfo`,
`Api.OpenZReport`, `Api.CloseZReport`). Метода печати X/Z **нет** —
проверено curl'ом 4 кандидатов, см. Pitfalls.

Поэтому:
- **Данные**: `JsonRpcEposClient.getZReportInfo()` → `JsonRpcZReportInfo`
  с тоталами (TotalSaleCount/Cash/Card/VAT, TotalRefundCount/..., FirstReceiptSeq,
  LastReceiptSeq, OpenTime, CloseTime, TerminalID, Number).
- **Печать**: своя Rust-команда `print_z_report` в `src-tauri/src/printer.rs`
  — формирует ESC/POS байты по тому же шаблону что бумажный X-отчёт от
  E-POS Cashdesk (CHEKLAR / TO'LOVLAR / QAYTARUVLAR / JAMI блоки), пишет
  кириллицу в CP866 как и чек.

### Открытие смены: guard от двойного открытия

`openShift()` сначала зовёт `getZReportInfo()`. Если ответ есть и `CloseTime
=== ''` → смена уже открыта, просто обновляем UI и выходим **без** вызова
`openZReport`. Это решает кейс когда первый `getZReportInfo` упал по timeout,
UI показал «Смена не открыта», юзер нажал «Открыть» → Communicator справедливо
ругается что смена и так открыта (с пустым `message`, см. формат ошибок ниже).

### Retry в `refresh()`

Communicator иногда занят отправкой чека в ОФД и отвечает timeout. До 3
попыток с exp backoff (300ms → 900ms). Если упасть с первой — юзер увидел
бы пустой стейт и нажал бы «Открыть», что только запутало бы всё.

### Auto-print Z при закрытии смены

После успешного `closeZReport` тихо вызывается `printReport(true)`. Если
печать упала (нет принтера, оффлайн) — пишем warn в логи, **не** ломаем
закрытие. Смена уже закрыта в ОФД, это главное.

### Формат ошибок Communicator

JSON-RPC Communicator иногда возвращает `code/data` без `message`. Поэтому
в `formatEposError()` мы аккумулируем всё что есть: `message · code=N ·
data=<json>`. Иначе в UI выводилось бы пустое «Не удалось закрыть смену:».

### В нашем коде

- `src/routes/Zreport.tsx` — UI, refresh, openShift с guard'ом, closeShift с auto-print
- `src/lib/printer/index.ts` — `printZReport(printerName, data)` + `ZReportPrintData` интерфейс (mirror Rust-структуры)
- `src-tauri/src/printer.rs` — `print_z_report` Tauri-команда + `build_z_report` (ESC/POS байты) + struct `ZReportPrintData`
- `src/lib/epos/jsonrpc-client.ts` — `getZReportInfo()`, `openZReport()`, `closeZReport()` + интерфейс `JsonRpcZReportInfo`

## Возвраты (refund) — full feature

Кассир из Чеков → клик «Возврат» на ранее фискализированном чеке →
`/refund/:fiscalReceiptId` → `processRefund()` отправляет `Api.SendRefundReceipt`
в Communicator → ОФД и пишет `fiscal_refunds`.

### Привязка к оригиналу — **критично** для ОФД

Communicator/ОФД требует блок `refundInfo` в payload с ссылкой на оригинал.
Без правильной привязки refund попадает в soliq.uz как «Бириктирилмаган»
(не привязан к продажному чеку).

```ts
const refundReceipt = {
  Time: formatGoTime(new Date()),
  Items: originalReceipt.Items,    // 1-в-1 как ушло в ОФД при продаже
  ReceivedCash: refundCash,
  ReceivedCard: refundCard,
  RefundInfo: refundInfo,          // PascalCase — на всякий случай
  refundInfo,                      // camelCase — ОСНОВНОЙ по доке E-POS
}
```

**2 правила** (нашли эмпирически после провала первой версии):
1. **Имя поля — `refundInfo` (camelCase).** Шлём оба варианта (как с `spic` —
   belt & suspenders). PascalCase `RefundInfo` Communicator игнорирует.
2. **`dateTime` — строго 14 цифр `YYYYMMDDHHMMSS`.** Helper
   `toRefundDateTime()` нормализует любой формат (Go-style «2026-05-16
   09:54:18», ISO с мс, уже 14 цифр) выкидывая нецифры и беря первые 14.

### Идемпотентность + защита

- `fiscal_refunds.original_fiscal_id` **UNIQUE** — один продажный чек =
  один refund. Повторный клик «Возврат» получает `RefundAlreadyExistsError`.
- При успехе: INSERT `fiscal_refunds` + POST `/api/v1/inventory/unconsume`
  на сервер (возврат остатка в пул) → SSE-broadcast другим магазинам.
- `/unconsume` идемпотентен по `refund_fiscal_sign` (сервер проверяет
  `inv_events` на наличие события `unconsumed` с этим признаком).
- Если `/unconsume` упал (сеть/404) → строки кладутся в
  `inv_pending_confirms` с `op_type='unconsume'`, `retryUnconsumePending()`
  добивает на старте app + периодике, реконструируя items из
  `fiscal_refunds→fiscal_receipts→match_items→server_item_id`.

### Печать refund-чека

Шапка **«QAYTARUV / ВОЗВРАТ ТОВАРА»** (двойная высота+ширина, жирная),
подзаголовок «По чеку №ABC от 14.05.2026», `Chek turi: Qaytaruv`,
footer без кешбэка («Tovar qaytarildi. Pul mijozga to'liq qaytarildi.»).

### UI

- Чеки (`/history`) — колонка «Возврат»: кнопка `/refund/:id` или бейдж
  «Возвращён» (если уже был, см. `getRefundedFiscalIds` bulk-проверка).
- `/refund/:id` показывает **3 секции**: оригинальные позиции МС
  (что покупатель купил, до подмены ИКПУ — через `extractPositions`
  из `ms_receipts.raw_json`), фискальные позиции (что ушло в ОФД),
  поля возврата денег (cash/card pre-fill = как было оплачено).
- Тестовый режим: refund НЕ уходит в ОФД, печатается «ТЕСТ — ВОЗВРАТ».

### Файлы

- `src-tauri/migrations/008_refunds.sql` — `fiscal_refunds` + колонка
  `op_type` в `inv_pending_confirms` (`confirm`/`unconsume`).
- `src/lib/db/fiscal-refunds.ts` — DAO (`insertFiscalRefund`,
  `getRefundByOriginalFiscalId`, `getRefundedFiscalIds`).
- `src/lib/epos/refund.ts` — `processRefund()`, `toRefundDateTime()`,
  `getDefaultRefundAmounts()`, `RefundAlreadyExistsError`.
- `src/lib/epos/jsonrpc-client.ts` — `JsonRpcRefundInfo` + `RefundInfo` в
  `JsonRpcReceipt` (плюс camelCase alias в payload).
- `src/lib/inventory/{server-client,types}.ts` — `unconsume()` + типы.
- `src/lib/inventory/retry.ts` — `retryUnconsumePending()`.
- `src/routes/Refund.tsx` — UI.
- Backend `mytoolbox`:
  - `backend/src/services/inventory/reservations.js::unconsume()` —
    атомарная функция (`BEGIN→FOR UPDATE→qty_consumed-=qty→inv_events→COMMIT`),
    идемпотентность по `refund_fiscal_sign` через `inv_events`.
  - `backend/src/routes/inventory.js::shopRouter.post('/unconsume')`.

## Sync продаж — зеркало чеков на mytoolbox

С 0.11.16 фискальные чеки уезжают на сервер, чтобы админ видел продажи всех
магазинов централизованно. До этого сервер знал только «магазин списал N шт
по чеку с признаком Z» (`inv_reservations`) — ни цены продажи, ни состава
чека; ответить «за сколько продали товар X» без похода к кассе было нельзя.

### Как устроено

```
fiscalize() → INSERT fiscal_receipts (synced_to_server = 0)
                       │
                       ▼  раз в 60 сек
              src/lib/sales-sync.ts::flushSalesToServer
                       │
                       ├─ выбирает ≤20 чеков: не отправленные
                       │    ИЛИ отправленные, но с новым возвратом  ← важно
                       ├─ собирает payload: позиции ОФД (request_json) +
                       │    inv_item_id/себестоимость (match_items→esf_items,
                       │    сопоставление ПО ПОРЯДКУ) + состав чека МС
                       │    (ms_receipts.raw_json) + вложенные возвраты
                       ├─ POST /api/v1/inventory/sales  Bearer <InventoryShopApiKey>
                       ├─ 2xx → synced_to_server = 1 (чеку и его возвратам)
                       ├─ 404 → тоже помечаем (эндпоинт не задеплоен, не циклимся)
                       └─ 5xx/сеть → exp backoff
                       ▼
              mytoolbox: inv_sales + inv_sale_items + inv_sale_refunds
                       ▼
              админка → вкладка «Продажи» (что купили ↔ что ушло в ОФД, маржа)
```

**Почему выборка включает уже отправленные чеки с новым возвратом:** покупатель
приходит через день-два, когда чек давно на сервере. Если брать только
`synced_to_server = 0`, возвраты не доедут никогда. Сервер обрабатывает блок
`refunds` даже когда шапка чека приходит дублем.

**Сопоставление позиций.** Привязки «строка плана ↔ позиция чека» в БД нет,
поэтому `match_items` сопоставляются с позициями ОФД **по порядку**. При
несовпадении количества строк обогащение (`inv_item_id`, себестоимость)
обнуляется целиком — съехавшая на соседнюю позицию себестоимость дала бы
молча неверную маржу в отчётах.

**Себестоимость — снимок.** На сервере в `inv_sale_items.unit_cost_tiyin`
хранится цена прихода на момент продажи, а не ссылка на `inv_items`. Бухгалтер
правит цены задним числом (ошибки импорта ЭСФ), и отчёты по марже за прошлые
периоды от этого не должны ехать.

**Инвариант:** синхронизация строго best-effort — никогда не блокирует и не
ломает фискализацию. Нет сервера — чеки копятся локально и уедут позже.

### Файлы

- `src-tauri/migrations/015_sales_sync.sql` — `synced_to_server` в
  `fiscal_receipts` и `fiscal_refunds` + частичные индексы
- `src/lib/sales-sync.ts` — флашер и сборка payload
- `src/App.tsx` — `ensureSalesSyncStarted()` на старте
- Backend `mytoolbox`: `backend/src/services/inventory/sales.js`,
  `POST /api/v1/inventory/sales`, админ-эндпоинты `/admin/inventory/sales*`
  и `/admin/inventory/logs`, схема в `backend/src/db.js`
- План: `mytoolbox/SALES_HISTORY_PLAN.md`

## Sync приходов: сервер = источник правды

`esf_items` — **зеркало** серверного `inv_items` (mytoolbox Postgres).
Локально только read-cache, реальные reserve/confirm/release/unconsume
идут на сервер атомарно с FOR UPDATE.

### `syncFromServer({ forceFull?: true })`

При `forceFull` тянем ПОЛНЫЙ снимок сервера и **reconcile**:
- Собираем все увиденные `server_item_id` в Set.
- `reconcileDeletedItems()`: локальные строки `source='remote'` которых
  нет в Set — кандидаты на удаление.
- **С историей фискализаций** (FK `match_items`): не удаляем физически
  (PG/SQLite кинул бы FK violation, sync упал бы). Soft-void:
  `qty_received := qty_consumed` (available=0) + пометка в notes.
  Matcher фильтрует `available ≥ 1000` → товар-призрак не попадает в
  подбор, аудит цел.
- **Без истории**: физический `DELETE` чанками по 500.
- Reconcile **только при forceFull** (полный снимок). Delta-sync с
  `updated_since` не знает про удаления — для него reconcile отключён.
- Safety: если pull оборвался → `throw` ДО reconcile (incomplete set
  не двинет удаления).

### Когда вызывается forceFull

- `runInventoryHousekeeping()` на **старте app** — кэш самозалечивается
  даже если sync вообще не было между запусками.
- **Periodic timer** (раз в N мин) — тоже forceFull (бандвидс не критичен
  для ≤5000 строк раз в N мин, корректность важнее).
- **Открытие Catalog** (`/catalog`) — Справочник всегда показывает
  актуальный серверный пул, не застрявший кэш.
- Кнопка «🔄 Обновить с сервера» в Справочнике (manual trigger).

### SSE (real-time updates)

`subscribeToInventoryEvents` подписывается на `/api/v1/inventory/events`,
получает `inv.items.updated` с массивом `{id, available}` → `applyItemsUpdate`
делает UPDATE qty_received локально. SSE НЕ удаляет — для удалений нужен
forceFull reconcile (см. выше).

## Атомарность/идемпотентность склада

### Server-side (mytoolbox Postgres) — крепкая

| Операция | Атомарность | Идемпотентность |
|---|---|---|
| `reserve` | BEGIN→`SELECT FOR UPDATE` (ORDER BY id — анти-deadlock)→COMMIT | по `(shop_id, ms_receipt_id)` → `idempotent_replay: true` |
| `confirm` | BEGIN+FOR UPDATE | по статусу резервации: `confirmed`→replay, `released`/`expired`→коды |
| `release / extend / expireStale` | BEGIN+FOR UPDATE | ✓ |
| `unconsume` | BEGIN→FOR UPDATE→`qty_consumed -= qty`→inv_events→COMMIT | по `refund_fiscal_sign` через `inv_events.meta` |
| `bulkImport` | SAVEPOINT per-row | dedup 6-key (org+class+name+date+source_doc+price) |
| `createItem` (ручной ввод) | BEGIN/COMMIT | dedup 6-key |

**DB-инварианты `inv_items`** (физически нельзя нарушить):
```sql
CHECK (qty_consumed + qty_reserved <= qty_received)
CHECK (qty_received/consumed/reserved >= 0)
```

### Local-side (epos_fiscal SQLite) — best-effort

- `tauri-plugin-sql` имеет известный pitfall: `BEGIN/COMMIT` через
  `db.execute` ненадёжен (разные коннекшены). Поэтому локальные
  операции не транзакционные, но **идемпотентные**: повторный прогон
  сходится к тому же состоянию.
- `reconcileDeletedItems` — не транзакционный (несколько `db.execute`),
  но запускается только на полном снимке → consistency over time.

### Граница Communicator — не ACID (by design)

`Communicator OK → INSERT fiscal_receipts/refunds`. Если INSERT упал
после успеха Communicator → чек в ОФД, локально нет. Защита:
`fiscal_refunds.original_fiscal_id UNIQUE` + `fiscal_receipts.fiscal_sign
UNIQUE`. Стандартная distributed-проблема, та же что у sale, митигируется
UNIQUE + ручная сверка.

## Защиты фискализации (error classes)

Все экспортятся из `@/lib/epos`. UI ловит и показывает понятные баннеры
вместо сырых ошибок.

| Класс | Когда | Что UI делает |
|---|---|---|
| `AlreadyFiscalizedError(fiscalSign, receiptSeq)` | `getFiscalReceiptByMsId()` нашёл существующий → защита от двойной фискализации. Бросается в Receipt.tsx UI dispatch + defense-in-depth в `fiscalize()` | Кнопка «Уже фискализирован» (disabled) + красный баннер с FiscalSign и ссылками «В Историю» / «Оформить возврат» |
| `ShiftNotOpenError()` | Communicator вернул `ERROR_ZREPORT_IS_NOT_OPEN` (code 36909) или текст содержит ZREPORT_IS_NOT_OPEN — detect в catch `fiscalizeJsonRpc` | Жёлтый баннер «Смена ККМ не открыта» + кнопка «Перейти в Смену» |
| `RefundAlreadyExistsError(existing)` | На `original_fiscal_id` уже есть `fiscal_refunds` | Баннер «Этот чек уже возвращён DD.MM, FiscalSign…» + поля disabled |
| `InventoryConflictError(failed)` | Server `/reserve` вернул 409 INSUFFICIENT_STOCK | Toast «товар закончился» + auto-rematch с excluded server_ids |
| `InventoryNotConfiguredError` | Нет `serverUrl`/`apiKey` в Settings | Сообщение «Откройте Настройки и подключитесь» |
| `ManualPickOutcome.reason='below_cost'` (не Error, дискриминированный return) | `replacePositionManual` — `costWithVat > pos.totalTiyin` | Toast «себестоимость X выше суммы Y, нельзя в убыток» + в модалке строка серая с бейджем «убыток» |

## Релизы и Auto-update

```
git push origin main
git tag v0.X.Y
git push origin v0.X.Y
   │
   ▼ ~7–10 мин
GitHub Actions (Win + Mac параллельно; Linux отключён ради скорости)
   │
   ▼
Подписанный релиз в Releases (releaseDraft: false)
   │
   ▼
latest.json с подписями
   │
   ▼
При следующем запуске на Win: silent download + install + relaunch
```

### Ключи подписи
- `~/.tauri/epos-fiscal.key` — приватный (НЕ КОММИТИТЬ).
- Public key вшит в `tauri.conf.json`.
- Содержимое приватного — в GitHub Secret `TAURI_SIGNING_PRIVATE_KEY`.

### Авто-публикация
В `release.yml`: `releaseDraft: false`. Каждый push тега = публичный
релиз без ручного клика «Publish».

### Авто-применение на клиенте
В `App.tsx` → `autoApplyOnStartup()`. Без диалогов, тихо. Окно дёргается
один раз — версия другая.

## Capabilities Tauri

`src-tauri/capabilities/default.json` — принцип: **localhost broad, HTTPS точечно**.

Сейчас разрешено:
- `http://localhost:*` (любой порт — Communicator может быть на 8347/3448)
- `http://127.0.0.1:*`
- `http://192.168.*:*` / `http://10.*:*` (LAN, если Communicator на другом ПК)
- `https://api.moysklad.ru/*` (МойСклад API)
- `https://backend-production-c3d4.up.railway.app/*` (mytoolbox inventory API)

**Почему так:**
- Localhost+LAN broad **по портам** (не по конкретным `:8347`/`:3448`) — потому что
  раньше был баг: жёсткий whitelist портов **молча блочил** запросы к новым портам
  Communicator без понятных ошибок. Любой порт на localhost безопасен (доступ к
  localhost требует уже быть на машине).
- HTTPS — **точечно по доменам**, НЕ `https://*`. Иначе при XSS из ms-данных или
  supply-chain атаке на пакет атакующий сможет сливать ИКПУ/фискальные данные на
  свой домен. Точечный whitelist — defense-in-depth.

**При добавлении нового внешнего HTTPS-сервиса** — добавляй конкретный домен,
не `*`. Если для Communicator появится новый порт — он автоматически разрешён.

## Команды разработки

```bash
# Локальный запуск (Mac/Win с установленным Rust+Node):
npm run dev

# Только typecheck:
npx tsc -b --noEmit

# Только cargo check:
cd src-tauri && cargo check

# Production-сборка локально:
npm run build

# Поднять Win-окружение из чистой Win-машины:
# В PowerShell:
irm https://raw.githubusercontent.com/toolboxbuxoro-web/epos_fiscal/main/scripts/setup-windows.ps1 | iex
```

## Структура файлов (важные)

```
src-tauri/
  Cargo.toml              ← features: tauri-plugin-http["gzip"], printers
  tauri.conf.json         ← bundle.createUpdaterArtifacts: true (для подписи)
  capabilities/default.json ← localhost broad, HTTPS точечно
  src/
    printer.rs            ← raw ESC/POS + CP866 + native QR (GS ( k)
                            + build_receipt + build_z_report (X/Z layout)
    lib.rs                ← Tauri handlers: print_test_qr / print_fiscal_receipt
                            / print_z_report / list_printers + migrations
  migrations/
    001_initial.sql       ← 7 таблиц (settings, esf_items, ms_receipts, ...)
    002_logs.sql          ← логи диагностики
    003_inventory_sync.sql ← inventory remote-конфиг (mytoolbox) + inv_pending_confirms
    004_drop_legacy_items.sql ← очистка legacy excel_items таблицы
    005_drop_legacy_epos_url.sql ← сброс старого uzpos URL
    006_revert_legacy_url.sql ← (откат после прерывания 0.10.8)
    007_force_jsonrpc_url.sql ← форсим http://localhost:3448/rpc/api
    008_refunds.sql       ← fiscal_refunds (UNIQUE original_fiscal_id) +
                            колонка op_type в inv_pending_confirms (confirm/unconsume)
    009_fiscal_receipts_card_kind.sql ← + card_kind ('fiz'|'corp'|NULL) для
                                          печати «Karta turi» на refund/reprint
    010_fiscal_receipts_excluded_payment.sql ← + excluded_payment_tiyin
                            (тийины Click/Payme, не пошедшие в ОФД, для аудита)
    011_logs_telemetry.sql   ← + sent_to_server в logs
    012_zero_sum_not_required.sql ← чеки на 0 сум → status='not_required'
    013_partial_refunds.sql  ← частичный возврат: снят UNIQUE на
                            original_fiscal_id, + is_partial, + snapshot
    014_history_search.sql   ← поиск в Истории: + search_text (нижний
                            регистр!) + индекс fiscalized_at + частичный
                            индекс для backfill
    015_sales_sync.sql       ← + synced_to_server в fiscal_receipts и
                            fiscal_refunds (зеркало продаж на mytoolbox)
    ⚠️ Файл применённой миграции править НЕЛЬЗЯ: sqlx сверяет контрольные
       суммы, и у обновившегося магазина приложение не стартует. Только
       новая миграция следующим номером.
src/
  lib/
    db/                   ← SQLite, типы и DAO (SettingKey enum)
      fiscal-refunds.ts   ← DAO refund-чеков (insert/getByOriginal/listRefunded)
    moysklad/
      variants-cache.ts   ← LRU+TTL5min для МС-модификаций (linked-ms enrichment)
    esf/                  ← Excel импорт с автомаппингом колонок
    matcher/
      extract.ts          ← service-фильтр + нормализация + readLinkedBuhName
                            из characteristics И attributes (для linked-ms)
      strategies.ts       ← 4 стратегии (linked-ms first!) + pricing +
                            cost-with-VAT + НДС override в loadMatcherPool +
                            reconcile-фильтры (ИКПУ обязателен, package_code НЕТ)
      index.ts            ← buildMatch + distributeDiscount + distributeBump
                            (separate maxBumpPerItemTiyin cap) +
                            replacePositionManual (ManualPickOutcome) +
                            recalculateAfterSwap + rebuildPositionWithSplit
      search.ts           ← in-memory search для manual picker (substring +
                            AND-токены + score, ИКПУ exact 14-17 digits)
      types.ts            ← MatchCandidate + MatcherOptions +
                            ManualPickOutcome (discriminated) + maxBumpPerItemTiyin
    epos/
      jsonrpc-client.ts   ← /rpc/api + formatGoTime + JsonRpcZReportInfo +
                            JsonRpcRefundInfo (camelCase в payload!)
                            методы: SendSaleReceipt, SendRefundReceipt,
                            OpenZReport, CloseZReport, GetZReportInfo, ...
      fiscalize.ts        ← главный flow + payment split + spic поле +
                            AlreadyFiscalizedError + ShiftNotOpenError +
                            InventoryConflictError + InventoryNotConfiguredError
      refund.ts           ← processRefund + toRefundDateTime + queueUnconsumePending +
                            RefundAlreadyExistsError + печать «ВОЗВРАТ»
    inventory/
      server-client.ts    ← reserve/confirm/release/extend/unconsume/listItems
      sync.ts             ← syncFromServer(forceFull) + reconcileDeletedItems
      retry.ts            ← retryFiscalOkPending + retryUnconsumePending +
                            runInventoryHousekeeping
      pending-confirms.ts ← DAO (op_type='confirm'|'unconsume', listFiscalOk
                            фильтрует op_type='confirm')
      sse.ts              ← live updates (только qty, удаления через reconcile)
    printer/              ← JS-обёртка: printFiscalReceipt + printZReport
                            (ReceiptData теперь имеет is_refund + original_receipt_ref)
    log.ts                ← запись в logs таблицу (LogSource: + 'refund')
    updater.ts            ← autoApplyOnStartup
  routes/                 ← 8 экранов:
                            Dashboard / Receipt / Refund (NEW) / Zreport /
                            History / Catalog / Logs / Settings
    Receipt/
      ManualPickerModal.tsx ← модалка manual picker (поиск, фильтр цены,
                              блок строк с убытком)
  components/
    Layout.tsx            ← sidebar: 6 пунктов (Касса/Смена/Чеки/Справочник/
                            Настройки/Логи) — пункт «Смена» с ClipboardList
                            (Refund доступен через Чеки → клик «Возврат»)
docs/
  external-apis/
    universal-communicator.md  ← Communicator API (JSON-RPC + legacy историч.)
    epos-mobile-api.md         ← E-POS Mobile API snapshot (источник `spic`)
    fiscal-drive-service.md    ← FiscalDriveService (alt путь на :3449/rpc)
.github/workflows/release.yml  ← CI: Win+Mac (без Linux), releaseDraft:false
```

**Примечание про legacy:** `src/lib/epos/client.ts` (legacy /uzpos клиент)
был удалён в 0.10.13 после подтверждения что `spic` работает через JSON-RPC.
В коде остался только `jsonrpc-client.ts`.

## Чек-лист первого запуска у магазина

1. На Win-машине запустить: `irm https://raw.githubusercontent.com/toolboxbuxoro-web/epos_fiscal/main/scripts/setup-windows.ps1 | iex` (если разработка) или скачать `.exe` из GitHub Releases.
2. Установить EPOS Cashdesk + USB-фискальный модуль (если ещё нет — это E-POS делает).
3. Открыть Toolbox Fiscal → Настройки:
   - Логин/пароль МойСклад → Войти
   - Точка продаж: выбрать конкретный магазин
   - Кассир: выбрать ФИО (для печати)
   - EPOS URL: `http://localhost:3448/rpc/api`
   - Реквизиты компании
   - Принтер чеков (опционально, default — системный)
   - Markup % / округление (default 10% / 1000 сум)
   - Скидка для точной суммы (default ВКЛ, max 2000 сум)
   - **Тестовый режим: ВКЛ** на первое время — чтобы проверить подбор без отправки в ОФД
4. Справочник → Импорт Excel с приходами от бухгалтерии.
5. **Смена** → «Открыть смену» (запускает X-отчёт в Communicator). Без открытой смены фискализация не работает.
6. Касса — приходят чеки из МС. Открыть чек → проверить подбор → Фискализировать.
7. В конце рабочего дня: **Смена** → «Закрыть смену». Z-отчёт автоматически уходит в ОФД и печатается на термопринтере.
8. Когда тест прошёл успешно (печать корректна, суммы совпадают) — выключить тестовый режим в Настройках. Дальше всё уходит в ОФД реально.

## Известные подводные камни

| Симптом | Причина | Решение |
|---|---|---|
| HTTP 415 на `/security/token` | Нет `Accept-Encoding: gzip` | Включена feature `gzip` в reqwest, не трогать |
| HTTP 400 на `/security/token` | Tauri http странно шлёт POST body | Используем Basic Auth напрямую на каждый запрос |
| `Body is disturbed or locked` | Двойной `res.json()` после fail `res.text()` | Читаем `text()` один раз, потом `JSON.parse` |
| `NO_SUCH_METHOD_AVAILABLE` на `/uzpos` | На Communicator 3.20+ legacy урезан | Использовать только JSON-RPC `http://localhost:3448/rpc/api` (legacy удалён в 0.10.13) |
| MXIK = "0" в чеке ОФД, «MXIK kodi xato» | Поле в payload называется неправильно (`classCode`, `Mxik` etc) | Шлём `spic` (camelCase). Подтверждено на TerminalID VG343420011189 |
| Communicator не отвечает в Tauri, но curl работает | Capability blocking порта | Не сужать `http:default` allow |
| Receipt позиции пустые | МС в list-запросе не возвращает inline rows | Lazy-load в Receipt.tsx через GET одиночный |
| Auto-update «Could not fetch latest.json» | Репо приватный или нет `latest.json` | Сделать репо public + `bundle.createUpdaterArtifacts: true` |
| `StartDocPrinterW failed` на Win | Передавали `vnd.cups-raw` mime в winspool | `raw_properties = {}` через `cfg(windows)` |
| Кириллица иероглифами на Xprinter | Кодировка WCP1251 (код 46) → греческий/мат | CP866 (код 17) + `encoding_rs::IBM866` |
| Communicator-сервер на Go отвергает `T` в дате | Парсит `time.Parse("2006-01-02 15:04:05", ...)` | `formatGoTime(d)` — пробел вместо T |
| `BEGIN`/`COMMIT` через `db.execute` не работает | tauri-plugin-sql использует разные коннекшены | Manual cleanup в catch-блоке |
| matched < target = -1000 на чеке | price-bucket писал `best.sellingPrice` вместо `pos.totalTiyin` | Фикс в strategies.ts + `distributeBump` для остатка |
| Тестовый режим выключал печать | Возврат до `maybePrintReceipt` | Печатать с `is_test=true`, шапка «ТЕСТ — НЕ ФИСКАЛЬНЫЙ ЧЕК» |
| `discountForExactSum` дефолт не применялся | `null === 'true'` = false для never-saved setting | `discRaw == null ? true : discRaw === 'true'` |
| matched=789, rd.sum=790, услуги=0 | МС-позиция «service» (имя кассира) ломала подбор | Фильтр `assortment.meta.type === 'service'` в `extractPositions` |
| `Api.PrintXReport` / `PrintZReport` / `PrintCurrentZReport` / `PrintZReportInfo` = NO_SUCH_METHOD | Communicator JSON-RPC API не умеет печатать X/Z | Печатаем сами через `print_z_report` (ESC/POS) — Rust+printer.rs |
| «Не удалось открыть смену» с пустым сообщением | Communicator вернул JSON-RPC error без `message`, только `code/data`; смена уже была открыта | В `openShift()` сначала `getZReportInfo()` — если `CloseTime===''`, просто обновляем UI. `formatEposError()` показывает `code+data` если `message` пуст |
| `getZReportInfo` рандомные timeout-ы | Communicator занят отправкой чека в ОФД | Retry до 3 раз с exp backoff (300→900ms) в `refresh()` Zreport.tsx |
| «Не настроен принтер чеков» при печати Z | `SettingKey.PrinterName` пустой | Настройки → Печать чека → выбрать принтер |
| Refund в soliq.uz попадает в «Бириктирилмаган» (не привязан к оригиналу) | (а) поле было `RefundInfo` PascalCase — Communicator игнорил; (б) `dateTime` не нормализован к 14 цифрам | Шлём ОБА варианта (`refundInfo` + `RefundInfo`); `toRefundDateTime()` нормализует к 14 цифрам YYYYMMDDHHMMSS |
| Товары без ИКПУ блокировали фискализацию даже когда не были выбраны | Pool возвращал «призраков» без ИКПУ → multi-item их подбирал → guard в fiscalize блокировал чек | `loadMatcherPool` фильтрует `!class_code`; package_code НЕ фильтруем (опционален по mobile-api) |
| После TRUNCATE/удаления приходов на сервере локальный кэш показывал призраков навсегда | Delta-sync только upsert'ил, никогда не удалял | `syncFromServer({forceFull:true})` теперь reconcile: удаляет orphans, soft-void для строк с FK-историей. Bootstrap + periodic + открытие Catalog — все forceFull |
| Существующий `retryFiscalOkPending` хватал unconsume-строки и слал как confirm | `listFiscalOk` не фильтровал по op_type | `listFiscalOk` теперь `WHERE op_type='confirm' OR op_type IS NULL`; `retryUnconsumePending` отдельно обрабатывает unconsume-очередь |
| Manual picker позволял выбрать товар приходом 1М на позицию 500к | Не было cost-floor для ручного выбора | `replacePositionManual` возвращает `ManualPickOutcome` с `reason='below_cost'`; в модалке строки-убытки серые + бейдж «убыток» + клик заблокирован |
| Двойная фискализация из «Чеки → внутрь чека → Фискализировать» | UI не проверял существующий fiscal_receipt по ms_receipt_id | Receipt.tsx грузит `getFiscalReceiptByMsId` → дизейбл + баннер; `fiscalize()` defense-in-depth → `AlreadyFiscalizedError` |
| `ERROR_ZREPORT_IS_NOT_OPEN` сырой код в UI | Нет detection в catch | Code 36909 / текст `/ZREPORT_IS_NOT_OPEN/i` → `ShiftNotOpenError` → жёлтый баннер «Откройте смену» + кнопка в /zreport |
| matcher не подбирал — minus тыс. сум | Дырявый склад + жёсткий tolerance 1000 сум + общий bump cap 2000 не закрывал разрывы 20-54к | tolerance дефолт 500_000 тийинов (5000 сум); maxMultiItem 5→10; отдельный `maxBumpPerItemTiyin` 1_000_000 (10000 сум). Что не добралось — manual picker. UX-баннер «подобрано N/M, не хватает X» |
| Неподобранные позиции жили только в `warnings` (текст), manual picker недостижим | `match.positions` содержал только matched | Теперь buildMatch добавляет позицию с пустым `candidates[]` → UI рисует строку «не подобрано» + кнопку manual; фискализация блокирована пока `hasUnmatched` |
| Бухгалтер-упрощенец шлёт vat=0 в ЭСФ, но магазин на общем режиме продаёт с 12% | inv_item.vat_percent — это ставка ПОСТАВЩИКА, не магазина | `SettingKey.DefaultVatPercent` (default 12) → override всех vat в `loadMatcherPool` |
| Holistic не сошёлся на нестандартном шаге округления (`roundUpToSum != 1000`) | DP_BUCKET_TIYIN зашит как 100_000 (=1000 сум). При шаге 250 selling-цены не кратны bucket → `dpExactSum` возвращает null | Фаза 3 (closest-below + bump) закрывает delta до `maxBumpPerItemTiyin`. Если магазин использует step≠1000 — поднять `maxBumpPerItemTiyin` в Настройках |
| Мелочь до 10 000 сум кончалась за ~2 дня, в чеках пачки по 10–20 кругов/винтов | Holistic оставлял под мелочь резерв 30 000 сум и добирал остаток первой найденной комбинацией | С 0.12.2 резерва нет, остаток — наименьшим числом штук (`dpFewestPieces`, шаг сумм = НОД цен мелочи — заодно чинит шаг округления ≠ 1000). Проверено прогоном истории |
| Сумма МС-чека и фискального чека различаются (Click/Payme exclude) | Магазин принимает электронные платежи отдельно от ОФД; кассир вручную исключает в Receipt.tsx | Поле «Сумма через Click/Payme» → `targetSumOverrideTiyin` в matcher; `excludePaymentTiyin` в fiscalize → корректирует payment split (вычитает из noCashSum/qrSum, cash не трогает) + сохраняет в `fiscal_receipts.excluded_payment_tiyin` |
| Refund / reprint копии должны показывать тот же тип карты что и оригинал | Без сохранения тип терялся при печати refund/копии | Migration 009 → колонка `fiscal_receipts.card_kind`. fiscalize.ts сохраняет `opts.cardKind`. refund.ts + History.tsx читают из БД и кладут в `karta_turi` ReceiptData |
| Магазин молча перестал синхронизировать продажи (0 чеков на сервере при исправной фискализации) | Ни на одном исходящем `fetch` не было таймаута. `fetch` не сдаётся никогда, а у флашера продаж guard `inFlight`: зависший POST не завершал промис, guard не снимался, каждый следующий тик возвращал ту же зависшую промису | `fetchWithTimeout` (`src/lib/http.ts`) на все фоновые вызовы + сторож на `inFlight` (10 мин). Плагин `@tauri-apps/plugin-http` поддерживает `AbortSignal` — по abort зовёт `fetch_cancel`, запрос реально обрывается |
| Поломка фоновой синхронизации не видна снаружи неделями | Ошибки отправки писались через `log.warn`, а warn остаётся ЛОКАЛЬНО — в телеметрию уходит только `level='error'`. Отказ выглядел как исправная работа | Проверка здоровья очереди раз в 30 мин (старейший неотправленный чек > суток → `log.error`); затяжной сбой (5 попыток) эскалируется warn → error; ненастроенный сервер больше не немой `return` |
| Один плохой чек навсегда блокировал очередь продаж магазина | `ingestSales` на сервере обрабатывал всю пачку из 20 чеков ОДНОЙ транзакцией: любая ошибка → ROLLBACK всей пачки → 500 → клиент повторяет ТУ ЖЕ пачку вечно | SAVEPOINT на каждый чек (как в `bulkImport`): плохой откатывается один, причина возвращается в `failed[]`, клиент помечает такой чек synced и пишет `log.error` |
| Касса на FiscalDriveService встала: «9031 - SEND_ALL_RECEIPTS_FIRST» (Хазрати Имом, 15.10.2026) | FiscalDriveService отправляет чеки в ОФД только по команде кассы. Наша касса её не давала, чеки копились в ФМ, и когда самый старый неотправленный стал старше 2 суток, ФМ перестал регистрировать новые | `epos/fds-sync.ts`: отправка (`/DataBase/Files/Sync/FullReceipts` + `ZReports`) после каждого чека и раз в 10 мин; тревога `log.error` 🚨, если неотправленному > 24 ч; при 9031 касса сама отправляет и повторяет тот же TXID (`registerWithRecovery`). Сбой карты FDS (`SCARD_W_UNRESPONSIVE_CARD`, «no card found») распознаётся как у Communicator — понятный текст и один повтор |
| Общий таймаут сломал бы полную выгрузку приходов | 20 сек ставились на все вызовы склада, но `listItems` тянет страницы по 1000 позиций (сотни КБ) — оборванная выгрузка возвращает stale-кэш и биение подбора об остатки | Таймаут задаётся на запрос: короткие вызовы 20 сек, `listItems` — 60 (`BULK_TIMEOUT_MS`) |
| Pospoint выключен, а чек попал в «исход неизвестен» и заблокирован «до сверки» (Хазрати, 17.11.2026) | reqwest на отказ в соединении пишет только `error sending request for url (…)` — без причины. `isNotSent` по тексту его не узнавал, выключенная программа выглядела как «ответ потерялся» | `PospointClient.send` перед каждым запросом спрашивает `/health`: не ответил → `PospointUnavailableError`, запрос не уходит, чек точно не пробит. В `switch-readiness` «выключена» = любой сбой связи, кроме нашего таймаута. **Причину сетевой ошибки по тексту не определять** |
| В Pospoint включён «Режим интеграции», а порт 6461 никто не слушает | Сервер интеграции Pospoint не поднялся после запуска программы | Выключить и включить «Режим интеграции» (проверка: `netstat -ano \| findstr 6461`). Подсказка есть в панели состояния и в ошибке чека |
| Первый чек дня «мог быть подписан ФМ без записи в Pospoint» — документ заблокирован до сверки (Хонабод 20.11, Донбозор 21.11) | (а) Pospoint при закрытой смене открывает её сам и шлёт чек в ту же секунду — ФМ отвечает 36888 «время чека в прошлом»; (б) мы сверяли X-отчёт и принимали `lastReceiptSeq: 0` пустой смены за подписанный чек (`!== null`) | `prepareShift`: смена закрыта → `openZReport`, пауза 1,5 сек, потом чек (продажа и возврат). `xMoved` при закрытой смене смотрит только счётчики, номер сводится к 0. На 36888/36916, когда чек точно не пробит, — один повтор через 2 сек |

## Открытые вопросы

- **VAT-формула**: по умолчанию `vat = total * percent / (100 + percent)` (НДС включён в цену). Если у магазина НДС начисляется сверху — нужно поменять `vatIncluded` → `vatAddedOn` в `matcher/strategies.ts`.
- **Ключи подписи**: `~/.tauri/epos-fiscal.key` живёт только на одной машине разработчика. Если потеряем — нужно перевыпустить и заново публиковать клиентам (auto-update сломается). Бэкап ключа — обязательно.

## Текущее состояние (на 2026-08-25)

### Версии

- **Последний released tag:** `v0.11.25` (25.08.2026) — GitHub Actions строит Win+Mac, авто-апдейт идёт на все магазины
- **Текущая версия:** `0.11.25` (в package.json + tauri.conf.json + `src/lib/app-version.ts::APP_VERSION` — все 3 синхронны)
- **Тесты:** vitest, `npm test`. 426 кейсов (holistic, partial-refund, preflight, stale-handler, price-floor, rounding на реальных данных БД, fiscal-drive-client, **http-таймауты**). Бэкенд mytoolbox: `npm test` в `backend/`, 352 кейса (node --test), включая изоляцию плохого чека при приёме продаж

### ⚠️ Таймауты: где есть, где нет

`fetchWithTimeout` (`src/lib/http.ts`) стоит на ФОНОВЫХ путях — продажи (60 сек),
телеметрия (20), клиент склада (20, а `listItems` 60). Именно они могут отказать
молча, и один такой отказ стоил магазину Хонабод трёх месяцев истории продаж.

**Таймаутов пока НЕТ** у опроса МойСклад (`moysklad/client.ts`), вызовов
Communicator (`epos/jsonrpc-client.ts`, `epos/fiscal-drive-client.ts`) и входа
(`inventory/login.ts`). Это осознанно отложено, а не забыто: там зависание
видно сразу — кассир смотрит на висящий спиннер и сообщает. Проставить лимиты
там всё равно стоит (понятная ошибка вместо вечного ожидания), но подбирать
значения нужно аккуратно: фискализация законно занимает 30–60 сек, пока
Communicator общается с ОФД.

**`sse.ts` таймаутить НЕЛЬЗЯ** — это долгоживущее соединение по замыслу.

### ✅ Что готово и в коде (0.11.0)

**Добавлено в 0.11.0 (поверх 0.10.30):**

| Фича | Что |
|---|---|
| **FiscalDriveService REST :3449** | `FiscalDriveClient` — второй бэкенд фискализации для ФМ версии 0400. Двухшаговый GetTXID→RegisterTXID (retry-safe). `SettingKey.FiscalBackend` ('epos'\|'fiscaldrive'), `FiscalDriveFactoryId`, `FiscalDriveBaseUrl`. UI в Настройках: выбор бэкенда + кнопка «Авто» для определения FactoryID из /FiscalDrive/List. Маппинги `mapFdsZReportToJsonRpc` + `mapFdsFiscalAnswer`. 37 тестов. Файлы: `src/lib/epos/fiscal-drive-client.ts`, `src/lib/epos/__tests__/fiscal-drive-client.test.ts`. ⚠️ Фазы 5+6 (смена/возврат через FDS) — не реализованы: смену открывать через E-POS Cashdesk, возврат — тоже |
| **Частичный refund** | Migration 013: снят UNIQUE на `original_fiscal_id`, колонки `is_partial` + `refunded_items_snapshot`. Возврат конкретных товаров с qty (не весь чек). Pro-rata Price/VAT, cumulative qty check (не больше original), пропорциональный unconsume. UI toggle «Полный/Частичный» + qty-инпуты, badge «Частично»/«Возвращён» в Истории. Защита: full+partial микс запрещён. См. `refund.ts::buildPartialRefundItems` |
| **Минимальная наценка 5%** | `MIN_MARKUP_PERCENT=5` (хардкод), `priceFloorTiyin = ceilToSum(cost×1.05)`. Floor в distributeDiscount/holistic phase-3/greedy. Post-match warning если цена < floor (linked-ms/price-bucket где клиент заплатил мало). Не блокирует — цену МС менять нельзя |
| **Округление без тийинов** | `ceilToSum`/`floorToSum`, цены на ленте всегда целые сумы. floor округлён вверх, distributeDiscount/Bump в целых сумах. Валидировано на 16179 реальных чеках (99.91% целые) |
| **Preflight reserve** | `GET /items` перед `reserve()` — ловит stale-cache ДО ошибки inv_items_check. InventoryConflictError без reserve-запроса |
| **SSE в manual modal** | event-bus.ts: live-обновления остатков в открытой модалке + clamp qty |
| **История: Сумма + Оплата** | Колонки с детализацией mixed (нал X + карта Y), парсинг request_json |
| **Пагинация** | История + Dashboard «Все чеки» (50/стр) |
| **Telemetry** | error-логи на mytoolbox (shop_logs), PII-скрабинг, opt-out |
| **App icon + лого** | Toolbox_Fiscal.png в иконке приложения и сайдбаре |

**Базовое (было в 0.10.18):**
- MVP функционально полный, auto-update Win+Mac
- Multi-shop архитектура, фильтр по точке продаж
- MXIK через `spic` (подтверждено реальной фискализацией, кешбэк ✅)
- JSON-RPC only (legacy /uzpos удалён)
- Z-отчёт ККМ, smart open-shift, retry refresh
- Печать QR на Xprinter (CP866, ESC/POS native QR)
- Pricing markup×VAT с округлением, distributeDiscount/Bump

**Добавлено 0.10.19 → 0.10.29:**

**Базовое (было в 0.10.18):**
- MVP функционально полный, auto-update Win+Mac
- Multi-shop архитектура, фильтр по точке продаж
- MXIK через `spic` (подтверждено реальной фискализацией, кешбэк ✅)
- JSON-RPC only (legacy /uzpos удалён)
- Z-отчёт ККМ, smart open-shift, retry refresh
- Печать QR на Xprinter (CP866, ESC/POS native QR)
- Pricing markup×VAT с округлением, distributeDiscount/Bump

**Добавлено 0.10.19 → 0.10.29:**

| Версия | Что |
|---|---|
| 0.10.20-22 | Linked-ms (связка МС-модификация ↔ inv_item по «Бух. наименованию»), варианты sub-strategy (exact→substring≥15+model→token-fuzzy), enrichWithVariants подтягивает characteristics для product-чеков с TTL-кэшем (variants-cache.ts LRU500/5min) |
| 0.10.23-24 | linked-ms также читает `attributes` product (не только characteristics модификации); clamp limit≤100 в МС /entity/retaildemand?expand= (HTTP 400 fix) |
| 0.10.25 | **Manual picker** (modal с indexed search по пулу + price-filter); **НДС override** (SettingKey.DefaultVatPercent default 12); pool-фильтр по ИКПУ; **package_code сделан опциональным** (E-014 только при неверном); **Возвраты** (refund) — full feature: миграция 008, /refund/:id, processRefund, Api.SendRefundReceipt, печать «ВОЗВРАТ»; Button text-color fix для WKWebView Dark Mode |
| 0.10.26 | **Sync reconcile** — сервер = источник правды: forceFull удаляет orphans + кнопка «Обновить с сервера» в Справочнике; bootstrap+periodic→forceFull (кэш самозалечивается) |
| 0.10.27 | **Unconsume retry** — closes критическую дыру «refund терял остаток»: listFiscalOk фильтрует op_type='confirm', retryUnconsumePending отдельный обработчик. Backend mytoolbox: POST /api/v1/inventory/unconsume атомарный+идемпотентный |
| 0.10.28 | Refund **привязка к оригиналу** (бириктирилган): поле `refundInfo` camelCase (оба варианта), `dateTime` нормализован к 14 цифрам; manual picker для **неподобранных** позиций (раньше только в warnings); карточка «Оригинал из МойСклад» в /refund |
| 0.10.29 | **AlreadyFiscalizedError** (блок повторной фискализации из Чеков, UI + defense-in-depth); **ShiftNotOpenError** (понятный баннер на ZREPORT_IS_NOT_OPEN); manual picker **cost floor** (строки-убытки серые + бейдж); **тюнинг matcher** (maxMultiItem 5→10, tolerance 100k→500k, отдельный maxBumpPerItemTiyin=10000 сум); UX-баннер «подобрано N/M» |
| 0.10.30 *(в работе)* | **Holistic matcher** — целостный подбор на сумму чека (фаза 1 greedy + фаза 2 DP exact-sum + bump delta), fallback при разреженном пуле; `SettingKey.MatcherMode` с дефолтом `'auto'`. **«Karta turi»** — модалка перед фискализацией при оплате картой (Jismoniy shaxs / Korporativ), печать на ленте, сохранение в `fiscal_receipts.card_kind` (migration 009) для refund/reprint. **Click/Payme exclude** — поле в Receipt.tsx позволяет исключить сумму электронной оплаты из ОФД; matcher пересобирает план на остаток через `targetSumOverrideTiyin`; `excluded_payment_tiyin` сохраняется в БД (migration 010) для аудита; при exclude=rd.sum кнопка меняется на «Отметить как не фискальный» (`ms_receipts.status='not_required'`) |

### ⏳ Не сделано (Phase 2 / future)

- **FiscalDriveService фаза 5** — смена (open/close) через наш UI для `fiscaldrive` бэкенда. Пока: открывать смену через E-POS Cashdesk. Файл: `src/routes/Zreport.tsx` (~30 строк).
- **FiscalDriveService фаза 6** — возврат через наш UI для `fiscaldrive` бэкенда (`Operation=1`). Файл: `src/lib/epos/refund.ts` (~30 строк).
- **OKEI Units код** — подтвердить точный код единицы измерения у E-POS. Сейчас `OKEI_PIECE_DEFAULT=796` (стандартный ОКЭИ-код штуки), но FDS может использовать другой формат. Файл: `src/lib/epos/fiscal-drive-client.ts::OKEI_PIECE_DEFAULT`.
- **Авто-создание `retailreturn` в МС** при refund — сейчас МС-сторона не интегрирована (магазины оформляют возвраты в МС руками).
- **Polling `retailreturn` из МС** (вариант «А» — отдельный поллер на refund-сущность МС).
- **Refund EPS** (PAYME/CLICK/UZUM rollback) — refundEPS метод. Сейчас refund только cash/card.
- **Sidebar пункт «Возвраты»** (список всех `fiscal_refunds` глобально для админа).
- **Отчёт «Click/Payme за период»** — суммировать `fiscal_receipts.excluded_payment_tiyin` по датам. Сейчас поле сохраняется, отчёт — Phase 2.
- **Помечать `not_required` чеки в МС** — отдельным статусом или примечанием, чтобы бухгалтер видел что мы сознательно не фискализировали.

### 🔑 Безопасность (TODO)

- Сменить пароль БД mytoolbox Postgres на Railway — он несколько раз светился в диалогах разработки (Postgres → Variables → Reset).
- Бэкап minisign-ключа `~/.tauri/epos-fiscal.key` (живёт только на машине разработчика; если потеряем — auto-update сломается у всех клиентов).
