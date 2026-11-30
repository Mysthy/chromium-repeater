M1 SPEC - chromium-repeater (edit job, size L, risky)
Repo: chromium-repeater, branch feat/v1-history-repeater (HEAD 93df804).
Context: docs/ARCHITECTURE.md section "Итоговый план" (Russian). Do NOT edit README.md or docs/. Do NOT commit.

APPROVAL: APPROVED by user items 1-7: npm deps; build files (package.json, wxt.config.ts, tsconfig, vitest config, .gitignore); manifest permissions; DNR header overrides for extension-own requests; IndexedDB schema v1; local commits (done by integrator, NOT you); README edits.

PRODUCT: Chromium MV3 extension, Burp-style HTTP History + Repeater for authorized testing. Data stays local; no network calls except Repeater sends. This job = milestone M1: scaffold + pure core/ + shared contracts used by later milestones. Later jobs are written against these files: follow the contract EXACTLY (names, shapes). You may add fields/helpers, not rename.

STACK: TypeScript strict, WXT (latest 0.20.x) MV3 Chrome target, React 18/19 via @wxt-dev/module-react, CodeMirror 6 (@codemirror/state, @codemirror/view, @codemirror/commands, @codemirror/language, @codemirror/search, @codemirror/merge), @tanstack/react-virtual, idb, Vitest, fake-indexeddb (dev), @types/chrome (dev). Install ALL now. Use global chrome API typed via @types/chrome, NOT webextension-polyfill.

LAYOUT
- package.json scripts: dev (wxt), build (wxt build -b chrome), zip, test (vitest run), typecheck (tsc --noEmit after wxt prepare), postinstall (wxt prepare).
- wxt.config.ts: srcDir "src"; manifest: name "Chromium Repeater", permissions [debugger, webRequest, declarativeNetRequest, storage, unlimitedStorage, webNavigation, tabs], optional_host_permissions ["<all_urls>"], no host_permissions, minimum_chrome_version "125". No content scripts.
- src/entrypoints/background.ts (stub: defineBackground, console.info boot), src/entrypoints/popup/{index.html,main.tsx} (placeholder), src/entrypoints/app/{index.html,main.tsx} (unlisted page app.html, placeholder). Build must produce app.html.
- src/core/**: PURE TS. No chrome.*, no DOM APIs except TextEncoder/TextDecoder/URL. Vitest test scans src/core for "chrome." and fails if found.
- src/shared/**: contracts shared by SW and UI. No chrome.* here either (IndexedDB via idb allowed).
- Tests colocated *.test.ts; vitest env node; fake-indexeddb/auto for db tests.

CONTRACT
src/core/http/types.ts
- interface Header { name: string; value: string } (original case and order).
- interface RawRequest { method; target; version; headers: Header[]; body: Uint8Array }; interface RawResponse { version; status: number; reason: string; headers: Header[]; body: Uint8Array }. May add internal fields for byte-exact round-trip.
- type ParseResult<T> = { ok: true; value: T; warnings: string[] } | { ok: false; error: string }.
src/core/http/parse.ts, serialize.ts
- parseRequest(input: Uint8Array | string), parseResponse(input), serializeRequest(req): Uint8Array, serializeResponse(res): Uint8Array. String input UTF-8 encoded.
- LOSSLESS: for every input that parses ok, serialize(parse(x)) is byte-identical to x: CRLF and bare-LF (mixed too), header-name case, duplicate headers, odd whitespace around colon, obs-fold if accepted, binary body (all bytes after header terminator untouched, no chunked decoding). Edited headers/body serialize in canonical form.
- Warnings (not errors): Content-Length vs body length mismatch, missing Host for HTTP/1.1, chunked body not decoded.
- Helpers: getHeader(headers,name), getHeaders(headers,name) (case-insensitive), setHeader, removeHeader; requestUrl(req, defaults?: { scheme?: "http"|"https" }): URL (absolute-form target wins, else scheme + Host + target); buildRawRequest({method,url,headers,body,version?}): RawRequest producing origin-form target and Host header.
src/core/bytes.ts: utf8 encode/decode, hexdump(bytes, opts), base64 encode/decode, isProbablyText(bytes).
src/core/scope.ts
- interface ScopeRule { enabled: boolean; protocol: "any"|"http"|"https"; host: string /* exact or glob; "*.example.com" matches subdomains only; "*" any */; port?: number; pathPrefix?: string }
- interface Scope { include: ScopeRule[]; exclude: ScopeRule[] }, EMPTY_SCOPE.
- inScope(url: string|URL, scope): boolean: exclude wins; empty (or all-disabled) include => everything in scope. Host case-insensitive, default ports handled. Invalid URL => false.
src/core/lint.ts
- type LintSeverity = "error"|"warning"|"info"; interface LintIssue { code: LintCode; severity: LintSeverity; message: string; header?: string }
- lintRequest(req: RawRequest, ctx: { url: URL; transport: "browser" }): LintIssue[]. Codes (union LintCode):
  HOST_MISMATCH (error: Host authority differs from ctx.url authority),
  DOT_SEGMENTS (warning: target path has /../, /./, or %2e variants),
  BODY_ON_GET_HEAD (error),
  DUPLICATE_CONTENT_LENGTH (error), CONTENT_LENGTH_MISMATCH (warning),
  FORBIDDEN_METHOD (error: TRACE, TRACK, CONNECT),
  UNOVERRIDABLE_HEADER (error, one per header: transfer-encoding, connection, keep-alive, upgrade, te, trailer, expect, http2-settings, proxy-*),
  BROWSER_MANAGED_HEADER (warning: sec-*, accept-encoding),
  REDIRECT_BODY_UNAVAILABLE (info, always for browser transport).
  Export UNOVERRIDABLE_HEADERS, DNR_OVERRIDE_HEADERS (cookie, origin, referer, user-agent, plus fetch-forbidden headers that are not unoverridable), isFetchForbiddenHeader(name) (Fetch-spec list), hasBlockingIssues(issues) => any error.
src/core/diff.ts
- type LineDiffOp = { type: "equal"|"insert"|"delete"; aStart: number; bStart: number; lines: string[] }; diffLines(a, b, opts?: { maxLines?: number /*default 20000*/ }): { ops: LineDiffOp[]; truncated: boolean } (Myers or equivalent, iterative, line endings preserved).
- diffBytes(a: Uint8Array, b: Uint8Array, opts?: { maxBytes?: number /*default 1 MiB*/ }): { ranges: { type: "equal"|"changed"|"insert"|"delete"; aStart; aEnd; bStart; bEnd }[]; truncated: boolean }.
src/core/export/redact.ts
- interface RedactionPolicy { headerNames: string[]; queryParams: string[]; bodyKeys: RegExp[] }; DEFAULT_REDACTION (headers: authorization, proxy-authorization, cookie, set-cookie, x-api-key, x-auth-token, x-csrf-token, x-xsrf-token; query: token, access_token, refresh_token, id_token, api_key, apikey, key, password, secret, session, sessionid, sig, signature, code; bodyKeys /pass(word)?|secret|token|api[-_]?key|auth|session|credential/i). Placeholder "[REDACTED]".
- redactHeaders, redactUrl (query values, URL userinfo), redactBody(text, mimeType) for JSON (recursive) and x-www-form-urlencoded; others unchanged. Cookie/Set-Cookie: redact values, keep cookie names.
src/core/export/har.ts, json.ts
- interface ExportEntry { exchange: Exchange; requestBody?: Uint8Array; responseBody?: Uint8Array } (Exchange type-imported from shared/model.ts).
- interface ExportOptions { redact?: boolean /*default true*/; includeBodies: boolean; policy?: RedactionPolicy; creator: { name: string; version: string } }.
- exportHar(entries: AsyncIterable<ExportEntry>, opts): AsyncGenerator<string>: streaming HAR 1.2 (header chunk, one chunk per entry, footer; never whole doc in memory). Text bodies as text; binary as base64 with encoding "base64". Body state != captured => no text, custom _bodyState. Include _source, _flags. Capture-gap rows skipped in HAR, included in JSON. exportJson(...) same streaming idea, schema {format: "chromium-repeater/v1", entries: [...]}.
src/shared/model.ts
- type CaptureSource = "cdp"|"webRequest"
- type BodyState = "none"|"pending"|"captured"|"skipped-out-of-scope"|"skipped-mime"|"skipped-too-large"|"skipped-budget"|"unavailable-redirect"|"unavailable-evicted"|"unavailable-webrequest"|"unavailable-cache"|"error"|"evicted-lru"
- interface BodyInfo { state: BodyState; reason?: string; size?: number; bodyId?: string; mimeType?: string; truncated?: boolean }
- type ExchangeFlag = "ambiguous-collector"|"redirect"|"not-modified"|"from-cache"|"from-service-worker"|"incomplete"|"failed"|"popup"|"child-target"
- interface Exchange { id: string; kind: "exchange"|"capture-gap"; recordingId: string; source: CaptureSource; tabId: number; sessionId?: string; requestId: string; redirectHop: number; startedAt: number; endedAt?: number; method: string; url: string; host: string; httpVersion?: string; requestHeaders: Header[]; requestHeadersSource: "cdp-extra"|"cdp"|"webRequest"|"none"; status?: number; statusText?: string; responseHeaders?: Header[]; responseHeadersSource?: "cdp-extra"|"cdp"|"webRequest"; mimeType?: string; resourceType?: string; remoteAddress?: string; requestBody: BodyInfo; responseBody: BodyInfo; error?: string; flags: ExchangeFlag[]; inScope: boolean; gap?: { reason: string; from: number; to?: number }; lastAccessedAt: number }
- exchangeId helpers: cdp ${recordingId}:${sessionId}:${requestId}:${redirectHop}; webRequest wr:${recordingId}:${requestId}; gap gap:${recordingId}:${from}.
- interface ExchangeSummary { id; kind; startedAt; method; url; host; status?; mimeType?; responseSize?; source; tabId; flags; inScope; responseBodyState: BodyState; error? } + toSummary(e).
- interface BodyRecord { id: string; exchangeId: string; part: "request"|"response"; data: Uint8Array; size: number; mimeType?: string; createdAt: number; lastAccessedAt: number }
- interface Recording { id: string; tabId: number; source: CaptureSource; startedAt: number; endedAt?: number; endReason?: string }
- Repeater: interface RepeaterTarget { scheme: "http"|"https"; host: string; port?: number }; interface RepeaterTab { id: string; title: string; order: number; raw: string; target: RepeaterTarget; sourceExchangeId?: string; createdAt: number; updatedAt: number }; type RepeaterRunStatus = "pending"|"completed"|"failed"|"blocked"|"outcome-unknown"; interface RepeaterRun { id: string; tabId: string; createdAt: number; status: RepeaterRunStatus; method: string; url: string; requestRaw: string; lintIssues: LintIssue[]; blockReason?: string; reportedRequestHeaders?: Header[]; response?: { status: number; statusText: string; headers: Header[]; headersSource: "webRequest"|"fetch"; redirectLocation?: string; setCookie?: string[]; fetchType?: string; body?: Uint8Array; bodyState: BodyState }; startedAt?: number; endedAt?: number; error?: string }
src/shared/settings.ts
- interface Settings { scope: Scope; bodiesOnlyInScope: boolean; bodyMimeAllowlist: string[]; maxBodyBytes: number; bodyBudgetBytes: number; maxConcurrentBodyReads: number; maxExchanges: number; maxBodyStoreBytes: number; metadataRetentionDays: number; cdpMaxResourceBufferSize: number; cdpMaxTotalBufferSize: number; searchMaxBytesPerBody: number; searchMaxTotalBytes: number; redactExportsByDefault: boolean }
- DEFAULT_SETTINGS (maxBodyBytes 5 MiB, bodyBudgetBytes 64 MiB, maxConcurrentBodyReads 2, maxExchanges 50000, maxBodyStoreBytes 512 MiB, metadataRetentionDays 30, cdp buffers 10 MiB / 100 MiB, search 1 MiB / 64 MiB, redactExportsByDefault true; mime allowlist covers text/*, json, javascript, xml, form-urlencoded, graphql, multipart/form-data), mergeSettings(partial): Settings (validates/clamps), mimeAllowed(mime, list), SETTINGS_STORAGE_KEY = "settings".
src/shared/db.ts (idb)
- DB_NAME = "chromium-repeater", DB_VERSION = 1, typed DBSchema. Stores: exchanges (keyPath id; indexes by-startedAt, by-host, by-recording, by-tab, by-lastAccessed), bodies (keyPath id; indexes by-exchange, by-lastAccessed), recordings (keyPath id; index by-tab), repeaterTabs (keyPath id; index by-order), repeaterRuns (keyPath id; indexes by-tab, by-status), meta (keyPath key).
- openDb() with upgrade running an ordered migrations array keyed by version. Read helpers: getExchange, getBody, listExchangesPage({ beforeStartedAt?, limit }) (newest first), listRecordings, listRepeaterTabs, listRunsForTab. UI-owned writes only: putRepeaterTab, deleteRepeaterTab. (SW writer comes in M2.)
src/shared/messages.ts
- HISTORY_PORT = "history". SW->UI PortMessage union: { type: "exchange"; id; summary: ExchangeSummary }, { type: "exchanges-removed"; ids: string[] }, { type: "cleared" }, { type: "capture-state"; tabs: TabCaptureState[] }, { type: "repeater-run"; runId; tabId: string; status: RepeaterRunStatus }.
- interface TabCaptureState { tabId: number; mode: "cdp"|"webRequest"|"off"; recordingId?; since?: number; lastError?: string; canceledByUser?: boolean }
- Runtime request/response (chrome.runtime.sendMessage), failure { ok: false; error: string }: capture/start { tabId: number; mode?: 'cdp'|'webRequest' } (mode default 'cdp'); capture/stop {tabId}; capture/state {} -> { ok: true; tabs: TabCaptureState[] }; history/clear {}; repeater/send { tabId: string; raw: string; target: RepeaterTarget } -> { ok: true; runId: string }; settings/changed {}. Export RequestMap type and isRuntimeRequest(x) guard.

TESTS (must pass): parser round-trip incl. randomized (CRLF/LF/mixed, dup headers, binary body containing CRLFCRLF, empty body, absolute-form target, response without reason phrase); parse errors on garbage; requestUrl; scope (globs, ports, exclude wins, empty include); every lint code positive+negative; diffLines/diffBytes correctness and truncation on large inputs; redaction (headers, cookie names kept, URL query/userinfo, nested JSON, form body, redact:false passthrough); HAR stream concatenation JSON.parse-valid with HAR 1.2 required fields, base64 binary, redaction ON by default; settings merge/clamp; db open + indexes + migration with fake-indexeddb; no-chrome-in-core guard.

ACCEPTANCE: npm install, npm run build, npm test, npm run typecheck succeed in the worktree; .output/chrome-mv3/manifest.json has the permissions above and app.html exists. Add .gitignore (node_modules, .output, .wxt, graphify-out). Do not edit README.md or docs/. Do not commit. Report: job id, worktree path, changed files, short command outputs.

Never apply migrations to a remote database, never deploy, never read or write secrets; write migrations as files only.
