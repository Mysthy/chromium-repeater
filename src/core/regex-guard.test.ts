import assert from 'node:assert/strict';
import { test } from 'vitest';
import { guardedRegex, unsafeRegexReason } from './regex-guard';

test('refuses classic catastrophic-backtracking shapes', () => {
  for (const p of [String.raw`(a+)+$`, String.raw`(a*)*b`, String.raw`(?:\w+\s?)+$`, String.raw`((ab)*)+`,
    String.raw`(a{1,10})+`, String.raw`(\d+)*x`, String.raw`(a)\1+`]) {
    assert.ok(unsafeRegexReason(p), p);
    assert.equal(guardedRegex(p), null, p);
  }
});

test('accepts ordinary patterns', () => {
  for (const p of [String.raw`token=([A-Za-z0-9]+)`, String.raw`^Bearer \S+$`, String.raw`(foo|bar)+`,
    String.raw`[(+*)]+`, String.raw`a{2}`, String.raw`(ab)?c+`, String.raw`ORA-\d{5}`]) {
    assert.equal(unsafeRegexReason(p), null, p);
    assert.ok(guardedRegex(p), p);
  }
});

test('refuses over-long patterns and still rejects invalid syntax', () => {
  assert.ok(unsafeRegexReason('a'.repeat(2000)));
  assert.equal(guardedRegex('(unclosed'), null);
});
