import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  encodeFrame, framePreview, isValidWsUrl, MAX_WS_FRAME_BYTES, parseHex, toHex, WS_PREVIEW_CHARS,
} from './frame';

test('isValidWsUrl accepts ws/wss and rejects everything else', () => {
  assert.equal(isValidWsUrl('ws://example.com/socket'), true);
  assert.equal(isValidWsUrl('wss://example.com:8443/s'), true);
  assert.equal(isValidWsUrl('https://example.com'), false);
  assert.equal(isValidWsUrl('example.com'), false);
  assert.equal(isValidWsUrl('not a url'), false);
});

test('parseHex round-trips with toHex and rejects bad input', () => {
  assert.deepEqual([...parseHex('48656c6c6f')!], [0x48, 0x65, 0x6c, 0x6c, 0x6f]);
  assert.deepEqual([...parseHex('48 65\n6c')!], [0x48, 0x65, 0x6c]);
  assert.deepEqual([...parseHex('')!], []);
  assert.equal(parseHex('abc'), null); // odd length
  assert.equal(parseHex('zz'), null); // non-hex
  assert.equal(toHex(new Uint8Array([0x00, 0xff, 0x0a])), '00ff0a');
  assert.equal(toHex(new Uint8Array([0x01, 0x02, 0x03]), 2), '0102');
});

test('encodeFrame: text is UTF-8, binary is hex', () => {
  const text = encodeFrame('text', 'héllo');
  assert.equal(text.ok, true);
  assert.deepEqual([...(text as { bytes: Uint8Array }).bytes], [...new TextEncoder().encode('héllo')]);

  const bin = encodeFrame('binary', 'deadbeef');
  assert.equal(bin.ok, true);
  assert.deepEqual([...(bin as { bytes: Uint8Array }).bytes], [0xde, 0xad, 0xbe, 0xef]);
});

test('encodeFrame rejects bad hex and oversized frames', () => {
  assert.deepEqual(encodeFrame('binary', 'xyz'), { ok: false, error: 'hex' });
  const huge = 'a'.repeat(MAX_WS_FRAME_BYTES + 1);
  assert.deepEqual(encodeFrame('text', huge), { ok: false, error: 'too-large' });
});

test('framePreview renders text and binary and truncates', () => {
  assert.equal(framePreview('text', new TextEncoder().encode('hi')), 'hi');
  assert.equal(framePreview('binary', new Uint8Array([0xab, 0xcd])), 'abcd');
  const long = framePreview('text', new TextEncoder().encode('a'.repeat(WS_PREVIEW_CHARS + 50)));
  assert.equal(long.length, WS_PREVIEW_CHARS);
});
