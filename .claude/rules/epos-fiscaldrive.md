---
paths:
  - "src/lib/epos/jsonrpc-client.ts"
  - "src/lib/epos/fiscal-drive-client.ts"
  - "src/lib/epos/fds-sync.ts"
  - "src/lib/epos/request-json.ts"
  - "src/lib/epos/__tests__/fiscal-drive-client.test.ts"
  - "src/lib/epos/__tests__/fds-sync.test.ts"
  - "src/lib/epos/__tests__/card-retry.test.ts"
---

# E-POS Communicator и FiscalDriveService

Кассы ими не пользуются с 17.11.2026 (все на Pospoint). Код оставлен: по нему читаются
старые чеки, и на него можно вернуться через `switch-readiness.ts`. Удалять — отдельной
задачей по слову владельца.

## E-POS Communicator (`FiscalBackend = 'epos'`)

- JSON-RPC 2.0 на `http://localhost:3448/rpc/api`. Старый `/uzpos` удалён в 0.10.13: на
  Communicator 3.20+ он отвечает `NO_SUCH_METHOD_AVAILABLE`.
- ИКПУ передаётся в поле **`spic`**. Имена `classCode`, `Mxik`, `IKPU` Communicator
  молча игнорирует, и в ОФД уходит «0». Имя подтверждено реальным чеком в 0.10.12.
- `Price` — за всё количество до скидки, в тийинах; `Amount` 1 шт = 1000; дата `Time`
  через пробел (`formatGoTime`), букву `T` сервер не принимает.
- Реквизиты компании не передаём: Communicator берёт их из фискального модуля.
- Методов печати X/Z нет (проверены четыре варианта), отчёты печатаем сами.
- Ошибка бывает без `message`, только `code` и `data` — показывает `formatEposError()`.
- Лишние вызовы, читающие карту, дают «cannot connect card» перед чеком. Поэтому сторожа
  неотправленных чеков для E-POS нет намеренно (см. `getCommunicatorVersionCached`).
- После закрытия смены отдаёт пустую запись Z-отчёта — это закрытая смена, не открытая.

Протокол: `docs/external-apis/universal-communicator.md`, имена полей —
`docs/external-apis/epos-mobile-api.md`.

## FiscalDriveService (`FiscalBackend = 'fiscaldrive'`)

- REST на `:3449`, пробитие в два шага: GetTXID → RegisterTXID. Повтор с тем же TXID
  безопасен.
- Чеки в ОФД отправляет только по команде кассы. Без неё они копятся, и когда самый
  старый неотправленный старше 2 суток, модуль отвечает «9031 SEND_ALL_RECEIPTS_FIRST»
  и не пробивает новые (Хазрати Имом, 15.10.2026). `fds-sync.ts` отправляет после
  каждого чека и раз в 10 минут, при 9031 касса отправляет и повторяет сама
  (`registerWithRecovery`), 🚨 — если неотправленному больше суток.
- Z-отчёты в памяти лежат новейшим первым: индекс 0 — текущая смена.
- Единицу измерения (`Units`) не отправляем, если нет настоящего кода из справочника
  Tasnif. Раньше уходило 796 («штука» по ОКЕИ), и в отчётах налоговой единица была неверной
  у всех чеков Хазрати Имом (07.08.2026). В возврате 796 ещё осталось
  (`docs/backlog.md`).

Протокол: `docs/external-apis/fiscal-drive-service.md`.
