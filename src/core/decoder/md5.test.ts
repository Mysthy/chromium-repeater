import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'vitest';
import { utf8Encode } from '../bytes';
import { md5 } from './md5';

const hex = (bytes: Uint8Array): string => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

test('md5 matches the RFC 1321 test vectors', () => {
  const vectors: Record<string, string> = {
    '': 'd41d8cd98f00b204e9800998ecf8427e',
    'a': '0cc175b9c0f1b6a831c399e269772661',
    'abc': '900150983cd24fb0d6963f7d28e17f72',
    'message digest': 'f96b697d7cb7938d525a2f31aaf161d0',
    'abcdefghijklmnopqrstuvwxyz': 'c3fcd3d76192e4007dfb496cca67e13b',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789': 'd174ab98d277d9f5a5611c2c9f419d9f',
  };
  for (const [input, expected] of Object.entries(vectors)) {
    assert.equal(hex(md5(utf8Encode(input))), expected, input);
  }
});

test('md5 handles block boundaries and binary input like Node crypto', () => {
  for (const length of [55, 56, 57, 63, 64, 65, 128, 1000]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 37) % 256);
    const expected = createHash('md5').update(bytes).digest('hex');
    assert.equal(hex(md5(bytes)), expected, `length ${length}`);
  }
});
