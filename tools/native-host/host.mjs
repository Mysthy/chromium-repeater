#!/usr/bin/env node
/**
 * DEVELOPER REFERENCE native-messaging host for the §11 raw-transport scaffold — NOT a real transport.
 *
 * This file is a reference, not a product. It demonstrates Chrome's native-messaging stdio framing (a 4-byte
 * little-endian length prefix followed by that many bytes of UTF-8 JSON) and answers each `raw-send` with a
 * canned stub `raw-result`. It opens NO sockets and performs NO HTTP request smuggling, raw HTTP/2, or
 * single-packet attack. A production host that actually puts bytes on a wire is a separate, out-of-store
 * deliverable and is intentionally not implemented here.
 *
 * Install and run: see README.md in this directory. Run standalone for a quick self-check:
 *   node tools/native-host/host.mjs --selftest
 */

const PROTOCOL_VERSION = 1;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024; // refuse absurd length prefixes

/** Encode a JS value as one native-messaging frame (4-byte LE length + UTF-8 JSON). */
function encodeFrame(value) {
  const json = Buffer.from(JSON.stringify(value), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

/** Build the stub response for a validated raw-send request. */
function stubResult(request) {
  // A reference host echoes a fixed, obviously-fake HTTP/1.1 response so the extension's decode path can be
  // exercised end to end. A real host would connect to request.host:request.port and return the true bytes.
  const body = `chromium-repeater reference native host\n`
    + `scaffold stub — no bytes were sent to ${request.host}:${request.port}\n`;
  const raw = `HTTP/1.1 200 OK\r\n`
    + `content-type: text/plain\r\n`
    + `x-raw-host: reference-stub\r\n`
    + `content-length: ${Buffer.byteLength(body)}\r\n`
    + `\r\n${body}`;
  return {
    v: PROTOCOL_VERSION,
    type: 'raw-result',
    id: request.id,
    ok: true,
    rawBase64: Buffer.from(raw, 'utf8').toString('base64'),
    timing: { ttfbMs: 0, totalMs: 0 },
  };
}

/** Validate just enough of an incoming message to answer it; reject anything else. */
function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.v !== PROTOCOL_VERSION || msg.type !== 'raw-send' || typeof msg.id !== 'string') {
    return {
      v: PROTOCOL_VERSION,
      type: 'raw-result',
      id: (msg && typeof msg.id === 'string') ? msg.id : 'unknown',
      ok: false,
      error: 'Unsupported or malformed request for the reference host.',
    };
  }
  return stubResult(msg);
}

function runStdioLoop() {
  let buffer = Buffer.alloc(0);
  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    // Drain as many complete frames as are buffered.
    for (;;) {
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (length > MAX_MESSAGE_BYTES) {
        // Can't trust the stream anymore; exit so Chrome tears the port down.
        process.exit(1);
      }
      if (buffer.length < 4 + length) return;
      const json = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(json.toString('utf8'));
      } catch {
        message = null;
      }
      process.stdout.write(encodeFrame(handleMessage(message)));
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

function selfTest() {
  const request = { v: PROTOCOL_VERSION, type: 'raw-send', id: 't1', host: 'example.com', port: 443, tls: true, rawBase64: 'AAAA', timeoutMs: 1000 };
  const frame = encodeFrame(handleMessage(request));
  const length = frame.readUInt32LE(0);
  const result = JSON.parse(frame.subarray(4, 4 + length).toString('utf8'));
  const decoded = Buffer.from(result.rawBase64, 'base64').toString('utf8');
  if (result.type !== 'raw-result' || result.id !== 't1' || !result.ok || !decoded.startsWith('HTTP/1.1 200')) {
    console.error('self-test FAILED', result);
    process.exit(1);
  }
  console.error('self-test OK: framed stub raw-result round-trips');
}

if (process.argv.includes('--selftest')) {
  selfTest();
} else {
  runStdioLoop();
}
