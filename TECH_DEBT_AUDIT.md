# Technical Debt & Security Audit

**Repository:** `chromium-repeater` (v0.1.0, Chromium MV3 extension)  
**Audit Date:** 2026-12-02  
**Verification Baseline (post-fix):** `npm run typecheck` (exit 0), `npm test` (52 files, 544 tests passing, 0 skipped), `npm run build` (`942.81 kB`), `npm audit --omit=dev` (`0` vulnerabilities).

---

## 1. Executive Summary

Overall codebase health is **Good (B+)**: core HTTP parsing, linting, scope matching, Myers diffing, redaction, and JWT logic are cleanly isolated inside Chrome-free modules (`src/core/**` and `src/shared/**`) with `0` import cycles, `0` empty `catch` blocks, `0` `TODO`/`FIXME` tags, and strict runtime message origin/schema validation (`isOwnSender`, `isRuntimeRequest`). During the pre-publication security pass, **4 concrete security vulnerabilities** (`SEC-01`..`SEC-04`) plus **2 privacy/documentation drift items** (`SEC-05`, `DOC-01`) were identified and resolved immediately.

The **worst remaining dimension** is **Architectural Decay / UI Component Size** (`HistoryView.tsx` at 1,016 LOC and `RepeaterPanel.tsx` at 601 LOC), followed by **Dev-Dependency Hygiene** (9 transitive advisories under `wxt@0.20.27`, none affecting the runtime extension bundle). There are **4 Quick Wins (<30 min)** available for future cleanup commits.

---

## 2. Mental Model

`chromium-repeater` is a four-layer Manifest V3 extension: pure protocol/crypto logic in `src/core/` (HTTP parser/serializer, transport linter, scope matcher, Myers diff, HAR/JSON redactors, Web Crypto JWT engine), shared IndexedDB/message/settings schemas in `src/shared/`, an MV3 service worker in `src/background/` (CDP & `webRequest` capture pipelines, `StorageWriter`, and `BrowserTransport` combining `fetch` + temporary per-send `declarativeNetRequest` session rules), and a React 19 UI in `src/ui/` using CodeMirror 6, `@tanstack/react-virtual`, and a streaming Search Web Worker.

---

## 3. Findings Table

| ID | Category | File:Line:Col | Severity | Effort (Hours) | Description | Recommendation |
| --- | --- | --- | --- | --- | --- | --- |
| SEC-01 | Security Hygiene `[Fixed]` | `src/ui/repeater/renderModel.ts:132:17` | High | 1.0 | `buildSandboxHtml` searched for `<head>` via regex, allowing `<!--<head>-->` comments or `<title><head></title>` to trap the injected offline CSP inside a comment/rawtext element. | Fixed: prepend `<head><meta http-equiv="Content-Security-Policy" ...>` directly after optional `<!doctype>` before any comment or body content, and enforce `base-uri 'none'; form-action 'none';`. |
| SEC-02 | Security Hygiene `[Fixed]` | `src/ui/repeater/renderModel.ts:100:17` | High | 1.0 | `neutralizeMetaRefresh` regex missed whitespace-prefixed values (`" refresh"`), HTML entities (`&#x72;efresh`), `>` inside attributes, and `<meta/http-equiv=...>`, letting untrusted HTML redirect a sandboxed iframe. | Fixed: replaced regex with an $O(N)$ quote-aware `<meta` tag scanner rewriting every `http-equiv` attribute inside `<meta ...>` to `data-blocked-equiv`. |
| SEC-03 | Security Hygiene `[Fixed]` | `src/ui/repeater/RenderView.tsx:24:1` | Medium | 1.0 | `ImagePreview` created `blob:chrome-extension://...` URLs for all `image/*` MIME types including `image/svg+xml`, exposing scriptable SVG documents on the extension origin if opened in a new tab. | Fixed: whitelisted safe raster MIMEs (`SAFE_RASTER_IMAGE_MIMES` at `renderModel.ts:8:14`) for `Blob` URLs, rendered `image/svg+xml` via opaque-origin `data:image/svg+xml;base64,...`, and enforced `RENDER_MAX_BYTES`. |
| SEC-04 | Security Hygiene `[Fixed]` | `src/core/jwt.ts:236:17` | Medium | 1.0 | `injectJwtIntoRequest` and `replaceJwtSpan` (`jwt.ts:225:17`) lacked CRLF/`\0` validation on token strings, `alg === 'keep'` (`jwt.ts:179:7`) skipped signature token checks, `$` in cookie names triggered replacement patterns (`jwt.ts:263:20`), and the secret field lacked `autoComplete="off"` (`JwtPanel.tsx:351:17`). | Fixed: validated `SAFE_JWT_TOKEN_RE` / `TOKEN_RE` / no `\r\n\0`, used a replacer function for cookies, and added `autoComplete="off" spellCheck={false}` to `JwtPanel.tsx:351:17`. |
| SEC-05 | Security Hygiene `[Fixed]` | `docs/specs/m1-spec.md:2:7` | Medium | 0.25 | Local workstation path and author email existed in milestone spec / git history prior to publication. | Fixed: scrubbed path from `docs/specs/m1-spec.md` across `main` history and rewrote author/committer metadata to GitHub noreply identity. |
| DEP-01 | Dependency & Config | `package.json:37:5` | Medium | 3.0 | `npm audit --omit=dev` reports **0** vulnerabilities in runtime dependencies, and `vitest` was upgraded to `^5.1.2` + `esbuild` patched. Remaining **9** dev-only advisories (3 critical, 4 high, 2 moderate in `adm-zip`, `shell-quote`, `tmp`, `uuid`, `web-ext-run`, etc.) require `wxt@0.21.5`, whose `.wxt/tsconfig.json` turns on `noUncheckedIndexedAccess: true` (~50 legacy indexing type errors). | Schedule dedicated migration to `wxt@0.21.5+` and address `noUncheckedIndexedAccess` across background/UI helpers and tests. |
| ARCH-01 | Architectural Decay | `src/ui/history/HistoryView.tsx:44:1` | High | 4.0 | God component (`1,016 LOC`, nesting depth 7) mixes IndexedDB port streaming, fresh-row timers, Web Worker lifecycle, export state, and layout rendering. | Extract `useHistoryPortStream`, `useHistorySearch`, and `useHistoryExport` custom hooks. |
| ARCH-02 | Architectural Decay | `src/ui/repeater/RepeaterPanel.tsx:92:1` | Medium | 3.0 | Large container (`601 LOC`) handles tab persistence, keyboard navigation, send execution, JWT/raw mode switching, and split-pane layout; `JwtPanel.tsx:54:1` is also `449 LOC` (`JwtPanel` render function `380 LOC`). | Extract `useRepeaterTabsPersistence` hook and split `JwtPanel` into `JwtClaimsEditor` and `JwtSignerBar`. |
| ARCH-03 | Architectural Decay | `src/background/capture/cdp-correlator.ts:134:8` | Medium | 3.5 | Correlator file is `719 LOC` with deep redirect-chain and `ExtraInfo` pairing state inside one class. | Split helper parsers (`headersFromExtra`, `bytesFromEntries`) and redirect-chain synthesis into focused helper module(s). |
| TYPE-01 | Type & Contract Debt | `src/background/capture/cdp-correlator.ts:24:1` | Medium | 2.5 | `CdpEvent.params` and 16 event handlers use explicit `any` (`20` instances in `cdp-correlator.ts`, `4` in `cdp-source.ts:149:94`), bypassing TypeScript checks on malformed CDP payloads. | Replace `any` with narrowed interfaces + runtime property guards in `cdp-correlator.ts`. |
| TEST-01 | Test Debt | `vitest.config.ts:4:36` | Medium | 4.0 | Vitest include pattern covers `src/**/*.test.ts` (`52` test files / `544` tests), leaving interactive DOM behavior of major UI containers (`HistoryView.tsx:44:1`, `RepeaterPanel.tsx:92:1`, `SettingsView.tsx:51:1`, `Popup.tsx:30:1`) and `CaptureManager` (`capture-manager.ts:42:1`, tested via `index.test.ts`) without isolated tests. | Add `@testing-library/react` / DOM unit tests (or `.test.ts` harness suites) for interactive UI state machines and direct `CaptureManager` edge cases. |
| PERF-01 | Performance Hygiene | `src/background/storage/writer.ts:382:7` | Low | 1.5 | Sequential `await` inside `for` loops when writing bodies/exchanges (`writer.ts:382:7`..`400:5`) and reading export entries (`src/ui/history/export.ts:25:30`). | Batch IndexedDB reads/writes with `Promise.all` inside the transaction window (`writer.ts` and `streamEntriesFromDb`). |
| ERR-01 | Error & Observability | `src/background/repeater/service.ts:223:7` | Low | 1.0 | Service worker logs failures via raw `console.error`/`console.warn` (`15` call sites across `src/background/` and `src/shared/db.ts:65:7`) with unstructured error text. | Introduce a tiny structured `swLog(scope, msg, err)` helper to unify log formatting and optional ring-buffer diagnostics. |
| CONS-01 | Consistency Rot | `src/background/index.ts:1:1` | Low | 0.5 | Code comments and `docs/` mix Russian architectural notes with English JSDoc and inline comments, while stylesheet files `app.css` (`1,614 LOC`) and `repeater.css` (`960 LOC`) grew without partials. | Standardize technical docs/comments in English and split component CSS partials if further UI features are added. |
| DOC-01 | Documentation Drift `[Fixed]` | `README.md:1:1` | Low | 0.5 | `README.md` predated EN/RU localization, Apple x Burp themes, live tab capture picker, sandboxed Render tab, and JWT workbench. | Fixed: updated `README.md` with accurate feature docs, security model summary, and `LICENSE` (MIT). |

---

## 4. Top 5 Priorities (by Impact / Effort)

1. **`ARCH-01` — Split `HistoryView.tsx` (`1,016 LOC`) into hooks:** Eliminates the main high-churn bottleneck (`4` recent commits) without touching background capture invariants.
2. **`TYPE-01` — Type CDP payloads in `cdp-correlator.ts` (`24:1`):** Removes `24` `any` escapes on external browser debugger events with low regression risk.
3. **`DEP-01` — Migrate `wxt` `0.20.27` -> `0.21.5+`:** Resolves all `9` remaining dev-only build advisories once existing arrays/maps pass `noUncheckedIndexedAccess`.
4. **`TEST-01` — Add UI interaction tests for `HistoryView` / `RepeaterPanel`:** Protects `Live / Paused`, `Follow newest`, and `JWT` <-> `CodeMirror` synchronization from regressions.
5. **`ARCH-02` — Decompose `RepeaterPanel.tsx` & `JwtPanel.tsx`:** Reduces component coupling and keeps files under ~300 LOC.

---

## 5. Quick Wins Checklist (< 30 Minutes Each)

- [ ] `ERR-01`: Wrap the `15` `console.error`/`console.warn` calls in `src/background/**` behind a 15-line structured logger helper.
- [ ] `PERF-01`: Parallelize `requestBody` and `responseBody` fetches in `src/ui/history/export.ts:24-29` using `Promise.all`.
- [ ] `CONS-01`: Deduplicate repeated `try { ... } catch { /* ignore */ }` detach/command wrappers in `src/background/capture/cdp-source.ts:107:53` & `193:81` with an `ignoreError` helper.
- [ ] `ARCH-03`: Delete unused test-only or internal exports flagged during static analysis if not part of public module contracts (e.g., `src/background/capture/cdp-source.ts:13:14` `CDP_VERSION`).

---

## 6. "Looks Bad But Is Fine"

1. **`as unknown as chrome.declarativeNetRequest.Rule` (`src/background/repeater/dnr.ts:61:5`):** Intentional architectural boundary so `dnr.ts` stays pure TypeScript testable in Node without mocking global `chrome.declarativeNetRequest.RuleActionType` enums.
2. **`await sleep(20)` in loop (`src/background/repeater/service.ts:454:7`):** Bounded (`<= 500 ms` `WEBREQUEST_GRACE_MS`) cooperative poll waiting for `webRequest.onHeadersReceived` + `onBeforeRedirect` after an `opaqueredirect` `fetch` where Fetch intentionally hides redirect headers.
3. **`this.chain = next.catch(() => undefined)` (`src/background/storage/writer.ts:190:5`):** Intentional promise-queue isolation so one rejected IndexedDB flush rejects only its caller (`return next`) without poisoning subsequent queued flushes.
4. **Unpaired `addEventListener` (`src/ui/search/search.worker.ts:58:13`):** Dedicated Web Worker top-level `message` listener lives for the worker's entire lifetime and is torn down cleanly by `worker.terminate()` on unmount (`src/ui/history/HistoryView.tsx:152:26`).

---

## 7. Open Questions

1. **Live Chrome 125+ Matrix:** Automated tests mock `chrome.*` and `fetch`; the 10-item Chrome runtime checklist in [`README.md`](README.md#manual-verification-required-in-real-chrome) (SW keepalive during CDP capture, DNR `Cookie`/`Origin` override on `127.0.0.1:8787`, `webRequest` `<all_urls>` grant without SW restart) still requires hands-on QA in Chrome 125+.
2. **Typed `noUncheckedIndexedAccess` Adoption:** Should `wxt@0.21.5` adoption proceed alongside fixing the ~50 strict indexing checks in source and tests, or should `"noUncheckedIndexedAccess": false` be set temporarily in `tsconfig.json`? (Recommended: fix the indexing sites cleanly.)
