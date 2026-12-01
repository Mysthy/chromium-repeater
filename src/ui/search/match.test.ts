import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { utf8Encode } from '../../core/bytes';
import { exchange } from '../../test/exchange';
import { compileMatcher, matchBytes, matchExchangeMetadata, matchText, MAX_SEARCH_PATTERN_LENGTH } from './match';

describe('compileMatcher & matchText', () => {
  test('matches case-insensitive substring by default and supports case-sensitive mode', () => {
    const compiled = compileMatcher({ pattern: 'Bearer' });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    assert.equal(matchText('authorization: bearer abc123', compiled.matcher), true);
    assert.equal(matchText('authorization: basic abc123', compiled.matcher), false);

    const sensitive = compileMatcher({ pattern: 'Bearer', caseSensitive: true });
    assert.equal(sensitive.ok, true);
    if (!sensitive.ok) return;
    assert.equal(matchText('bearer abc', sensitive.matcher), false);
    assert.equal(matchText('Bearer abc', sensitive.matcher), true);
  });

  test('supports regex mode and rejects invalid or empty patterns', () => {
    const empty = compileMatcher({ pattern: '' });
    assert.equal(empty.ok, false);

    const invalid = compileMatcher({ pattern: '[unclosed', regex: true });
    assert.equal(invalid.ok, false);

    const regex = compileMatcher({ pattern: 'user[_-]id=\\d+', regex: true });
    assert.equal(regex.ok, true);
    if (!regex.ok) return;
    assert.equal(matchText('QUERY USER_ID=42', regex.matcher), true);
    assert.equal(matchText('user_id=abc', regex.matcher), false);

    const tooLong = compileMatcher({ pattern: 'a'.repeat(MAX_SEARCH_PATTERN_LENGTH + 1), regex: true });
    assert.equal(tooLong.ok, false);
    const tooLongSubstr = compileMatcher({ pattern: 'a'.repeat(MAX_SEARCH_PATTERN_LENGTH + 1), regex: false });
    assert.equal(tooLongSubstr.ok, false);
  });
});

describe('matchBytes', () => {
  test('matches across chunk boundaries including multi-byte UTF-8 characters', () => {
    const payload = utf8Encode('prefix-секретToken-suffix');
    const compiled = compileMatcher({ pattern: 'секретtoken' });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    // Tiny chunk size intentionally splits both UTF-8 bytes and needle across chunks.
    const res = matchBytes(payload, compiled.matcher, { chunkBytes: 3 });
    assert.equal(res.matched, true);
    assert.equal(res.canceled, false);
    assert.equal(res.truncated, false);
  });

  test('matches regex across chunk boundaries', () => {
    const payload = utf8Encode('0123456789token=XYZ987abcdef');
    const compiled = compileMatcher({ pattern: 'token=[a-z]+\\d+', regex: true });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    const res = matchBytes(payload, compiled.matcher, { chunkBytes: 5, overlapChars: 32 });
    assert.equal(res.matched, true);
    assert.equal(res.canceled, false);
  });

  test('respects maxBytes limit and reports truncation', () => {
    const payload = utf8Encode('aaaaabbbbbcccccSECRET');
    const compiled = compileMatcher({ pattern: 'SECRET' });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    const limited = matchBytes(payload, compiled.matcher, { maxBytes: 10, chunkBytes: 4 });
    assert.equal(limited.matched, false);
    assert.equal(limited.scannedBytes, 10);
    assert.equal(limited.truncated, true);
    assert.equal(limited.canceled, false);

    const full = matchBytes(payload, compiled.matcher, { maxBytes: 100, chunkBytes: 4 });
    assert.equal(full.matched, true);
    assert.equal(full.truncated, false);
  });

  test('aborts cleanly when isCanceled returns true between chunks', () => {
    const payload = utf8Encode('x'.repeat(200) + 'NEEDLE');
    const compiled = compileMatcher({ pattern: 'NEEDLE' });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    let checks = 0;
    const res = matchBytes(payload, compiled.matcher, {
      chunkBytes: 16,
      isCanceled: () => ++checks > 3,
    });
    assert.equal(res.canceled, true);
    assert.equal(res.matched, false);
    assert.equal(res.scannedBytes, 48);
  });
});

describe('matchExchangeMetadata', () => {
  test('matches URL, request headers, response headers, and error text', () => {
    const ex = exchange({
      url: 'https://shop.test/checkout?coupon=SAVE20',
      requestHeaders: [{ name: 'X-Trace', value: 'trace-9981' }],
      responseHeaders: [{ name: 'Set-Cookie', value: 'sid=opaque-val' }],
      error: 'net::ERR_TIMED_OUT',
    });

    for (const term of ['save20', 'trace-9981', 'opaque-val', 'timed_out']) {
      const c = compileMatcher({ pattern: term });
      assert.equal(c.ok, true);
      if (c.ok) assert.equal(matchExchangeMetadata(ex, c.matcher), true);
    }

    const miss = compileMatcher({ pattern: 'not-present-anywhere' });
    assert.equal(miss.ok, true);
    if (miss.ok) assert.equal(matchExchangeMetadata(ex, miss.matcher), false);
  });
});
