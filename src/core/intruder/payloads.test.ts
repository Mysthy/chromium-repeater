import assert from 'node:assert/strict';
import { test } from 'vitest';
import { bruteForceSet, listSet, MAX_SET_COUNT, nullSet, numberSet, textLinesSet } from './payloads';

const collect = (set: { values(): Iterable<string> }): string[] => [...set.values()];

test('listSet and textLinesSet', () => {
  const list = listSet(['a', 'b', 'c']);
  assert.equal(list.count, 3);
  assert.deepEqual(collect(list), ['a', 'b', 'c']);
  const lines = textLinesSet('x\r\n\ny\n');
  assert.equal(lines.count, 2);
  assert.deepEqual(collect(lines), ['x', 'y']);
});

test('nullSet repeats the empty string', () => {
  const set = nullSet(3);
  assert.equal(set.count, 3);
  assert.deepEqual(collect(set), ['', '', '']);
});

test('numberSet ascending, descending, step, hex and zero-padding', () => {
  assert.deepEqual(collect(numberSet({ from: 1, to: 4 })), ['1', '2', '3', '4']);
  assert.deepEqual(collect(numberSet({ from: 10, to: 0, step: 5 })), ['10', '5', '0']);
  assert.deepEqual(collect(numberSet({ from: 0, to: 255, step: 85, format: 'hex' })), ['0', '55', 'aa', 'ff']);
  assert.deepEqual(collect(numberSet({ from: 1, to: 3, minWidth: 3 })), ['001', '002', '003']);
  assert.deepEqual(collect(numberSet({ from: -2, to: 0 })), ['-2', '-1', '0']);
});

test('bruteForceSet enumerates in odometer order with exact count', () => {
  const set = bruteForceSet({ charset: 'ab', minLength: 1, maxLength: 2 });
  assert.equal(set.count, 2 + 4);
  assert.deepEqual(collect(set), ['a', 'b', 'aa', 'ab', 'ba', 'bb']);
});

test('bruteForceSet caps an enormous space but stays lazy', () => {
  const set = bruteForceSet({ charset: 'abcdefghij', minLength: 1, maxLength: 20 });
  assert.equal(set.capped, true);
  assert.equal(set.count, MAX_SET_COUNT);
  // Lazy: taking a few values must not enumerate the whole (capped) set.
  const iter = set.values()[Symbol.iterator]();
  assert.equal(iter.next().value, 'a');
  assert.equal(iter.next().value, 'b');
});

test('empty/invalid specs yield zero', () => {
  assert.equal(numberSet({ from: NaN, to: 3 }).count, 0);
  assert.equal(bruteForceSet({ charset: '', minLength: 1, maxLength: 2 }).count, 0);
});
