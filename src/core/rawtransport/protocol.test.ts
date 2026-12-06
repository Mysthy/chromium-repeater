import assert from 'node:assert/strict';
import { test } from 'vitest';
import { base64Encode } from '../bytes';
import {
  base64ByteLength, decodeRawResponse, encodeRawRequest, isBase64, isValidPort, isValidRawHost,
  isValidRawSendRequest, isValidRawSendResponse, MAX_RAW_REQUEST_BYTES, MAX_TIMEOUT_MS, RAW_PROTOCOL_VERSION,
  type RawSendResponse,
} from './protocol';

test('isValidRawHost accepts hostnames and bracketed IPv6, rejects junk', () => {
  assert.equal(isValidRawHost('example.com'), true);
  assert.equal(isValidRawHost('a.b.c-d_e'), true);
  assert.equal(isValidRawHost('[::1]'), true);
  assert.equal(isValidRawHost('[2001:db8::1]'), true);
  assert.equal(isValidRawHost('example.com:443'), false); // port in host
  assert.equal(isValidRawHost('user@example.com'), false);
  assert.equal(isValidRawHost('example.com/path'), false);
  assert.equal(isValidRawHost('ex ample.com'), false);
  assert.equal(isValidRawHost('exa%2fmple'), false);
  assert.equal(isValidRawHost(''), false);
  assert.equal(isValidRawHost('a'.repeat(256)), false);
  assert.equal(isValidRawHost(123), false);
});

test('isValidPort enforces 1..65535 integers', () => {
  assert.equal(isValidPort(1), true);
  assert.equal(isValidPort(443), true);
  assert.equal(isValidPort(65535), true);
  assert.equal(isValidPort(0), false);
  assert.equal(isValidPort(65536), false);
  assert.equal(isValidPort(443.5), false);
  assert.equal(isValidPort('443'), false);
});

test('isBase64 and base64ByteLength agree with the real encoder', () => {
  const bytes = new Uint8Array([0, 1, 2, 3, 4, 250]);
  const b64 = base64Encode(bytes);
  assert.equal(isBase64(b64), true);
  assert.equal(base64ByteLength(b64), bytes.length);
  assert.equal(base64ByteLength(''), 0);
  assert.equal(isBase64('not base64!'), false);
  assert.equal(isBase64('abc'), false); // length not a multiple of 4
});

test('encodeRawRequest builds a valid message and round-trips through the validator', () => {
  const bytes = new TextEncoder().encode('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
  const msg = encodeRawRequest({ id: 'req-1', host: 'example.com', port: 443, tls: true, bytes, timeoutMs: 5000 });
  assert.equal(msg.v, RAW_PROTOCOL_VERSION);
  assert.equal(msg.type, 'raw-send');
  assert.equal(msg.id, 'req-1');
  assert.equal(msg.tls, true);
  assert.equal(isValidRawSendRequest(msg), true);
  assert.equal(base64ByteLength(msg.rawBase64), bytes.length);
});

test('encodeRawRequest carries optional/experimental flags and clamps the timeout', () => {
  const bytes = new Uint8Array([1]);
  const msg = encodeRawRequest({
    id: 'r', host: 'h.test', port: 80, tls: false, bytes,
    timeoutMs: MAX_TIMEOUT_MS * 10, connectTimeoutMs: 2000, http2: true, singlePacket: true,
  });
  assert.equal(msg.timeoutMs, MAX_TIMEOUT_MS);
  assert.equal(msg.connectTimeoutMs, 2000);
  assert.equal(msg.http2, true);
  assert.equal(msg.singlePacket, true);
});

test('encodeRawRequest rejects bad host, port, empty and oversize payloads', () => {
  const ok = new Uint8Array([1]);
  assert.throws(() => encodeRawRequest({ id: 'r', host: 'bad host', port: 80, tls: false, bytes: ok, timeoutMs: 1 }));
  assert.throws(() => encodeRawRequest({ id: 'r', host: 'h.test', port: 0, tls: false, bytes: ok, timeoutMs: 1 }));
  assert.throws(() => encodeRawRequest({ id: 'r', host: 'h.test', port: 80, tls: false, bytes: new Uint8Array(0), timeoutMs: 1 }));
  assert.throws(() => encodeRawRequest({ id: '', host: 'h.test', port: 80, tls: false, bytes: ok, timeoutMs: 1 }));
  assert.throws(() => encodeRawRequest({
    id: 'r', host: 'h.test', port: 80, tls: false, bytes: new Uint8Array(MAX_RAW_REQUEST_BYTES + 1), timeoutMs: 1,
  }));
});

test('isValidRawSendRequest rejects structurally broken messages', () => {
  const good = encodeRawRequest({ id: 'r', host: 'h.test', port: 80, tls: false, bytes: new Uint8Array([1]), timeoutMs: 10 });
  assert.equal(isValidRawSendRequest({ ...good, v: 999 }), false);
  assert.equal(isValidRawSendRequest({ ...good, type: 'nope' }), false);
  assert.equal(isValidRawSendRequest({ ...good, host: 'bad/host' }), false);
  assert.equal(isValidRawSendRequest({ ...good, port: 70000 }), false);
  assert.equal(isValidRawSendRequest({ ...good, rawBase64: 'not!b64' }), false);
  assert.equal(isValidRawSendRequest({ ...good, rawBase64: '' }), false); // empty = 0 bytes
  assert.equal(isValidRawSendRequest({ ...good, timeoutMs: 0 }), false);
  assert.equal(isValidRawSendRequest({ ...good, http2: 'yes' }), false);
  assert.equal(isValidRawSendRequest(null), false);
});

test('decodeRawResponse validates and returns the raw bytes and timing', () => {
  const payload = new TextEncoder().encode('HTTP/1.1 200 OK\r\n\r\n');
  const resp: RawSendResponse = {
    v: RAW_PROTOCOL_VERSION, type: 'raw-result', id: 'req-1', ok: true,
    rawBase64: base64Encode(payload), timing: { ttfbMs: 12, totalMs: 20 },
  };
  assert.equal(isValidRawSendResponse(resp), true);
  const decoded = decodeRawResponse(resp);
  assert.equal(decoded.id, 'req-1');
  assert.deepEqual([...decoded.bytes], [...payload]);
  assert.deepEqual(decoded.timing, { ttfbMs: 12, totalMs: 20 });
});

test('decodeRawResponse throws on failure results and malformed input', () => {
  assert.throws(
    () => decodeRawResponse({ v: RAW_PROTOCOL_VERSION, type: 'raw-result', id: 'x', ok: false, error: 'connect refused' }),
    /connect refused/,
  );
  assert.throws(() => decodeRawResponse({ v: RAW_PROTOCOL_VERSION, type: 'raw-result', id: 'x', ok: true }));
  assert.throws(() => decodeRawResponse({ junk: true }));
  assert.throws(() => decodeRawResponse({ v: 2, type: 'raw-result', id: 'x', ok: true, rawBase64: '' }));
});
