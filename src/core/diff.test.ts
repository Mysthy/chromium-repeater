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
    ranges: [{ type: 'equal', aStart: 0, aEnd: 1, bStart: 0, bEnd: 1 }], truncated: true,
  });
  assert.equal(diffBytes(new Uint8Array(1048577), new Uint8Array()).truncated, true);
});
