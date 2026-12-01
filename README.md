# Chromium Repeater

Chromium Manifest V3 extension providing a Burp-style **HTTP History** and **Repeater** inside the browser.

**Authorized testing only.** Use this extension only against applications and systems you have explicit permission to test. All captured traffic, request tabs, and run history remain local in browser storage (`IndexedDB` and `chrome.storage`). The extension makes no outbound network calls except Repeater requests explicitly triggered by the user.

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
- `npm run zip` — package the extension archive via WXT
- `npm test` — run the Vitest suite
- `npm run typecheck` — run `wxt prepare && tsc --noEmit`
- `npm run echo-server` — start the local HTTP test fixture server on `http://127.0.0.1:8787` for manual browser checks (`/echo`, `/redirect`, `/etag`, `/gzip`, `/set-cookie`, `/slow?ms=`)

## Load Unpacked in Chrome

1. Run `npm run build` to generate `.output/chrome-mv3`.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the `.output/chrome-mv3` directory.
4. Click the extension toolbar icon to open the popup, then click **Open History** to launch the full workspace (`app.html`).

## Usage

- **Capture (Popup):** Choose **Record (debugger)** on the active tab for full CDP capture with bodies, **Record metadata only** (`webRequest`, prompts for `<all_urls>` host access) for metadata-only capture without bodies, or **Stop**. You can also add the active tab's host to scope directly from the popup.
- **Scope and Settings (`Settings` view):** Configure include/exclude scope rules (protocol, host glob, port, path prefix), body capture limits, MIME allowlist, retention/LRU caps, search byte limits, and default export redaction.
- **HTTP History (`History` view):** Inspect virtualized request/response rows, filter by scope/method/status/MIME/source/flags, run full-text or regex search (in a Web Worker with byte budgets), view bodies as **Raw / Pretty / Hex / Headers** (with masked secrets and per-field reveal), check active recording intervals, export filtered traffic to **HAR 1.2** or **JSON** (secrets redacted by default; bodies opt-in), or click **Send to Repeater**.
- **Repeater (`Repeater` view):** Manage multiple tabs, paste a raw HTTP request (with automatic target inference), inspect live lint errors/warnings before sending, click **Send** (requests optional host permission for the target origin), review response status/headers/body, inspect **Sent headers as reported by Chrome**, and compare two runs (line diff or byte-range summary).

## Permissions

Declared in `wxt.config.ts`:

- `debugger` — attach Chrome DevTools Protocol (`Network` + `Target`) to opted-in tabs to capture headers, decoded body sizes, and response/request bodies.
- `webRequest` — capture metadata-only traffic when selected, and observe `tabId: -1` events (`extraHeaders`) for the Repeater's own service-worker `fetch` calls.
- `declarativeNetRequest` — install and clean up temporary session rules so Repeater requests can override fetch-restricted headers (`Cookie`, `Origin`, `Referer`, `User-Agent`, etc.).
- `storage` — persist user settings (`chrome.storage.local`) and active capture state across restarts (`chrome.storage.session`).
- `unlimitedStorage` — store captured exchanges, bodies, and Repeater runs in IndexedDB without small default storage caps.
- `webNavigation` — detect popups opened from a tab being recorded via `chrome.debugger` and attach capture to the new tab.
- `tabs` — inspect the active tab from the popup, verify recovered tabs on startup, and open `app.html`.
- `optional_host_permissions: ["<all_urls>"]` — granted on demand only when enabling `webRequest` metadata-only capture or sending a Repeater request to a target origin.

## Architecture

- [`src/core/`](src/core/) — pure, Chrome-free TypeScript: lossless HTTP parser/serializer (`src/core/http/`), browser transport linter (`lint.ts`), scope matcher (`scope.ts`), Myers line/byte diff (`diff.ts`), and streaming HAR/JSON exporters with redaction (`src/core/export/`).
- [`src/shared/`](src/shared/) — shared types (`model.ts`), validated settings (`settings.ts`), IndexedDB schema and read helpers (`db.ts`), and typed runtime/port messaging contracts (`messages.ts`).
- [`src/background/`](src/background/) — MV3 service worker: capture sources (`CdpSource`, `WebRequestSource`), correlators, collector ownership registry, shared body-read budget, batched LRU/retention storage writer, restart recovery, and Repeater `BrowserTransport` (`src/background/repeater/`) using `fetch` plus temporary DNR session rules.
- [`src/ui/`](src/ui/) — React UI for `app.html` (`History`, `Repeater`, `Settings`), Web Worker search, CodeMirror 6 editors, TanStack Virtual grid, and popup.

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
