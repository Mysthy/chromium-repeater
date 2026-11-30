import assert from 'node:assert/strict';
import { test } from 'vitest';
import { base64Decode, base64Encode, hexdump, isProbablyText, utf8Decode, utf8Encode } from './bytes';

test('byte codecs preserve UTF-8, leading BOM, padding and arbitrary binary', () => {
  const text = '\ufeffәріп 😀';
  assert.equal(utf8Decode(utf8Encode(text)), text);
  assert.equal(isProbablyText(utf8Encode(text)), true);
  for (const length of [0, 1, 2, 3, 256, 8192]) {
    const bytes = Uint8Array.from({ length }, (_, i) => i % 256);
    const encoded = base64Encode(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString('base64'));
    assert.deepEqual(base64Decode(encoded), bytes);
  }
  for (const bad of ['a===', 'abc', 'a=bc', 'ab?c']) assert.throws(() => base64Decode(bad));
  assert.equal(isProbablyText(Uint8Array.of(255)), false);
  assert.equal(isProbablyText(Uint8Array.of(0, 65)), false);
  assert.match(hexdump(Uint8Array.of(0, 65, 255), { width: 2 }), /00 41.*\|\.A\|\n00000002  ff/);
});
