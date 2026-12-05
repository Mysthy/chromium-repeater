# Chromium Repeater

Chromium Manifest V3 extension providing a Burp Suite-style **HTTP History** and **Repeater** inside the browser, styled with an Apple Human Interface Guidelines x Burp Workbench UI (Dark & Light themes, English & Russian).

**Authorized testing only.** Use this extension only against applications and systems you have explicit permission to test. All captured traffic, request tabs, and run history remain local in browser storage (`IndexedDB` and `chrome.storage`). The extension makes no outbound network calls except Repeater requests explicitly triggered by the user (and optional user-toggled external assets inside the sandboxed Render preview).

## Features

- **HTTP History (Live Streaming, Capture Picker & Response Comparison):** Virtualized request/response table with real-time streaming (`50 ms` UI batching, `Live / Paused` toggle with buffered queue, `Follow newest` + `↑ N new` jump pill, `1.4 s` fresh-row highlight), direct web-tab capture picker (`chrome.debugger`), method/status/MIME/scope/source filtering, full-text & regex search inside a bounded Web Worker, **Raw / Pretty / Hex / Headers** inspector with secret masking & per-field reveal, pin-and-compare **Response Comparison** (read-only IndexedDB snapshot pair inside a dedicated Web Worker with masked header diffs and redacted structured body diffs), and **HAR 1.2 / JSON** export (redacted by default).
- **Timeline and browser context:** Open **Timeline** in History for observed durations, redirect chains and capture gaps. Select an exchange to inspect its frame, initiator, cache and response policy headers. The **Structure** tab shows field names, types and offsets in JSON, URL-encoded forms and multipart. It preserves duplicate fields and marks partial results.
- **WebSocket journal:** Before recording a tab, choose metadata or contents in the WebSocket capture mode. Open **WebSockets** in History to inspect connections, frame direction, size and capture status. The journal pages by frame sequence and exports the current page as metadata-only JSON.
- **Repeater (`Raw` + `JWT` + `Response` + `Render` + `Compare`):** Multi-tab raw HTTP editor (`CodeMirror 6`), automatic scheme/host/port inference, live browser-transport linter, `Send` via service-worker `fetch` + temporary per-send `declarativeNetRequest` session rules, **Sent headers** (`webRequest`), **Myers line/byte Diff**, **Sandboxed Render** preview (HTML in `sandbox=""` iframe with offline strict CSP by default + raster images + opaque-origin SVG preview), and built-in **JSON Web Token (JWT)** inspector/editor/signer (`HS256`/`HS384`/`HS512`, `alg: none` variants, keep-signature, quick `iat`/`exp` claims, and in-place / header / cookie injection).
- **UI, Themes & Localization:** Burp Dark & Apple Light themes, `Auto / EN / RU` language selector in Settings + quick `EN | RU` and theme toggles in both the workspace and popup.

## Security Model

- All runtime and port messages to the service worker validate sender extension origin (`isOwnSender`) and message schemas (`isRuntimeRequest`).
- Repeater **Render** isolates HTML responses in `<iframe sandbox="" referrerPolicy="no-referrer">` with a leading `<meta http-equiv="Content-Security-Policy">` (`default-src 'none'; base-uri 'none'; form-action 'none'; ...`) injected before comments/body tags, strips `http-equiv="refresh"`, renders SVG via opaque-origin `data:image/svg+xml;base64,...`, and disables external network loads by default.
- Exported HAR/JSON and History headers redact sensitive headers (`Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, CSRF tokens), credentials in URLs, and sensitive JSON/form keys by default.
- When body export and redaction are both enabled, complete JSON objects, arrays and URL-encoded forms can include masked values. Opaque, invalid or truncated bodies use metadata. WebSocket page exports contain connection and frame metadata with no message contents or URLs.
- See [`TECH_DEBT_AUDIT.md`](TECH_DEBT_AUDIT.md) for the full 9-dimension security and technical debt audit.

## Requirements

- Node.js 24+ and npm 11+ (tested with Node 24 and npm 12)
- Google Chrome or Chromium 125+ (`minimum_chrome_version: "125"`)

## Install, Build, and Test

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Available npm scripts:

- `npm run build` — build the production MV3 extension into `.output/chrome-mv3`
- `npm run dev` — start WXT in development mode
- `npm run zip` — package the extension archive via WXT into `.output/chromium-repeater-0.1.0-chrome.zip`
- `npm test` — run the Vitest suite
- `npm run typecheck` — run `wxt prepare && tsc --noEmit`
- `npm run echo-server` — start the local HTTP test fixture server on `http://127.0.0.1:8787` for manual browser checks (`/echo`, `/redirect`, `/etag`, `/gzip`, `/set-cookie`, `/slow?ms=`)

## Load Unpacked in Chrome

1. Run `npm run build` to generate `.output/chrome-mv3`.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the `.output/chrome-mv3` directory.
4. Click the extension toolbar icon to open the popup, or switch directly between tabs in the **History** toolbar and launch `app.html`.

## Permissions

Declared in `wxt.config.ts`:

- `debugger` — attach Chrome DevTools Protocol (`Network` + `Target`) to opted-in tabs to capture headers, decoded body sizes, and response/request bodies.
- `webRequest` — capture metadata-only traffic when selected, and observe `tabId: -1` events (`extraHeaders`) for the Repeater's own service-worker `fetch` calls.
- `declarativeNetRequest` — install and clean up temporary session rules so Repeater requests can override fetch-restricted headers (`Cookie`, `Origin`, `Referer`, `User-Agent`, etc.).
- `storage` — persist user settings (`chrome.storage.local`) and active capture state across restarts (`chrome.storage.session`).
- `unlimitedStorage` — store captured exchanges, bodies, and Repeater runs in IndexedDB without small default storage caps.
- `webNavigation` — detect popups opened from a tab being recorded via `chrome.debugger` and attach capture to the new tab.
- `tabs` — inspect web tabs in the popup and History live-capture picker, verify recovered tabs on startup, and open `app.html`.
- `optional_host_permissions: ["<all_urls>"]` — granted on demand only when enabling `webRequest` metadata-only capture or sending a Repeater request to a target origin.

## Architecture

- [`src/core/`](src/core/) — pure, Chrome-free TypeScript: lossless HTTP parser/serializer (`src/core/http/`), browser transport linter (`lint.ts`), scope matcher (`scope.ts`), Myers line/byte diff (`diff.ts`), Web Crypto JWT parser/signer/injector (`jwt.ts`), and streaming HAR/JSON exporters with redaction (`src/core/export/`).
- [`src/shared/`](src/shared/) — shared types (`model.ts`, `websocket.ts`), validated settings (`settings.ts`), IndexedDB schema v2 and read helpers (`db.ts`; v2 adds the `wsConnections` and `wsFrames` stores for the WebSocket journal), and typed runtime/port messaging contracts (`messages.ts`).
- [`src/background/`](src/background/) — MV3 service worker: capture sources (`CdpSource`, `WebRequestSource`), WebSocket frame capture (`WebSocketCapture`), correlators, collector ownership registry, shared body-read budget, batched LRU/retention storage writer, restart recovery, and Repeater `BrowserTransport` (`src/background/repeater/`) using `fetch` plus temporary DNR session rules.
- [`src/ui/`](src/ui/) — React UI for `app.html` (`History`, `Repeater`, `Render`, `JWT`, `Settings`), Web Workers for search, response comparison and body structure (`src/ui/search/`, `src/ui/history/responseComparison.worker.ts`, `src/ui/history/structure.worker.ts`), CodeMirror 6 editors, TanStack Virtual grid, localization (`src/ui/i18n/`), themes (`src/ui/styles/`), and popup.

Further design details: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and milestone specs in [`docs/specs/`](docs/specs/).

## Known Limitations

- **Redirect (`opaqueredirect`) response bodies are unavailable:** `fetch` runs with `redirect: "manual"`, so Fetch redirect statuses (`301`, `302`, `303`, `307`, `308`) return an `opaqueredirect`. Status and response headers are recovered from `webRequest` when available, and the body is marked unavailable (non-redirect `3xx` responses such as `304` or `300` are not `opaqueredirect`).
- **Headers are "as reported by Chrome":** Headers shown in History and Repeater come from `webRequest` / CDP, not raw socket bytes. Chrome may still add or rewrite browser-managed headers (`sec-*`, `accept-encoding`, conditional/cache headers).
- **No byte-exact wire transport in v1:** `BrowserTransport` validates and blocks unsupported requests with an explanation rather than silently dropping headers: `Host` must match the target authority, transport-managed headers (`Content-Length`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `Upgrade`, `TE`, `Trailer`, `Expect`, `Proxy-*`, `HTTP2-Settings`) cannot be arbitrarily overridden, `GET`/`HEAD` bodies are blocked, and `TRACE`/`TRACK`/`CONNECT` or custom methods requiring DNR overrides are blocked.
- **HTTP/2 negotiation:** Chrome negotiates HTTP/2 automatically when supported by the target server.
- **Debugger infobar:** Recording with `chrome.debugger` displays Chrome's *"is debugging this browser"* banner. Dismissing it (`canceled_by_user`) stops recording on that tab and never re-attaches automatically.
- **Page service workers and shared workers:** Requests initiated directly by page service workers or shared workers are not captured (worker targets are not auto-attached for privacy), though page requests answered by a service worker are still observed.
- **Metadata-only mode and body caps:** `webRequest` capture never stores bodies. CDP capture stores bodies only when in scope (by default), on the MIME allowlist, and within `maxBodyBytes` and the global `BodyBudget`.
- **Service-worker restarts:** Restarts insert visible `capture-gap` rows in History. Any Repeater run that was `pending` before a restart transitions to `outcome-unknown` and is never auto-retried.
- **Temporary DNR rule scope (residual risk):** While a Repeater send is in flight, its temporary session rule matches non-tab (`tabId: -1`) requests with the same method, URL, and resource type whose `initiatorDomains` matches the extension ID hostname (note that Chromium's `initiatorDomains` matches the hostname and subdomains across schemes).
- **Platform and scope:** Chromium-only (Firefox is not supported yet). Native raw-socket transport and Intercept/pause-and-edit are planned for later milestones.

## Manual Verification Required in Real Chrome

Unit and integration tests mock `chrome.*` APIs and `fetch`. Before relying on a release build in day-to-day testing, verify these behaviors manually against a live Chrome 125+ instance (using `npm run echo-server` for local checks):

1. Service-worker lifetime while `chrome.debugger` is attached during idle periods.
2. Temporary DNR session rules overriding `Cookie`, `Origin`, `Referer`, and `User-Agent` on service-worker `fetch` against `http://127.0.0.1:8787/echo`, confirming no `chrome-extension://` `Origin` header leaks when `Origin` is omitted.
3. `webRequest` `tabId: -1` listeners with `extraHeaders` capturing final request/response headers and `Set-Cookie` for Repeater sends (including `/redirect` and `/set-cookie`).
4. Starting `webRequest` metadata-only capture immediately after granting `<all_urls>` optional host permission without restarting the service worker.
5. `Network.getResponseBody` behavior on evicted resource buffers, SSE/streaming responses, service-worker-fulfilled responses, and cache hits (`/etag`, `/gzip`).
6. CDP `ExtraInfo` event pairing across multi-hop redirect chains and `304`/`200` revalidation.
7. Popup window capture via `webNavigation.onCreatedNavigationTarget`.
8. `canceled_by_user` debugger detach state surviving service-worker restarts without re-attaching.
9. Flattened child targets (OOPIFs, dedicated workers) on Chrome 125+.
10. Memory usage and UI responsiveness with ~20 tabs actively recording.

## License

[MIT](LICENSE)
