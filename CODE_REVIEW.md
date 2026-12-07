# Ревью кода и аудит недостатков (`chromium-repeater`)

**Дата ревью:** 2026-12-07  
**Репозиторий / ветка:** `chromium-repeater`, `main` (`92a8e1d`)  
**Методика:** `/review-work` (5 направлений: проверка целей и ограничений, практический QA + адверсарные пробы, качество кода и архитектура, аудит безопасности, форензика истории слияний и документации)  
**Базовые проверки сборки:**
- `npm run typecheck` — `PASS` (`exit 0`)
- `npm test` — `PASS` (`87` файлов, `779` тестов)
- `npm run build` — `PASS` (`1.22 MB` всего; основной чанк `chunks/app-*.js` — `480.39 kB`, регрессия относительно `154.54 kB`)
- `npm audit --omit=dev` — `0` уязвимостей в runtime; `npm audit` — `9` dev-уязвимостей в транзитивных зависимостях `wxt@0.20.27` (`3 critical`, `4 high`, `2 moderate`)

---

## 1. Итоговый вердикт: **FAILED**

Фундамент расширения v1/vNext (`src/core/` без глобалов браузера, модель владения запросами в `CaptureManager`, гигиена временных правил `declarativeNetRequest` с блокировкой при невозможности применить заголовки, строгая офлайн-песочница `RenderView`) спроектирован аккуратно.

Однако форсированное параллельное слияние волн **M10/M11 и паритета с Burp Suite (§1–§12)** добавило более `14 500` строк кода без сквозной интеграции и без проверки в живом Chrome. В результате в `main` попали **блокирующие функциональные баги**, **5 HIGH-уязвимостей безопасности / OOM / DoS**, **утечки чувствительных данных в IndexedDB** и **фрагментация интерфейса из 13 разрозненных вкладок**.

| # | Направление ревью | Статус | Уровень риска / Уверенность | Краткий итог |
|---|---|---|---|---|
| 1 | Goal & Constraint Verification | **FAIL** | HIGH | Нарушены инварианты `scope`, жизненного цикла `Intercept`, очистки истории и связности инструментов |
| 2 | Hands-On QA & Adversarial Probes | **FAIL** | HIGH | Базовые юнит-тесты зелёные, но целевые пробы воспроизвели блокировку POST в Intruder, порчу бинарных ответов в Intercept и обход `verifyJwt` |
| 3 | Code Quality & Architecture | **FAIL** | HIGH | Сломаны хеш-кодеки в UI Decoder, зависает `intruder/delete`, регрессия `app.js` до `480 kB`, N+1 чтения из IndexedDB, God-компоненты |
| 4 | Security Audit | **FAIL** | Severity: **HIGH** | JWT algorithm confusion, Zip-Bomb в Decoder, OOM в `Fetch.getResponseBody`, ReDoS на потоке SW, обход прав и утечка `Cookie`/`Origin` в `WsRepeater` |
| 5 | Context & Merge-History Mining | **FAIL** | HIGH | Конфликты «оставить оба» при слиянии оставили дыры в `db.ts`/`writer.ts`; `README.md` и `TECH_DEBT_AUDIT.md` устарели; нет CI; 0 живых проверок в Chrome |

---

## 2. Критические и блокирующие проблемы (P0 / Blocking)

### 2.1. Intruder блокирует почти все `POST`/`PUT`-атаки с переменной длиной пейлоада
- **Файлы:** `src/background/intruder/service.ts:236-237`, `src/background/intruder/service.ts:287-288`, `src/core/intruder/attack.ts:125-134`, `src/background/repeater/plan.ts:108-116`
- **Проблема:** `renderRaw` -> `buildRequest` просто подставляет строку пейлоада в `marked.template`, не пересчитывая и не удаляя заголовок `Content-Length` (тогда как `ActiveScanService.sendProbe` в `src/background/scanner/active-service.ts:168` явно удаляет `content-length`, а `src/core/jwt.ts:296` вызывает `updateContentLengthHeader`). Затем `planSend` сравнивает старый `Content-Length` с реальной длиной нового тела и при расхождении хотя бы на 1 байт блокирует отправку (`status: 'blocked'`, `"Content-Length: ... differs from the actual body length ..."`).
- **Последствие:** Любой перебор паролей/параметров в теле стандартного перехваченного `POST`-запроса с заголовком `Content-Length` падает на всех пейлоадах другой длины.
- **Исправление:** Пересчитывать или удалять заголовок `Content-Length` после подстановки пейлоадов перед вызовом `repeater.planSendRequest`.

### 2.2. Intercept ломается при остановке записи и рестарте SW, портит бинарные ответы, вызывает OOM и игнорирует `Settings.scope`
- **Файлы:** `src/background/index.ts:113-116`, `src/background/capture/cdp-source.ts:111-140`, `src/background/intercept/service.ts:95-236`, `src/ui/intercept/InterceptPanel.tsx:68-74`
- **Проблемы (подтверждены эмпирической пробой):**
  1. **Рассинхрон при `capture/stop`:** вызов `chrome.debugger.detach` из самого расширения не генерирует событие `chrome.debugger.onDetach`, а обработчик `capture/stop` не вызывает `intercept.closeTab(request.tabId)`. Вкладка остаётся помеченной `enabled: true` с зависшими элементами в `InterceptService`, что ломает повторное включение перехвата.
  2. **Вечное зависание вкладок при рестарте MV3 Service Worker:** в `CdpSource.attach` при ошибке `"already attached"` воркер переиспользует старую CDP-сессию с `fetch: false`, не отправляя `Fetch.disable`. Запросы, поставленные на паузу до выгрузки SW, больше никогда не пришлют `Fetch.requestPaused` и висят бесконечно, нарушая требование `docs/ARCHITECTURE.md:86`.
  3. **Обнуление тела ответа при правилах на заголовки/статус (`Fetch.fulfillRequest` без `body`):** в `handleResponsePaused` (`service.ts:180-199`), если правило Match & Replace меняет только `header` или `status` (`needBody === false`), переменная `body` остаётся `''`, и сервис вызывает `Fetch.fulfillRequest` **без поля `body`**. В протоколе CDP `Fetch.fulfillRequest` синтезирует ответ с нуля (в отличие от `Fetch.continueResponse`), поэтому **любое автоправило на заголовок или статус ответа полностью уничтожает тело ответа сервера до 0 байт**.
  4. **Порча бинарных ответов и неверный `Content-Length`:** если включено хотя бы одно правило Match & Replace с `phase: 'response', part: 'body'`, `handleResponsePaused` декодирует любой ответ (PNG, JPEG, PDF, WASM, архивы) через `utf8Decode`, заменяя невалидные байты на `U+FFFD` (`0xEF 0xBF 0xBD`). При срабатывании любого правила испорченный буфер кодируется обратно в UTF-8 и отдаётся в `Fetch.fulfillRequest` со **старым** заголовком `Content-Length`, вызывая обрезку ответа или `ERR_CONTENT_LENGTH_MISMATCH`.
  5. **OOM Service Worker на больших ответах:** `readResponseBody` вызывает `Fetch.getResponseBody` без проверки `Content-Length`, MIME-типа, `maxBodyBytes` и `BodyBudget` (в отличие от `CdpSource.fetchBody` в `src/background/capture/cdp-source.ts:308-336`). Скачивание крупного файла на перехватываемой вкладке убивает воркер по памяти.
  6. **Утечка секретов мимо Scope:** `InterceptService` нигде не проверяет `inScope(req.url, settings.scope)`. Правило добавления заголовка `Authorization` или `Cookie` (`match: ''`, `part: 'header'`) автоматически инжектит токен во все запросы к сторонним CDN, шрифтам и аналитике на открытой вкладке.
  7. **Гонка кнопки `Forward` в UI:** если нажать `Forward` с правками в `InterceptPanel` до завершения асинхронного чтения `intercept/response-body`, ответ также уходит через `Fetch.fulfillRequest` с пустым телом (`service.ts:249-255`).
- **Исправление:** Вызывать `intercept.closeTab(tabId)` в `capture/stop`; при восстановлении `"already attached"` выполнять `Fetch.disable`; проверять `inScope`; для замены только заголовков/статуса ответа использовать `Fetch.continueResponse` с `responseCode`/`responseHeaders` (либо предварительно вычитывать тело); пропускать бинарные MIME и тела больше `maxBodyBytes`; пересчитывать/удалять `Content-Length` при модификации тела; дизейблить `Forward` во время `loadingBody`.

### 2.3. Уязвимость JWT Algorithm Confusion (`CWE-347`) в `verifyJwt`
- **Файлы:** `src/core/jwt.ts:345-355`, `src/ui/repeater/JwtPanel.tsx:129-130`, `src/ui/repeater/JwtPanel.tsx:239-251`
- **Проблема (подтверждена эмпирической пробой):** `verifyJwt(token, key, secretIsBase64)` не принимает параметр `expectedAlg` и выбирает между `verifyJwtHmac` и `importAsymKey` исключительно по полю `dec.alg` из заголовка самого проверяемого токена. Если пользователь выбирает в `JwtPanel` `RS256`, вставляет публичный RSA SPKI PEM сервера в поле `publicKey` и нажимает `Verify` на атакующем токене с `"alg": "HS256"`, подписанном этим публичным PEM как HMAC-секретом, `verifyJwt` возвращает `true` (валидная подпись).
- **Исправление:** Передавать обязательный `expectedAlg` в `verifyJwt(token, key, expectedAlg, secretIsBase64)` и отклонять проверку при `dec.alg !== expectedAlg`.

### 2.4. В Decoder не работают все хеш-кодеки (MD5 / SHA-*) из UI и нет защиты от Zip-Bomb
- **Файлы:** `src/ui/decoder/DecoderPanel.tsx:42-46`, `src/ui/decoder/DecoderPanel.tsx:107-129`, `src/core/decoder/transforms.ts:110-134`, `src/core/decoder/transforms.ts:206-222`
- **Проблемы:**
  1. **Баг UI однонаправленных хешей:** кнопка «Добавить шаг» создаёт шаг `{ codec: 'base64', direction: 'decode' }`. Когда пользователь меняет кодек на `md5`, `sha1`, `sha256` или `sha512`, селектор направления рендерит вычисленный `effectiveDir = 'encode'` и блокируется (`disabled={isHash}`), но в самом массиве `steps` остаётся `direction: 'decode'`. В результате `runPipeline` вызывает `codec.decode()` и всегда падает с ошибкой `"SHA-256 is one-way and cannot be decoded"`.
  2. **Zip-Bomb DoS:** `streamThrough` распаковывает `DecompressionStream('gzip' | 'deflate' | 'deflate-raw')` в память без какого-либо потолка на размер выхода, а `smartDecode` автоматически запускает `gzip` при байтах `0x1f 0x8b`. Сжатый ответ размером ~10 КБ разворачивается в сотни мегабайт / гигабайты плюс рендерится через безлимитный `hexdump()` на главном потоке UI, роняя `app.html`.
  3. **Ложные срабатывания `smartDecode` на обычном тексте и hex:** в `SMART_ORDER` (`transforms.ts:197-222`) кодек `base64url` стоит перед `base64` и `hex`, а эвристика `looksLikeBase64Url` пропускает любую строку `/^[A-Za-z0-9_-]+$/` длиной от 4 символов. В итоге любой обычный идентификатор (`admin123`) или hex-строка (`48656c6c6f`) при нажатии «Умное декодирование» декодируется как `base64url` в бинарный мусор вместо `hex` или отказа от декодирования.
- **Исправление:** При смене `codec` на хеш в `updateStep` принудительно записывать `direction: 'encode'` (либо игнорировать `direction` для `oneWay`-кодеков в `runPipeline`); добавить жёсткий потоковый лимит `MAX_DECODED_BYTES` (например, `16 MiB`) внутри цикла `reader.read()` с `reader.cancel()`; проверять печатность результата и порядок эвристик (`hex` до `base64url`) в `smartDecode`.

### 2.5. Пропуск проверки прав, утечка `Cookie` / `Origin` и DoS на входящих кадрах в `WsRepeaterService`
- **Файлы:** `src/background/wsrepeater/service.ts:59-87`, `src/background/wsrepeater/service.ts:117-134`, `src/core/wsrepeater/frame.ts:36-66`
- **Проблемы:**
  1. В отличие от `RepeaterService` (`chrome.permissions.contains` + `credentials: 'omit'` + очистка `Origin` через DNR), `WsRepeaterService.open()` открывает `new WebSocket(url)` напрямую из Service Worker без проверки выданных `optional_host_permissions`. Браузер автоматически прикладывает к рукопожатию живые `Cookie` (включая `HttpOnly`) и заголовок `Origin: chrome-extension://<id>`, а при дефолтном пустом `EMPTY_SCOPE` (`inScope === true` для всех хостов) разрешает подключение к любому внешнему или локальному (`ws://127.0.0.1`) сервису.
  2. Исходящие кадры ограничены `32 KiB`, но входящие кадры в `onMessage` не ограничены ничем: на бинарном кадре в 50 МБ `framePreview('binary', bytes)` вызывает `toHex(bytes)` без передачи лимита `cap`, выполняя `50 000 000` посимвольных конкатенаций строк на главном потоке SW перед `.slice(0, 2048)`.
  3. **Утечка таймера `keepAlive`:** обработчики `socket.onerror` и `socket.onclose` (`service.ts:75-81`) не вызывают `this.stopKeepAliveIfIdle()` (он вызывается только в ручном `close(sessionId)` на строке `108`). Если соединение закрыто сервером или упало с ошибкой, `setInterval` продолжает крутиться бесконечно и не даёт Service Worker уснуть.
- **Исправление:** Сделать `open()` асинхронным с проверкой `chrome.permissions.contains`; снимать `Origin` временным правилом DNR для `websocket`; передавать `cap = WS_PREVIEW_CHARS / 2` в `toHex(bytes, cap)` и обрезать входной буфер до декодирования; вызывать `stopKeepAliveIfIdle()` в `onerror` и `onclose`.

### 2.6. ReDoS на потоке Service Worker и авто-активация импортированных правил `UserRulesBundle`
- **Файлы:** `src/core/intercept/rules.ts:39-57`, `src/core/rules/bundle.ts:41-61`, `src/core/intruder/extract.ts:21-52`, `src/core/intruder/processing.ts:32-36`
- **Проблемы:**
  1. `safeRegex` проверяет только компилируемость `new RegExp(source, 'g')` без ограничения длины паттерна, размера входной строки или проверки на катастрофический бэктрекинг (`(a+)+$`). Поскольку `applyRules` и `runGrepMatch`/`runGrepExtract` работают синхронно на потоке Service Worker, одно такое правило блокирует весь воркер и все перехватываемые вкладки.
  2. При импорте JSON-файла правил `coerceRule` (`bundle.ts:53`) ставит `enabled: true` по умолчанию, если поле опущено. Импорт чужого набора правил с `phase: 'request', part: 'url'` или `phase: 'response', part: 'body'` сразу начинает молча перенаправлять запросы с куками на внешний хост или модифицировать HTML ответов без показа в очереди Intercept.
- **Исправление:** Ставить `enabled: false` по умолчанию для всех импортируемых правил с визуальным предупреждением для правил `url`/`body`; ограничить длину regex и размер проверяемого текста, отклонять опасные вложенные квантификаторы или вынести выполнение в отдельный воркер с таймаутом.

---

## 3. Функциональные баги, утечки данных и логические недочёты (P1 / Major)

### 3.1. Зависание удаления атаки Intruder (`intruder/delete`), когда другая атака на паузе
- **Файлы:** `src/background/index.ts:152-156`, `src/background/intruder/service.ts:179-181`
- **Проблема (подтверждена эмпирической пробой):** обработчик `intruder/delete` вызывает `intruder.stop(request.attackId)`, а затем `await intruder.idle()`. Но `idle()` ждёт завершения **всех** активных контроллеров в `this.inFlight`. Если атака A поставлена на паузу (висит на `controller.waiters`) или идёт долгий скан с `throttleMs`, удаление давно завершённой атаки B зависает навсегда.
- **Исправление:** Добавить `intruder.waitFor(attackId)` и ждать завершения только удаляемой атаки.

### 3.2. Утечка чувствительных данных при закрытии вкладок Repeater и неполная очистка `history/clear`
- **Файлы:** `src/shared/db.ts:239`, `src/background/storage/writer.ts:145-175`, `src/background/storage/writer.ts:193-196`
- **Проблемы (подтверждены эмпирической пробой):**
  1. `deleteRepeaterTab(id)` удаляет запись только из `repeaterTabs`, оставляя в `repeaterRuns` все запуски этой вкладки (включая неотредактированные `Authorization`, `Cookie`, `Set-Cookie` и тела ответов до `5 MiB`) без какого-либо UI для их просмотра или удаления.
  2. `history/clear` очищает `exchanges`, `bodies`, `wsConnections`, `wsFrames` и завершённые `recordings`, но оставляет нетронутыми `intruderAttacks` / `intruderResults`, живой журнал `WsRepeaterService` и состояние `CollaboratorService`.
  3. Хранилища `intruderAttacks` и `intruderResults` не участвуют в `sweepRetention`: атака на `50 000` запросов с превью до `64 KiB` может занять до `~3.2 GB` в IndexedDB без квот и автоочистки.
- **Исправление:** Удалять связанные `repeaterRuns` по индексу `by-tab` в одной транзакции с `deleteRepeaterTab`; добавить опцию полной очистки рабочей сессии (или очищать временные логи при `history/clear`) и лимит суммарного объёма результатов Intruder.

### 3.3. Попадание `capture-gap` в Target Site Map как фейкового хоста `(unknown)`
- **Файлы:** `src/shared/db.ts:181-193`, `src/core/sitemap/tree.ts:58-66`
- **Проблема (подтверждена эмпирической пробой):** `listAllExchangeSummaries` читает все записи из `exchanges` без проверки `cursor.value.kind === 'exchange'` (в отличие от соседней `listAllExchanges` на строке `202`). Записи `capture-gap` (вставляемые при рестарте SW, с `url: ''` и `host: ''`) не парсятся через `new URL('')` и создают ложный корневой домен `(unknown)` в дереве сайта.

### 3.4. Несогласованность `recursive-grep` и редкие чекпоинты прогресса в Intruder
- **Файлы:** `src/background/intruder/service.ts:98-107`, `src/background/intruder/service.ts:199-206`, `src/background/intruder/service.ts:259-303`, `src/core/intruder/config.ts:65-68`, `src/ui/intruder/PayloadSetEditor.tsx:89-95`
- **Проблемы:**
  1. UI разрешает выбрать `recursive-grep` на любом наборе пейлоадов (Set 2..N) и с любым типом атаки (`sniper`, `pitchfork`, `cluster-bomb`), однако сервис проверяет только `sets[0]?.spec`: на Set 2+ `buildSet` молча превращает его в статический список из 1 значения `[spec.initial]`, а на `sets[0]` при нескольких маркерах `§` принудительно перезаписывает все позиции одновременно (`battering-ram`).
  2. `IntruderService` также не проверяет `Settings.scope` (`inScope`), позволяя запускать до `50 000` запросов при `concurrency: 20` мимо исключений `scope.exclude` (например, `/logout`).
  3. Счётчики `done`/`sent` сохраняются в `intruderAttacks` только каждые `25` запросов (`PERSIST_EVERY`), поэтому при перезапуске SW `recoverRunningAttacks` фиксирует устаревшие числа.

### 3.5. Ограничения и ложные срабатывания Scanner (`IssuesView` + `active.ts`)
- **Файлы:** `src/ui/scanner/IssuesView.tsx:31-39`, `src/ui/scanner/IssuesView.tsx:52-69`, `src/ui/scanner/IssuesView.tsx:91-116`, `src/core/scanner/active.ts:156-167`, `src/core/scanner/active.ts:209-214`
- **Проблемы:**
  1. Активный сканер в UI принимает только строку URL с обязательным `?search` и синтезирует пустой `GET` без `Cookie`/`Authorization` и без тела. Из-за этого поддержка сканирования `application/x-www-form-urlencoded` POST-тел в `deriveInjectionPoints` (`active.ts:156-167`) недостижима из интерфейса, а авторизованные эндпоинты сканировать нельзя.
  2. Правило `error-sqli` проверяет ответ на подстроки ошибок СУБД (`ORA-0`, `PG::` и др.) без предварительного baseline-запроса, давая ложные срабатывания, если текст уже присутствовал на странице.
  3. Подписка на порт в `IssuesView` не обрабатывает разрыв/переподключение SW — при перезапуске воркера во время активного скана индикатор в UI навсегда остаётся в состоянии `running`.
  4. Пассивный сканер сканирует все записи подряд без фильтра «только в Scope».

### 3.6. Дополнительные баги, найденные при допроверке всех модулей (2-й проход)
- **Падение `Sequencer` на больших выборках (`RangeError: Maximum call stack size exceeded`):** в `src/core/sequencer/analysis.ts:93-94` вычисление `Math.min(...lengths)` и `Math.max(...lengths)` раскладывает весь массив длин на стек вызовов V8. При анализе >65 000–120 000 токенов вызов падает с переполнением стека; нужен линейный проход циклом `for`.
- **Popup молча отключает запись WebSocket:** в `src/ui/popup/Popup.tsx:109` запуск записи в режиме отладчика отправляет `{ tabId, mode: 'cdp' }` без поля `webSocketMode` (тогда как `LiveCaptureControl` в History передаёт выбранный режим). Старт записи через иконку расширения всегда оставляет журнал WebSocket выключенным.
- **Гонка скачивания бандла правил в `MatchReplaceRules.tsx`:** в `src/ui/intercept/MatchReplaceRules.tsx:45-50` вместо общего хелпера `src/ui/lib/download.ts` создаётся отсоединенный `<a download>` и сразу синхронно после `a.click()` вызывается `URL.revokeObjectURL(url)` — регрессия ранее закрытого долга `CONS-01`.
- **Замечания к новому модулю `src/core/integrations/sqlmap.ts` (WIP в рабочем дереве):**
  1. На строке `72` `parts.push(\`--method=\${method}\`)` вставляет HTTP-метод **без `shellQuote` и без проверки на RFC-токен** (`^[!#$%&'*+.^_\`|~0-9A-Za-z-]+$`) — при нестандартном/подделанном методе с пробелами или метасимволами шелла команда ломается или допускает инъекцию флагов/команд.
  2. `shellQuote` (`sqlmap.ts:52-54`) оборачивает произвольные тела/заголовки из чужого трафика в одинарные кавычки `'...'`, не экранируя управляющие байты терминала (`\x03` `Ctrl+C`, `\r`, `\n`, `\x1b` ANSI/OSC последовательности) — при вставке в терминал без bracketed-paste возможен paste-jacking; для тел с управляющими символами безопаснее генерировать `$'...'` или принудительно рекомендовать `-r`.
  3. `buildSqlmapRequestFile` (`sqlmap.ts:104-110`) вызывает `buildRawRequest` (`src/core/http/serialize.ts:61-65`), который **безусловно перезаписывает кастомный заголовок `Host` значением `url.host`**, уничтожая пейлоады тестирования Host Header Injection в файле `-r request.txt`.

---

## 4. Производительность, UX-минусы и технический долг (P1–P2)

### 4.1. Регрессия размера начального бандла (`154.5 kB` → `480.39 kB`)
- **Файл:** `src/ui/app/App.tsx:7-8`
- **Минус:** В то время как `RepeaterPanel`, `SettingsView`, `DecoderPanel` и остальные модули загружаются лениво через `React.lazy`, новые `InterceptPanel` и `IntruderPanel` импортированы статически в шапке `App.tsx`. Поскольку `InterceptPanel` импортирует `RequestEditor` (`CodeMirror 6`), весь редактор снова попал в стартовый чанк `app-*.js` (`480.39 kB`), нивелировав прежнюю оптимизацию `PERF-04` и нарушив требование `docs/specs/m10-spec.md:90`.

### 4.2. Последовательные чтения из IndexedDB и блокировки UI-потока
- **N+1 транзакций в пассивном сканере:** `IssuesView.tsx:52-69` в цикле `for (const ex of exchanges)` выполняет до `2 000` последовательных `await getBody(body.bodyId)` (отдельная транзакция на каждое тело) вместо пакетного чтения в одной `readonly`-транзакции.
- **Синхронный Myers diff в Comparer:** `ComparerPanel.tsx:20-24` вычисляет построчный и побайтовый diff на главном потоке при каждом нажатии клавиши без debounce и без выноса в Web Worker (при том, что для сравнения ответов History воркер уже есть).
- **Отсутствие виртуализации дерева в Target Site Map:** `SiteMapView.tsx:120-172` при нажатии `Expand all` на большой истории монтирует тысячи DOM-узлов синхронно.
- **Последовательные операции в `writeWebSocketJournal`:** `src/background/storage/websocket.ts:38-65` продолжает выполнять последовательные `put`/`get`/`count` внутри общей `100 ms`-транзакции `StorageWriter` (`PERF-01` из `TECH_DEBT_AUDIT.md`).

### 4.3. Перегруженная шапка из 13 вкладок, отсутствие «Send to…» и мёртвые вкладки-каркасы
- **Файлы:** `src/ui/app/App.tsx:123-152`, `src/ui/styles/app.css:67-140`, `src/ui/app/events.ts:1-29`
- **Минусы:**
  1. В фиксированный 44px `.top-bar` помещены **13 полноразмерных вкладок** с иконками и текстовыми подписями без горизонтальной прокрутки или группировки — на экранах `1280–1440px` (особенно на русском языке) шапка переполняется и обрезает правый блок статуса и переключателей.
  2. **Инструменты изолированы друг от друга:** есть только переход `History -> Repeater`. Не реализован даже явно записанный в `m10-spec.md:92` `Send to Intruder`, нет `Send to Decoder`, `Send to Comparer`, `Scan with Active Scanner`, `Send to WS Repeater`. Строки запросов в `SiteMapView` (где потерян `exchange.id`) и находки в `IssuesView` не кликабельны и не открывают инспектор.
  3. **Две нерабочие вкладки верхнего уровня (`Collaborator` и `Raw Transport`):** обе являются офлайн-заглушками (`nativeMessaging` намеренно отсутствует в `wxt.config.ts`), но занимают постоянное место в главной навигации и настройках; вдобавок `CollaboratorService` по умолчанию использует некриптостойкий `Math.random` (`src/background/collaborator/service.ts:46`), который нельзя оставлять на шве под будущий онлайн-провайдер.

### 4.4. Дополнительные замечания по безопасности и граничным случаям (Medium / Low)
- **Ослабленный `EXTERNAL_CSP` в `RenderView`:** `src/ui/repeater/renderModel.ts:150-164` в офлайн-режиме задаёт `base-uri 'none'`, но при включении внешних ресурсов опускает `base-uri` и разрешает любые `http: https:` (включая подзапросы к `http://127.0.0.1` и локальной сети, а также подмену `<base href>` внутри HTML).
- **Мелкие DoS и переполнения стека в IPC/корреляторе:**
  - `NumberSpec.minWidth` не ограничен в `src/shared/messages.ts:147-159` и `src/core/intruder/payloads.ts:53-56` (`padStart(minWidth, '0')` способен аллоцировать сотни мегабайт на запрос);
  - `String.fromCharCode(...Array.from(h.binaryValue))` в `src/background/repeater/correlate.ts:62-68` выбросит `RangeError: Maximum call stack size exceeded` на бинарном заголовке >65 КБ;
  - внешняя `Map` в `RepeaterCorrelator.retired` (`correlate.ts:113-121`) ограничивает массив на ключ (256), но никогда не вытесняет сами ключи URL после больших прогонов Intruder;
  - каркас `RawTransportBridge` (`bridge.ts:160-171`, `protocol.ts:22, 83-89`, `tools/native-host/host.mjs:62-75`) не сверяет `raw.id === message.id`, допускает лимит `64 MiB` при жёстком потолке Chrome Native Messaging `1 MiB` от хоста к расширению и буферизует `stdin` за `O(N^2)`.

### 4.5. Крупные монолитные модули, документация и гигиена репозитория
- **God-файлы:** `HistoryView.tsx` (`1 026` непустых / `1 093` строк), `cdp-correlator.ts` (`674`), `ExchangeInspector.tsx` (`613`), `writer.ts` (`587`), `repeater/model.ts` (`582`), `RepeaterPanel.tsx` (`560`), `JwtPanel.tsx` (`511`), `repeater/service.ts` (`503`), `app.css` (`1 719`).
- **Устаревшая документация:** `README.md` и `TECH_DEBT_AUDIT.md` описывают IndexedDB v2 (сейчас v3), не упоминают 9 новых разделов UI и утверждают, что Intercept и Native Transport «запланированы для будущих вех».
- **Отсутствие живого QA в Chrome и CI:** весь код начиная с `2b73cf2` по `92a8e1d` проверялся исключительно на моках `vitest` + `fake-indexeddb`; в публичном GitHub-репозитории нет `.github/workflows` для автопроверки PR; в локальном git остаются 12 старых worktree/веток (`agent-mcp/*`, `.claude/worktrees/*`) и отложенное обновление `wxt@0.20.27 -> 0.21.5+` (`noUncheckedIndexedAccess`).

---

## 5. Сильные стороны текущей реализации

1. **Чистая граница `src/core/` и `src/shared/`:** нулевая зависимость от `chrome.*` и DOM контролируется автоматическим AST-тестом `src/core/purity.test.ts`.
2. **Честный браузерный транспорт Repeater:** `planSend` + `RuleIdAllocator` + `(method, url)`-мьютекс + `SWEEP_TIMEOUT_MS` гарантируют, что расширение никогда молча не отбросит запрещённый заголовок и не отправит запрос при зависшей очистке сессионных правил DNR.
3. **Жёсткая изоляция офлайн-предпросмотра (`RenderView`):** `<iframe sandbox="" referrerPolicy="no-referrer">`, ведущий `<meta http-equiv="Content-Security-Policy">` с `default-src 'none'`, нейтрализация `meta refresh` и кликов по ссылкам (`<base target="_blank">`), SVG только через непрозрачный `data:image/svg+xml;base64,...`.
4. **Проверка отправителя IPC:** `isOwnSender` в `src/background/index.ts:57-59` строго проверяет и `sender.id`, и `sender.origin === chrome-extension://<id>`, исключая вызовы со стороны веб-страниц.

---

## 6. Рекомендуемый порядок исправлений (Roadmap)

### Шаг 1 — Блокирующие баги и HIGH-уязвимости (P0, ~4–6 ч)
1. **Intruder `Content-Length` + `scope` + `delete`:** пересчитывать/удалять `Content-Length` в `IntruderService.sendOne`; проверять `inScope`; заменить глобальный `intruder.idle()` в `intruder/delete` на ожидание конкретного `attackId`.
2. **Intercept lifecycle + бинарные тела + `scope`:** вызывать `intercept.closeTab(tabId)` при `capture/stop`; слать `Fetch.disable` при рестарте SW на `"already attached"`; проверять `inScope` перед Match & Replace; ограничить `Fetch.getResponseBody` текстовыми MIME и `maxBodyBytes`, пересчитывая `Content-Length` при замене тела; блокировать `Forward` при `loadingBody`.
3. **JWT + Decoder + WsRepeater + Rules:** добавить `expectedAlg` в `verifyJwt`; починить переключение `direction: 'encode'` для хешей в `DecoderPanel` и добавить лимит `MAX_DECODED_BYTES` в `DecompressionStream`; добавить `chrome.permissions.contains`, DNR-очистку `Origin` и лимит `toHex(bytes, cap)` в `WsRepeaterService`; выключать импортированные правила `UserRulesBundle` по умолчанию и ограничить regex.

### Шаг 2 — Целостность данных, бандл и связность UI (P1, ~4–6 ч)
4. **IndexedDB и очистка:** удалять `repeaterRuns` по `by-tab` внутри `deleteRepeaterTab`; добавить очистку/квоту для `intruderAttacks`/`intruderResults` и сброс `WsRepeaterService`; отфильтровать `kind === 'exchange'` в `listAllExchangeSummaries`.
5. **Бандл и навигация:** обернуть `InterceptPanel` и `IntruderPanel` в `React.lazy` (вернув `app.js` к `~155 kB`); сделать шапку адаптивной / сгруппированной и спрятать неактивные каркасы `Collaborator` и `Raw Transport` за флаг экспериментальных функций; заменить `Math.random` в `CollaboratorService` на `crypto.getRandomValues`.
6. **Сквозные переходы («Send to…») и Scanner:** добавить контекстные кнопки отправки запроса из History / Repeater / SiteMap / Scanner в Intruder, Decoder, Comparer и Active Scanner (передавая полный raw-запрос с заголовками и POST-телом в Active Scanner + baseline-проверку для `error-sqli`).

### Шаг 3 — Архитектурная полировка, документация и живой QA (P2, ~6–8 ч)
7. Вынести diff в `ComparerPanel` в Web Worker и батчить `getBody` в `IssuesView` одной транзакцией; декомпозировать `HistoryView.tsx` и `writer.ts`.
8. Обновить `README.md` и `TECH_DEBT_AUDIT.md` под схему IndexedDB v3, настроить GitHub Actions CI (`typecheck` + `test` + `build`), очистить старые git worktree, мигрировать на `wxt@0.21.5+` и провести полный чеклист ручного тестирования в живом Chrome 125+ на `npm run echo-server`.
