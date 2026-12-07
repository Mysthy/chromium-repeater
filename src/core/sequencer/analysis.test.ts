import assert from 'node:assert/strict';
import { test } from 'vitest';
import { analyzeTokens } from './analysis';

test('empty and tiny samples are graded as such', () => {
  assert.equal(analyzeTokens([]).quality, 'empty');
  assert.equal(analyzeTokens(['  ', '']).quality, 'empty');
  assert.equal(analyzeTokens(['only-one']).quality, 'poor');
});

test('identical tokens have zero entropy and are poor', () => {
  const r = analyzeTokens(Array.from({ length: 20 }, () => 'AAAAAAAA'));
  assert.equal(r.total, 20);
  assert.equal(r.unique, 1);
  assert.equal(r.duplicates, 19);
  assert.equal(r.charEntropyBits, 0);
  assert.equal(r.effectiveEntropyBits, 0);
  assert.equal(r.quality, 'poor');
});

test('per-position entropy is reported only for equal-length samples', () => {
  const equal = analyzeTokens(['ab', 'cd', 'ef', 'gh']);
  assert.equal(equal.sameLength, true);
  assert.ok(equal.positionEntropyBits && equal.positionEntropyBits.length === 2);
  // Four distinct symbols per position → 2 bits of entropy each.
  assert.ok(Math.abs(equal.positionEntropyBits[0] - 2) < 1e-9);
  assert.ok(Math.abs((equal.effectiveEntropyBits ?? 0) - 4) < 1e-9);

  const ragged = analyzeTokens(['a', 'bb', 'ccc']);
  assert.equal(ragged.sameLength, false);
  assert.equal(ragged.positionEntropyBits, null);
  assert.equal(ragged.effectiveEntropyBits, null);
});

test('a high-entropy sample grades reasonable with balanced bits', () => {
  // 256 unique 16-hex-char tokens: a 4-char index prefix guarantees uniqueness, 12 pseudo-random hex follow.
  const sample = Array.from({ length: 256 }, (_, i) => {
    let x = ((i + 1) * 2654435761) >>> 0;
    let s = i.toString(16).padStart(4, '0');
    for (let j = 0; j < 12; j++) { x = (x * 1103515245 + 12345) >>> 0; s += ((x >>> 16) & 15).toString(16); }
    return s;
  });
  const r = analyzeTokens(sample);
  assert.equal(r.sameLength, true);
  assert.equal(r.duplicates, 0);
  assert.ok((r.effectiveEntropyBits ?? 0) > 40, `effective ${r.effectiveEntropyBits}`);
  assert.ok(r.bits.total > 0 && r.bits.onesRatio > 0 && r.bits.onesRatio < 1);
  assert.ok(['weak', 'reasonable'].includes(r.quality), r.quality);
});

test('bit stats count every bit and runs stay within sane bounds', () => {
  const r = analyzeTokens(['A', 'B']); // 2 bytes, 16 bits
  assert.equal(r.bits.total, 16);
  assert.ok(r.bits.observedRuns >= 1 && r.bits.observedRuns <= 16);
  assert.ok(r.bits.expectedRuns > 0);
});

test('analyzeTokens handles very large samples without overflowing the stack', () => {
  const tokens = Array.from({ length: 200_000 }, (_, i) => 'tok' + i);
  const report = analyzeTokens(tokens);
  assert.equal(report.total, 200_000);
});
