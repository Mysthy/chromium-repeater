# Technical Debt & Security Audit

**Repository:** `chromium-repeater` (v0.1.0, Chromium MV3 extension, local `main` + uncommitted vNext Response Comparison changes)  
**Audit Date:** 2026-12-02  
**Verification Baseline:** `npm run typecheck` (exit `0`), `npm test` (`53` files, `551` tests passed, `0` skipped), `npm run build` (`963.04 kB`, includes `assets/responseComparison.worker-*.js` `12.61 kB`), `npm run zip` (`293.26 kB`), `npm audit --omit=dev` (`0` vulnerabilities), `npm audit` (`9` dev-only advisories under `wxt@0.20.27`).  
**Static Inventory:** `157` TS/TSX files (`104` production, `53` test), `0` import cycles, `0` commented-out code blocks (`>3` lines), `0` `@ts-ignore`/`@ts-expect-error`, `0` `TODO`/`FIXME` tags, `0` skipped tests, `0` PII/secret hits across source and `docs/`.

---

## 1. Executive Summary

Overall codebase health is **Good (B+)**: core HTTP parsing, transport linting, scope filtering, Myers diffing, redaction, JWT operations, and the new History response comparison model remain cleanly decoupled inside Chrome-free modules (`src/core/**` and `responseComparison.ts`) with `0` import cycles, `0` lint/type suppressions, and `0` runtime dependency vulnerabilities. Following the security hardening in commit `bdc0a70` (`SEC-01`..`SEC-05`), no new Critical or High security vulnerabilities were introduced by the uncommitted HTTP History Response Comparison feature.

The **worst remaining dimension** is **Architectural Decay**, centered on `HistoryView.tsx` growing to **1,066 LOC** after embedding comparison pinning/UI controls inline, alongside **Type & Error Hygiene** gaps in the new `responseComparison.worker.ts` / `HistoryComparison.tsx` pair (`TYPE-02`, `ERR-02`) and legacy `any` escapes in CDP correlation (`TYPE-01`). There are **5 Quick Wins (<30 min)** available before committing the new comparison work.

---

## 2. Mental Model

`chromium-repeater` is a four-layer Manifest V3 extension: pure protocol/crypto/diff logic in `src/core/` (HTTP parser/serializer, transport linter, scope matcher, Myers diff, HAR/JSON redactors, Web Crypto JWT engine), shared IndexedDB/message/settings contracts in `src/shared/`, an MV3 service worker in `src/background/` (CDP & `webRequest` capture pipelines, `StorageWriter`, and `BrowserTransport` pairing `fetch` with per-send `declarativeNetRequest` session rules), and a React 19 UI in `src/ui/` powered by CodeMirror 6, `@tanstack/react-virtual`, and two dedicated Web Workers (`search.worker.ts` for bounded IndexedDB search and `responseComparison.worker.ts` for read-only pair comparison).

---

## 3. Findings Table

| ID | Category | File:Line:Col | Severity | Effort (Hours) | Description | Recommendation |
| --- | --- | --- | --- | --- | --- | --- |
| ARCH-01 | Architectural Decay | `src/ui/history/HistoryView.tsx:45:1` | High | 4.5 | Monolithic component grew from `1,016` to `1,066 LOC` (max nesting depth 7) after adding comparison state (`:54:9`), eviction sync (`:214:9`), and comparison controls (`:1023:9`) directly inside `HistoryView`. | Extract `useHistoryPortStream`, `useHistorySearch`, `useHistoryExport`, and `HistoryCompareBar` hooks/components. |
| ARCH-02 | Architectural Decay | `src/ui/repeater/RepeaterPanel.tsx:92:1` | Medium | 3.0 | Large container (`601 LOC`, `510 LOC` render body) mixes tab persistence, keyboard navigation, send lifecycle, and JWT/raw switching; `src/ui/repeater/JwtPanel.tsx:54:1` is also `449 LOC`. | Extract `useRepeaterTabsPersistence` and split `JwtPanel` into `JwtClaimsEditor` + `JwtSignerBar`. |
| ARCH-03 | Architectural Decay | `src/background/capture/cdp-correlator.ts:134:8` | Medium | 3.5 | Correlator spans `719 LOC` with complex redirect-hop and `ExtraInfo` pairing logic coupled inside one class. | Split helper parsers (`headersFromExtra`, `bytesFromEntries`) and redirect-chain synthesis into focused helper module(s). |
| ARCH-04 | Architectural Decay `[Partially Fixed]` | `src/ui/history/raw.ts:51:1` | Low | 0.5 | `6` unreferenced background exports (`cdp-correlator.ts:26:1` `MAIN_SESSION`, `headersFromObject` `:87:1`, `cdp-source.ts:13:1` `CDP_VERSION`, `dnr.ts:13:1` `DNR_REQUEST_METHODS`, `service.ts:18:1` `SEND_TIMEOUT_MS`, `writer.ts:18:1` `BODY_BYTES_META_KEY`) were internalized; `21` unreferenced UI helper exports remain across `src/ui/` (`ui/history/raw.ts:51:1` `isSensitiveHeader`, `ui/history/store.ts:30:1` `cursorOf`, `ui/repeater/model.ts:190:1` `validTargetPort`, etc.). | Prune remaining unused `export` keywords across `src/ui/` when refactoring those modules. |
| TYPE-01 | Type & Contract Debt | `src/background/capture/cdp-correlator.ts:24:71` | Medium | 2.5 | `CdpEvent.params` and handler methods use `25` explicit `any` escapes (`20` in `cdp-correlator.ts`, `4` in `cdp-source.ts:149:94`, plus event adapters in `webrequest-source.ts:86:46` and `listeners.ts:11:46`). | Introduce narrowed CDP event parameter types and runtime field guards in `cdp-correlator.ts`. |
| TYPE-02 | Type & Contract Debt `[Fixed]` | `src/ui/history/responseComparison.worker.ts:9:41` | Medium | — | Parameter destructuring `({ data: [leftId, rightId] })` ran before `try` without runtime tuple validation. | Fixed: added `parseComparisonPair` (`responseComparison.ts:128:1`) and validated `event.data` inside `try` before calling `readResponsePair`. |
| ERR-02 | Error & Observability `[Fixed]` | `src/ui/history/responseComparison.worker.ts:15:5` | Medium | — | Silent `catch` and error handlers discarded failure causes and timeout context. | Fixed: logged structured `[history-compare]` errors and included `reason` (`invalid-request`, `init-failed`, `timeout`, `worker-error`, or exception message) in `ResponseComparisonMessage`. |
| ERR-01 | Error & Observability | `src/background/repeater/service.ts:223:7` | Low | 1.0 | Raw `console.error`/`console.warn` calls appear at `15` sites across `src/background/` and `src/shared/db.ts:65:7` with inconsistent prefixes and formatting. | Wrap background diagnostics in a small `swLog(scope, msg, err)` helper. |
| TEST-01 | Test Debt | `vitest.config.ts:4:36` | Medium | 4.0 | Vitest runs `src/**/*.test.ts` (`53` files / `550` tests), leaving interactive DOM flows in `HistoryView.tsx:45:1`, `HistoryComparison.tsx:14:1`, `responseComparison.worker.ts:1:1`, `RepeaterPanel.tsx:92:1`, `SettingsView.tsx:51:1`, and `Popup.tsx:30:1` untested directly; 2 background suites exceed 1s (`index.test.ts` `3.00s`, `service.test.ts` `2.96s`). | Add DOM/worker integration tests for `HistoryComparison` + `responseComparison.worker.ts` and `Live / Paused` / `JWT` UI synchronization. |
| DEP-01 | Dependency & Config | `package.json:37:5` | Medium | 3.0 | Runtime production deps have `0` CVEs (`npm audit --omit=dev`), and `vitest` is current at `^5.1.2`, but `wxt@0.20.27` pins `9` transitive dev-only advisories (`3` critical, `4` high, `2` moderate in `adm-zip`, `shell-quote`, `tmp`, `uuid`, `web-ext-run`). Upgrading to `wxt@0.21.5` enables `noUncheckedIndexedAccess: true` in `.wxt/tsconfig.json`, failing `typecheck` across ~50 legacy indexing sites. | Plan a dedicated migration PR for `wxt@0.21.5+` and resolve the `noUncheckedIndexedAccess` sites cleanly. |
| PERF-01 | Performance Hygiene `[Partially Fixed]` | `src/background/storage/writer.ts:382:7` | Low | 1.0 | `streamEntriesFromDb` (`src/ui/history/export.ts:24:11`) was parallelized via `Promise.all`; sequential `await` inside loops remains when persisting batches in `writer.ts:382:7`..`400:5`. | Parallelize independent `bodies`/`exchanges` store `put` calls inside `StorageWriter` transactions via `Promise.all`. |
| PERF-02 | Performance Hygiene | `src/ui/history/HistoryComparison.tsx:20:16` | Low | 1.0 | Spawns and terminates a new module `Worker` on every pair open (forced remount at `HistoryView.tsx:1055:13`) and does not recompute if a pinned/compared in-flight exchange receives its response later via live port updates (`HistoryView.tsx:206:11`). | Reuse a single worker instance for repeated comparisons and bump a version counter when live `exchange` updates touch `baselineId` or `comparisonId`. |
| CONS-01 | Consistency Rot | `src/ui/styles/app.css:1:1` | Low | 1.5 | Monolithic CSS sheets (`app.css` `1,637 LOC`, `repeater.css` `960 LOC`) and `localStorage` fallback for theme (`src/ui/lib/theme.ts:16:16`) alongside `chrome.storage.local` for settings. | Split feature CSS partials if UI continues growing (`history-compare` vs grid/inspector). |
| DOC-01 | Documentation Drift `[Partially Fixed]` | `README.md:1:1` | Low | 0.5 | `README.md` now documents HTTP History Response Comparison (`docs/ARCHITECTURE_VNEXT.md:3:1`); public exported functions/classes remain at `21%` JSDoc coverage (`57` documented vs `216` undocumented). | Add JSDoc comments to core/shared public APIs incrementally. |
| SEC-01..05 | Security Hygiene `[Fixed in bdc0a70]` | `src/ui/repeater/renderModel.ts:100:17` | High | — | Prior 4 Render/JWT vulnerabilities (comment CSP bypass, `<meta http-equiv="refresh">` bypasses, `blob:` SVG origin, JWT CRLF/`$`-cookie injection) and path PII in `docs/specs/m1-spec.md` were fixed and verified (`bdc0a70`). Uncommitted Response Comparison code adds `0` XSS/eval/PII sinks (`headersText` masks values; bodies cap at `64 KiB` and run `redactBody`). | Keep `responseComparison.ts` preview cap (`64 KiB`) and `redactBody` invariant enforced in review. |

---

## 4. Top 5 Priorities (Ranked by Impact / Effort)

1. **`ARCH-01` — Split `HistoryView.tsx` (`1,066 LOC`) into focused hooks & subcomponents:** Stops continued growth of the highest-churn UI file (`4+` commits + uncommitted diff) (~4.5h).
2. **`TYPE-01` — Replace `25` `any` types in `cdp-correlator.ts:24:71` & `cdp-source.ts:149:94`:** Restores strict type safety over raw Chrome DevTools Protocol payloads (~2.5h).
3. **`DEP-01` — Migrate `wxt@0.20.27` -> `0.21.5+` with `noUncheckedIndexedAccess` fixes:** Eliminates all `9` remaining dev-only build advisories (~3.0h).
4. **`TEST-01` — Cover `HistoryComparison`, `responseComparison.worker.ts`, and `HistoryView` interactions:** Validates worker timeout/missing/abort paths and live-update state transitions (~4.0h).
5. **`ARCH-02` — Decompose `RepeaterPanel.tsx` (`601 LOC`) & `JwtPanel.tsx` (`449 LOC`):** Reduces component coupling and nesting depth (~3.0h).

---

## 5. Quick Wins Checklist (< 30 Minutes Each)

- [x] `TYPE-02`: Validate `[leftId, rightId]` tuple shape inside `try` via `parseComparisonPair` (`src/ui/history/responseComparison.worker.ts:11:18`).
- [x] `ERR-02`: Log diagnostic reason and populate `reason` in `responseComparison.worker.ts:20:5` and `HistoryComparison.tsx:21:14`..`:44:5`.
- [x] `DOC-01`: Document the **Response Comparison** workflow in `README.md` (`docs/ARCHITECTURE_VNEXT.md:3:1`).
- [x] `PERF-01`: Parallelize `requestBody` and `responseBody` fetches inside `streamEntriesFromDb` (`src/ui/history/export.ts:24:11`..`27:10`) using `Promise.all`.
- [x] `ARCH-04`: Strip unused `export` keywords from internal-only background symbols (`cdp-correlator.ts:26:1` `MAIN_SESSION` & `headersFromObject` `:87:1`, `cdp-source.ts:13:1` `CDP_VERSION`, `dnr.ts:13:1` `DNR_REQUEST_METHODS`, `service.ts:18:1` `SEND_TIMEOUT_MS`, `writer.ts:18:1` `BODY_BYTES_META_KEY`).

---

## 6. "Looks Bad But Is Fine"

1. **Header value masking in comparison diffs (`src/ui/history/responseComparison.ts:31:1`):** `headersText` replaces every compared header value with `●` (unchanged) or `● ←` / `● →` (changed) rather than displaying raw values, intentionally comparing full wire headers internally while guaranteeing zero leaked `Cookie` / `Authorization` / `Set-Cookie` secrets in diff output.
2. **`as unknown as chrome.declarativeNetRequest.Rule` (`src/background/repeater/dnr.ts:61:5`):** Intentional boundary cast keeping `dnr.ts` pure TypeScript testable in Node without mocking global `chrome.declarativeNetRequest` enum objects.
3. **`await sleep(20)` in loop (`src/background/repeater/service.ts:454:7`):** Bounded (`<= 500 ms` `WEBREQUEST_GRACE_MS`) cooperative wait for `webRequest.onHeadersReceived` + `onBeforeRedirect` because Fetch `redirect: 'manual'` (`opaqueredirect`) hides redirect headers.
4. **`this.chain = next.catch(() => undefined)` (`src/background/storage/writer.ts:190:5`):** Intentional queue isolation so one rejected IndexedDB flush rejects only its caller (`return next`) without poisoning future flushes.
5. **Unpaired `addEventListener` (`src/ui/search/search.worker.ts:58:13`, `src/ui/history/responseComparison.worker.ts:9:8`):** Top-level worker listeners live for the dedicated Web Worker's lifetime and are torn down externally via `worker.terminate()` (`HistoryView.tsx:155:27` and `HistoryComparison.tsx:28:14`).

---

## 7. Open Questions

1. **Uncommitted vNext Scope & Hardening:** Should `TYPE-02`, `ERR-02`, and `README.md` (`DOC-01`) updates be applied before committing the uncommitted **HTTP History Response Comparison** + `docs/portswigger-*` additions to `main`?
2. **`wxt@0.21.5` & `noUncheckedIndexedAccess` Policy:** When resolving `DEP-01`, should the ~50 legacy indexing checks be narrowed directly (recommended), or temporarily relaxed in `tsconfig.json`?
3. **Live Chrome 125+ Matrix:** Unit/integration tests mock `chrome.*` and `fetch`; the 10-item Chrome runtime checklist in [`README.md`](README.md#manual-verification-required-in-real-chrome) (SW keepalive during CDP capture, DNR `Cookie`/`Origin` override on `127.0.0.1:8787`, `webRequest` `<all_urls>` grant without SW restart) remains open for hands-on QA in Chrome 125+.
