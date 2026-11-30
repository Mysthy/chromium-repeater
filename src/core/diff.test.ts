import assert from 'node:assert/strict';
import { test } from 'vitest';
import { diffBytes, diffLines } from './diff';

test('line edits reconstruct both inputs, preserve terminators and use zero-based offsets', () => {
  for (const [a, b] of [['', ''], ['', 'b'], ['a\nb\rc\r\n', 'a\nnew\nc\r\n'], ['a', 'a\n'],
    ['a\nb\nc\nd\nb\na\n', 'b\nc\na\nb\na\n'], ['1\n2\n3\n4\n5', '6\n2\n1\n4\n3']]) {
    const { ops, truncated } = diffLines(a, b);
    assert.equal(truncated, false);
    assert.equal(ops.filter(op => op.type !== 'insert').flatMap(op => op.lines).join(''), a);
    assert.equal(ops.filter(op => op.type !== 'delete').flatMap(op => op.lines).join(''), b);
    let ai = 0, bi = 0;
    for (const op of ops) {
      assert.equal(op.aStart, ai);
      assert.equal(op.bStart, bi);
      if (op.type !== 'insert') ai += op.lines.length;
      if (op.type !== 'delete') bi += op.lines.length;
    }
  }
  assert.deepEqual(diffLines('a\nb\nc\n', 'b\nc\na\n').ops.map(o => [o.type, o.lines.length]),
    [['delete', 1], ['equal', 2], ['insert', 1]]);
  const result = diffLines('x\n'.repeat(21000), 'x\n'.repeat(22000));
  assert.equal(result.truncated, true);
  assert.equal(result.ops[0].lines.length, 20000);
});
test('byte ranges cover substitutions, shifted tails and bounded inputs', () => {
  const bytes = Uint8Array.of(1, 2, 3);
  const longer = Uint8Array.of(1, 4, 2, 3);
  assert.deepEqual(diffBytes(bytes, longer).ranges.map(r => r.type), ['equal', 'insert', 'equal']);
  assert.deepEqual(diffBytes(longer, bytes).ranges[1], { type: 'delete', aStart: 1, aEnd: 2, bStart: 1, bEnd: 1 });
  assert.deepEqual(diffBytes(bytes, Uint8Array.of(1, 9, 3)).ranges[1], { type: 'changed', aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 });
  assert.deepEqual(diffBytes(bytes, bytes, { maxBytes: 1 }), {
    ranges: [{ type: 'equal', aStart: 0, aEnd: 1, bStart: 0, bEnd: 1 }], truncated: true, coarse: false,
  });
  assert.equal(diffBytes(new Uint8Array(1048577), new Uint8Array()).truncated, true);
});

function lcsLength(a: string[], b: string[]): number {
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      table[i][j] = a[i - 1] === b[j - 1] ? table[i - 1][j - 1] + 1 : Math.max(table[i - 1][j], table[i][j - 1]);
    }
  }
  return table[a.length][b.length];
}
function checkOps(a: string, b: string, result: ReturnType<typeof diffLines>) {
  const { ops } = result;
  assert.equal(ops.filter(op => op.type !== 'insert').flatMap(op => op.lines).join(''), a);
  assert.equal(ops.filter(op => op.type !== 'delete').flatMap(op => op.lines).join(''), b);
  let ai = 0, bi = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    assert.equal(op.aStart, ai);
    assert.equal(op.bStart, bi);
    assert.ok(op.lines.length > 0);
    if (i > 0) assert.notEqual(ops[i - 1].type, op.type);
    if (op.type !== 'insert') ai += op.lines.length;
    if (op.type !== 'delete') bi += op.lines.length;
  }
}
const equalLines = (result: ReturnType<typeof diffLines>) =>
  result.ops.filter(op => op.type === 'equal').reduce((sum, op) => sum + op.lines.length, 0);

test('diffLines is optimal (matches brute-force LCS) on randomized small inputs', () => {
  let seed = 7;
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 8; };
  for (let n = 0; n < 4000; n++) {
    const alphabet = 1 + (next() % 4);
    const make = () => Array.from({ length: next() % 13 }, () => String.fromCharCode(97 + (next() % alphabet)) + '\n');
    const a = make(), b = make();
    const result = diffLines(a.join(''), b.join(''));
    assert.equal(result.coarse, false);
    checkOps(a.join(''), b.join(''), result);
    assert.equal(equalLines(result), lcsLength(a, b), JSON.stringify([a, b]));
  }
});
test('diffLines is optimal on larger random inputs too', () => {
  let seed = 4242;
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 8; };
  for (let n = 0; n < 60; n++) {
    const make = () => Array.from({ length: 40 + (next() % 60) }, () => String(next() % 12) + '\n');
    const a = make(), b = make();
    const result = diffLines(a.join(''), b.join(''));
    checkOps(a.join(''), b.join(''), result);
    assert.equal(equalLines(result), lcsLength(a, b));
  }
});
test('diffLines stays fast on 20k lines with 1% edits', () => {
  let seed = 99;
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 8; };
  const a = Array.from({ length: 20000 }, (_, i) => 'line ' + i + '\n');
  const b = a.slice();
  for (let i = 0; i < 200; i++) {
    const at = next() % b.length;
    const kind = i % 3;
    if (kind === 0) b[at] = 'changed ' + i + '\n';
    else if (kind === 1) b.splice(at, 1);
    else b.splice(at, 0, 'inserted ' + i + '\n');
  }
  const left = a.join(''), right = b.join('');
  const start = performance.now();
  const result = diffLines(left, right);
  const elapsed = performance.now() - start;
  console.info('diffLines 20k lines / 1% edits: ' + elapsed.toFixed(1) + ' ms');
  assert.ok(elapsed < 300, 'took ' + elapsed + ' ms');
  assert.equal(result.coarse, false);
  checkOps(left, right, result);
  // 200 edits (a substitution counts as delete + insert) bound the optimal edit distance.
  assert.ok(a.length + b.length - 2 * equalLines(result) <= 400);
});
test('diffLines falls back to a coarse (still valid) diff when the cost budget is exhausted', () => {
  const a = Array.from({ length: 6000 }, (_, i) => 'a' + i + '\n').join('');
  const b = Array.from({ length: 6000 }, (_, i) => 'b' + i + '\n').join('');
  const start = performance.now();
  const result = diffLines(a, b);
  assert.ok(performance.now() - start < 1500);
  assert.equal(result.coarse, true);
  checkOps(a, b, result);
  assert.deepEqual(result.ops.map(op => op.type), ['delete', 'insert']);
  const left = 'a\nb\nc\nd\ne\nf\n', right = 'a\nx\nc\ny\ne\nz\n';
  const tight = diffLines(left, right, { maxCost: 1 });
  assert.equal(tight.coarse, true);
  checkOps(left, right, tight);
  assert.equal(diffLines('same\n', 'same\n').coarse, false);
});
test('diffBytes anchors prefix and suffix so one edit stays one range', () => {
  const big = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 31) & 255);
  const shifted = new Uint8Array(big.length + 1);
  shifted.set(big, 1);
  shifted[0] = 7;
  const front = diffBytes(big, shifted, { maxBytes: 2 * 1024 * 1024 });
  assert.deepEqual(front.ranges, [
    { type: 'insert', aStart: 0, aEnd: 0, bStart: 0, bEnd: 1 },
    { type: 'equal', aStart: 0, aEnd: big.length, bStart: 1, bEnd: big.length + 1 },
  ]);
  assert.equal(front.truncated, false);
  const mid = big.slice();
  mid[500000] ^= 0xff;
  assert.deepEqual(diffBytes(big, mid, { maxBytes: 2 * 1024 * 1024 }).ranges.map(r => r.type), ['equal', 'changed', 'equal']);
  assert.deepEqual(diffBytes(new Uint8Array(), new Uint8Array()), { ranges: [], truncated: false, coarse: false });
});
test('diffBytes caps the number of ranges for adversarial alternating input', () => {
  const a = new Uint8Array(1024 * 1024);
  const b = new Uint8Array(1024 * 1024);
  for (let i = 0; i < a.length; i++) { a[i] = i & 1; b[i] = 0; }
  b[0] = 9;
  b[b.length - 1] = 9;
  const result = diffBytes(a, b);
  assert.ok(result.ranges.length <= 10000, String(result.ranges.length));
  assert.equal(result.truncated, true);
  assert.equal(result.coarse, true);
  const small = diffBytes(a, b, { maxRanges: 20 });
  assert.ok(small.ranges.length <= 20);
  let position = 0;
  for (const r of small.ranges) { assert.equal(r.aStart, position); position = r.aEnd; }
  assert.equal(position, a.length);
});
