# Raw-transport native host (§11) — developer reference ONLY

> **This is a scaffold, not a feature.** Raw-socket transport — HTTP request smuggling, raw HTTP/2, the
> single-packet (last-byte-sync) attack — is **impossible from inside a Chrome extension's sandbox**. It
> requires a **separate native-messaging host binary installed outside the Web Store**, which is a large,
> out-of-band deliverable that does **not** ship with this extension. The reference host here opens **no
> sockets** and performs **no real transport**: it only demonstrates the wire framing and echoes a canned
> stub response so the extension's bridge and decode path can be exercised end to end.

## What lives here

| File | Purpose |
| --- | --- |
| `host.mjs` | Minimal Node reference host. Implements Chrome's native-messaging stdio framing and returns a stub `raw-result`. Developer-only; never shipped in the extension zip. |
| `com.chromium_repeater.raw_host.json.sample` | Sample native-messaging host manifest. Copy, fill in the absolute path and your extension ID, then install. |

## The wire protocol

Two layers:

1. **Framing (this host, Chrome's native messaging):** each message is a **4-byte little-endian unsigned
   length prefix** followed by exactly that many bytes of **UTF-8 JSON**. Messages flow both ways over the
   host process's stdin/stdout. `host.mjs` reads length-prefixed frames off stdin and writes length-prefixed
   frames to stdout.
2. **Messages (defined in `src/core/rawtransport/protocol.ts`, the pure module):**
   - Extension → host: `RawSendRequest` — `{ v, type: "raw-send", id, host, port, tls, rawBase64, timeoutMs, connectTimeoutMs?, http2?, singlePacket? }`. `rawBase64` is base64 of the exact request bytes.
   - Host → extension: `RawSendResponse` — `{ v, type: "raw-result", id, ok, rawBase64?, timing?, error? }`.

Run a quick self-check of the framing + stub without Chrome:

```sh
node tools/native-host/host.mjs --selftest
```

## Install (Chrome / Chromium, developer machine)

1. **Load the extension unpacked** (`npm run dev` or load the built `.output` dir) and copy its **extension ID**
   from `chrome://extensions`.
2. **Edit the manifest:** copy `com.chromium_repeater.raw_host.json.sample` to
   `com.chromium_repeater.raw_host.json`, set `path` to the **absolute** path of `host.mjs` (on Windows, a
   `.bat`/`.cmd` wrapper that runs `node host.mjs` is usually required because Chrome executes `path` directly),
   and replace the `allowed_origins` entry with `chrome-extension://<your-extension-id>/`.
3. **Register the manifest** in Chrome's native-messaging-hosts directory for your OS:
   - **macOS:** `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.chromium_repeater.raw_host.json`
   - **Linux:** `~/.config/google-chrome/NativeMessagingHosts/com.chromium_repeater.raw_host.json`
   - **Windows:** create registry key `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.chromium_repeater.raw_host` whose default value is the absolute path to the `.json` manifest.
4. **Add the `nativeMessaging` permission** to the extension manifest. It is intentionally **omitted** from
   `wxt.config.ts` so the shipped build requests no native-messaging capability. Add it only in a local build
   while developing against this host.
5. **Enable the feature flag** in the extension: Settings → Experimental → "Enable raw transport". Open the
   **Raw Transport** tab and press **Re-check**; it should report that a native host responded.

## Reminder

Nothing here smuggles anything. A host that performs real raw transport must be written, reviewed, signed, and
distributed separately from the Web Store extension, with its own threat model and user consent. This directory
exists so the extension side (protocol + bridge + UI) can be built and tested offline.
