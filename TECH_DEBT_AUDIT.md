# Technical Debt & Security Audit

**Repository:** `chromium-repeater` (v0.1.0, Chromium MV3 extension, `main` + uncommitted vNext Timeline / Browser Context / Structure Inspector / WebSocket Journal changes)  
**Audit Date:** 2026-12-02  
**Verification Baseline:** `npm run typecheck` (exit `0`), `npm test` (`57` files, `561` tests passed, `0` skipped), `npm run build` (no chunk warning; `app-*.js` `154.54 kB`, Repeater and Settings load lazily as `RepeaterPanel-*.js` `349.63 kB` and `SettingsView-*.js` `9.37 kB`). Quick wins `TYPE-03`, `ERR-03`, `PERF-04`, `CONS-01`, `DOC-01` and the `JOURNAL_STORES` part of `ARCH-04` fixed on 2026-12-05.  
**Static Inventory:** `170` TS/TSX files (`113` production, `57` test), `0` import cycles, `0` commented-out code blocks (`>3` lines), `0` `@ts-ignore`/`@ts-expect-error`, `0` `TODO`/`FIXME` tags, `0` skipped tests, `0` real PII/secret hits, `EN`/`RU` i18n parity `0` missing keys.

---

## 1. Executive Summary

Overall codebase health is **Good (B)**: core parsing, linting, scope filtering, diffing, redaction, JWT operations, WebSocket CDP capture (`WebSocketCapture`), and bounded payload structure inspection (`inspectStructure`) remain cleanly structured with `0` import cycles, `0` type suppressions, and `0` runtime CVEs. On the security side, HAR export redaction was hardened in `src/core/export/har.ts:12:3`, and the new WebSocket/Structure/Context code introduces `0` Critical or High vulnerabilities.

The **worst remaining dimensions** are **Architectural Decay** (`HistoryView.tsx` grew to **1,093 LOC**, `cdp-correlator.ts` to **730 LOC**, `writer.ts` to **637 LOC**) and **Performance / Bundle Hygiene** (main UI bundle `chunks/app-*.js` crossed Vite's `500 kB` threshold at **509.99 kB**, and `writeWebSocketJournal` executes sequential IndexedDB `put`/`get`/`count` calls inside the shared `100 ms` write transaction). There are **5 Quick Wins (<30 min)** ready to address before committing.

---

## 2. Mental Model

`chromium-repeater` is a four-layer Manifest V3 extension: pure protocol/crypto/diff/redaction logic in `src/core/` (HTTP parser/serializer, transport linter, scope matcher, Myers diff, HAR/JSON redactors, Web Crypto JWT engine), shared IndexedDB v2 (`exchanges`, `bodies`, `recordings`, `repeaterTabs`, `repeaterRuns`, `meta`, `wsConnections`, `wsFrames`), settings, and runtime/port message schemas in `src/shared/`, an MV3 service worker in `src/background/` (CDP HTTP + `WebSocketCapture`, `webRequest` capture, batched `StorageWriter`, and `BrowserTransport` using `fetch` + per-send `declarativeNetRequest` session rules), and a React 19 UI in `src/ui/` backed by CodeMirror 6, `@tanstack/react-virtual`, and three Web Workers (`search.worker.ts`, `responseComparison.worker.ts`, and `structure.worker.ts`).

---

## 3. Findings Table

| ID | Category | File:Line:Col | Severity | Effort (Hours) | Description | Recommendation |
| --- | --- | --- | --- | --- | --- | --- |
| ARCH-01 | Architectural Decay | `src/ui/history/HistoryView.tsx:45:1` | High | 4.5 | Monolithic component grew again (`1,066 -> 1,093 LOC`), while `StorageWriter` (`src/background/storage/writer.ts:1:1`) grew to `637 LOC`, `ExchangeInspector.tsx:1:1` to `655 LOC`, and `cdp-correlator.ts:134:8` to `730 LOC`. | Extract `useHistoryPortStream`, `useHistorySearch`, `useHistoryExport`, and subview panels (`HistoryCompareBar`) out of `HistoryView.tsx`. |
| PERF-04 | Performance Hygiene `[Fixed]` | `src/ui/app/App.tsx:1:1` | Medium | 2.0 | Production Vite build now warns that `chunks/app-*.js` exceeds `500 kB` (`509.99 kB`; total `999.76 kB`) because History, Timeline, WebSocketPanel, Comparison, Repeater + CodeMirror 6, JWT, Render, and Settings are eagerly bundled. | Code-split `RepeaterPanel` (CodeMirror), `SettingsView`, `WebSocketPanel`, `HistoryTimeline`, and `HistoryComparison` via `React.lazy` + `<Suspense>`. |
| PERF-01 | Performance Hygiene | `src/background/storage/websocket.ts:38:3` | Medium | 2.5 | `writeWebSocketJournal` runs sequential `await put/get` loops (`:38:3`..`:44:3`) plus two `.count()` calls and cursor pruning scans (`:51:27`..`:65:3`) inside `StorageWriter`'s shared transaction on every flush (`100 ms`), while `writer.ts` batch writes also run sequentially. | Batch `connectionsStore.put` / `frameStore.get`/`put` via `Promise.all` inside transactions and throttle `.count()`/pruning sweeps. |
| TYPE-03 | Type & Contract Debt `[Fixed]` | `src/ui/history/structure.worker.ts:9:36` | Medium | 0.5 | Destructures `({ data })` directly and calls `inspectStructure(data.bytes, data.mime, data.truncated)` with no runtime payload guard (`bytes instanceof Uint8Array`) and no `try/catch` wrapper (same pattern previously fixed in `responseComparison.worker.ts`). | Validate `data` shape/types inside `try/catch` and return a structured error response or `console.error` on malformed payloads. |
| ERR-03 | Error & Observability `[Fixed]` | `src/ui/history/StructureView.tsx:16:7` | Medium | 0.5 | Silent `catch`, `4000 ms` timeout, and `worker.onerror` in `StructureView.tsx:16:7`, `:30:44`, `:32:22` plus 3 silent `.catch(...)` blocks in `WebSocketPanel.tsx:51:15`, `:97:15`, `:107:15` discard failure details with zero logging. | Log `[structure]` / `[websocket]` diagnostic errors with `console.error` and surface distinct error/timeout context where helpful. |
| TYPE-01 | Type & Contract Debt | `src/background/capture/cdp-correlator.ts:24:71` | Medium | 2.5 | `CdpEvent.params` and handler methods keep `25` explicit `any` escapes (`cdp-correlator.ts`, `cdp-source.ts`, and listener adapters). | Introduce narrowed CDP event parameter types and runtime property guards in `cdp-correlator.ts`. |
| ARCH-02 | Architectural Decay | `src/ui/repeater/RepeaterPanel.tsx:92:1` | Medium | 3.0 | Large container (`601 LOC`) mixes tab persistence, keyboard navigation, send execution, and JWT/raw switching alongside `JwtPanel.tsx:54:1` (`449 LOC`). | Extract `useRepeaterTabsPersistence` and split `JwtPanel` into `JwtClaimsEditor` + `JwtSignerBar`. |
| TEST-01 | Test Debt | `vitest.config.ts:4:36` | Medium | 4.0 | `57` files / `560` tests pass, but new UI/worker files (`WebSocketPanel.tsx`, `StructureView.tsx`, `structure.worker.ts`, `ExchangeContext.tsx`, `HistoryTimeline.tsx`, `HistoryComparison.tsx`, `responseComparison.worker.ts`, `HistoryView.tsx`) lack direct component/worker tests; `src/background/index.test.ts` runs in `3.25s`. | Add DOM/worker integration tests covering WebSocket UI paging, Structure worker bounds/errors, and History live comparison/timeline flows. |
| DEP-01 | Dependency & Config | `package.json:37:5` | Medium | 3.0 | Runtime production deps have `0` CVEs (`npm audit --omit=dev`), and `vitest` is `^5.1.2`, but `wxt@0.20.27` retains `9` transitive dev-only advisories (`3` critical, `4` high, `2` moderate). `wxt@0.21.5` enforces `noUncheckedIndexedAccess: true`. | Plan a dedicated `wxt@0.21.5+` migration PR alongside `noUncheckedIndexedAccess` narrowing. |
| PERF-02 | Performance Hygiene | `src/ui/history/StructureView.tsx:15:16` | Low | 1.5 | Both `StructureView.tsx:15:16` and `HistoryComparison.tsx:20:16` spawn and terminate a fresh module `Worker` on every selection/pair switch instead of reusing a persistent worker instance. | Reuse a single worker instance per panel lifecycle (`useRef`) and cancel obsolete requests by query id. |
| ERR-01 | Error & Observability | `src/background/repeater/service.ts:223:7` | Low | 1.0 | Raw `console.error`/`console.warn` calls appear across `20` sites (`src/background/`, `src/shared/db.ts:65:7`, `responseComparison.worker.ts`) without a unified logger helper. | Wrap worker/background diagnostics in a compact `swLog(scope, msg, err)` helper. |
| ARCH-04 | Architectural Decay `[Partially Fixed]` | `src/background/storage/websocket.ts:6:14` | Low | 0.5 | `22` unreferenced exports remain across `src/` including `JOURNAL_STORES` (`websocket.ts:6:14`) and `21` UI helpers (`ui/history/raw.ts:51:1`, `ui/history/store.ts:30:1`, `ui/repeater/model.ts:190:1`, etc.). | Remove `export` from internal-only constants/helpers across `websocket.ts` and `src/ui/`. |
| CONS-01 | Consistency Rot `[Fixed]` | `src/ui/history/WebSocketPanel.tsx:32:16` | Low | 1.0 | `saveMetadata` creates a detached `<a download>` and calls `.click()` without `document.body.appendChild`/`link.remove()` (inconsistent with `src/ui/history/export.ts:123:5`); `src/ui/styles/app.css:1:1` grew to `1,719 LOC`. | Align download helper with `export.ts` and split feature CSS partials if UI keeps growing. |
| DOC-01 | Documentation Drift `[Fixed]` | `README.md:69:1` | Low | 0.5 | Architecture section (`README.md:69:1`) mentions only 2 workers (omits `structure.worker.ts`) and does not mention IndexedDB v2 WebSocket stores (`wsConnections`, `wsFrames`). | Update `README.md` Architecture bullets to list `structure.worker.ts` and IndexedDB v2 stores. |
| SEC-01..05 | Security Hygiene `[Clean / Verified]` | `src/core/export/har.ts:12:3` | High | — | Prior 4 Render/JWT vulnerabilities + spec path leak fixed in `bdc0a70`; HAR body redaction strengthened (`har.ts:12:3` omits opaque/truncated/invalid bodies instead of leaking plaintext); `ExchangeContext.tsx:18:5` whitelists `Set-Cookie` attributes + redacts URLs; `websocket-capture.ts:60:7` enforces `wss?://`, `inScope`, `redactUrl`, `MAX_ACTIVE=128`, `MAX_FRAME_BYTES=32 KiB`; `messages.ts:67:12` validates `webSocketMode`. | Keep `structure.ts` (`128 KiB` cap) and `har.ts` strict redaction invariants covered by regression tests. |

---

## 4. Top 5 Priorities (Ranked by Impact / Effort)

1. **`TYPE-03` + `ERR-03` — Validate payload & log errors in `structure.worker.ts:9:36`, `StructureView.tsx:16:7`, `WebSocketPanel.tsx:51:15`:** Prevents uncaught worker exceptions on malformed inputs and eliminates silent error swallowing (~1.0h total).
2. **`PERF-04` — Split `chunks/app-*.js` (`509.99 kB`) with `React.lazy` in `App.tsx`:** Removes Vite's >500 kB chunk warning and speeds initial History load (~2.0h).
3. **`ARCH-01` — Split `HistoryView.tsx` (`1,093 LOC`) & `writer.ts` (`637 LOC`):** Reduces coupling in the two highest-churn orchestrators (~4.5h).
4. **`PERF-01` — Batch IndexedDB puts & throttle `.count()` sweeps in `websocket.ts:38:3`:** Cuts write-transaction lock time during busy WebSocket sessions (~2.5h).
5. **`DEP-01` — Migrate `wxt@0.20.27` -> `0.21.5+` with `noUncheckedIndexedAccess` fixes:** Eliminates all `9` remaining dev-only build advisories (~3.0h).

---

## 5. Quick Wins Checklist (< 30 Minutes Each)

- [x] `TYPE-03`: Add `try/catch` and `Uint8Array` runtime validation inside `src/ui/history/structure.worker.ts:9:36`.
- [x] `ERR-03`: Log diagnostic context in `StructureView.tsx:16:7`, `:30:44`, `:32:22` and `WebSocketPanel.tsx:51:15`, `:97:15`, `:107:15`.
- [x] `ARCH-04`: Remove unused `export` from `JOURNAL_STORES` (`src/background/storage/websocket.ts:6:14`).
- [x] `CONS-01`: Reuse a shared download helper or append/remove `link` in `WebSocketPanel.tsx:32:16` (`saveMetadata`), matching `export.ts:123:5`.
- [x] `DOC-01`: Mention `structure.worker.ts` and IndexedDB v2 (`wsConnections`, `wsFrames`) in `README.md:67:1`..`70:1`.

---

## 6. "Looks Bad But Is Fine"

1. **`new TextDecoder('windows-1252').decode(limited)` (`src/ui/history/structure.ts:167:32`):** Single-byte `windows-1252` decoding for `multipart/form-data` intentionally maps every byte `0x00–0xFF` 1:1 to a string index so reported `start`–`end` offsets remain exact byte offsets even around binary file uploads.
2. **Header value masking in comparison diffs (`src/ui/history/responseComparison.ts:31:1`):** `headersText` replaces values with `●` / `● ←` / `● →` rather than showing raw values, intentionally preventing `Cookie` / `Authorization` / `Set-Cookie` leakage in diff UI.
3. **`as unknown as chrome.declarativeNetRequest.Rule` (`src/background/repeater/dnr.ts:61:5`):** Intentional boundary cast keeping `dnr.ts` pure TypeScript testable in Node without mocking global Chrome enum objects.
4. **`this.chain = next.catch(() => undefined)` (`src/background/storage/writer.ts:250:22`):** Intentional queue isolation so one rejected IndexedDB flush rejects only its caller (`return next`) without poisoning future flushes.
5. **Unpaired `addEventListener` in Web Workers (`search.worker.ts:58:13`, `responseComparison.worker.ts:9:8`, `structure.worker.ts:9:8`):** Top-level worker listeners live for the dedicated worker's lifetime and are torn down externally via `worker.terminate()`.

---

## 7. Open Questions

1. **Pre-Commit Scope for vNext:** Should `TYPE-03`, `ERR-03`, and `PERF-04` (`React.lazy` splitting `app.js` below `500 kB`) be addressed before committing the new Timeline / Context / Structure / WebSocket features to `main`?
2. **`wxt@0.21.5` & `noUncheckedIndexedAccess` Policy:** Should legacy array/map indexing sites be narrowed when resolving `DEP-01` (recommended), or temporarily relaxed in `tsconfig.json`?
3. **Live Chrome 125+ Matrix:** Automated tests (`560`) mock Chrome APIs and `fake-indexeddb`; IndexedDB `v1 -> v2` migration, live `Network.webSocket*` frame capture, `StorageWriter` throughput under heavy WS streams, and DNR header overrides still need hands-on Chrome 125+ verification.
