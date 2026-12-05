import assert from 'node:assert/strict';
import { test } from 'vitest';
import { autoRanges, clearMarkers, countPositions, insertMarkers, MARKER, parseMarked } from './markers';

const S = MARKER;

test('parseMarked strips markers and records baseline ranges in order', () => {
  const parsed = parseMarked(`GET /a?x=${S}1${S}&y=${S}2${S} HTTP/1.1`);
  assert.ok(parsed.ok);
  const { template, positions } = parsed.value;
  assert.equal(template, 'GET /a?x=1&y=2 HTTP/1.1');
  assert.equal(positions.length, 2);
  assert.deepEqual(positions[0], { start: template.indexOf('1'), end: template.indexOf('1') + 1, baseline: '1' });
  assert.equal(positions[1].baseline, '2');
  // The recorded offsets point at the baseline text inside the clean template.
  assert.equal(template.slice(positions[1].start, positions[1].end), '2');
});

test('parseMarked supports an empty position and rejects an unbalanced marker', () => {
  const empty = parseMarked(`a${S}${S}b`);
  assert.ok(empty.ok);
  assert.deepEqual(empty.value.positions[0], { start: 1, end: 1, baseline: '' });
  assert.equal(empty.value.template, 'ab');

  const bad = parseMarked(`a${S}b`);
  assert.ok(!bad.ok);
});

test('countPositions and clearMarkers', () => {
  assert.equal(countPositions(`${S}a${S}${S}b${S}`), 2);
  assert.equal(countPositions(`${S}a`), 0); // unbalanced
  assert.equal(clearMarkers(`x${S}y${S}z`), 'xyz');
});

test('insertMarkers wraps ranges and round-trips through parseMarked', () => {
  const clean = 'id=42&q=hi';
  const result = insertMarkers(clean, [
    { start: 3, end: 5 }, // "42"
    { start: 8, end: 10 }, // "hi"
  ]);
  assert.ok(result.ok);
  assert.equal(clearMarkers(markedString(result.value.template, result.value.positions)), clean);
  assert.deepEqual(result.value.positions.map(p => p.baseline), ['42', 'hi']);
});

test('insertMarkers normalizes reversed ranges and rejects overlap', () => {
  assert.ok(insertMarkers('abcd', [{ start: 3, end: 1 }]).ok);
  const overlap = insertMarkers('abcd', [{ start: 0, end: 2 }, { start: 1, end: 3 }]);
  assert.ok(!overlap.ok);
});

test('autoRanges finds query and single-line urlencoded body values', () => {
  const clean = 'POST /login?next=/home HTTP/1.1\r\nHost: x\r\n\r\nuser=admin&pass=pw';
  const ranges = autoRanges(clean);
  const values = ranges.map(r => clean.slice(r.start, r.end));
  assert.deepEqual(values, ['/home', 'admin', 'pw']);
});

// Re-insert markers from a template + positions so a round trip can be checked.
function markedString(template: string, positions: { start: number; end: number }[]): string {
  let out = '';
  let cursor = 0;
  for (const p of [...positions].sort((a, b) => a.start - b.start)) {
    out += template.slice(cursor, p.start) + MARKER + template.slice(p.start, p.end) + MARKER;
    cursor = p.end;
  }
  return out + template.slice(cursor);
}
