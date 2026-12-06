import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  clampRecursiveMax, DEFAULT_RECURSIVE_MAX, isRecursiveGrepSpec, MAX_RECURSIVE_STEPS,
  nextRecursiveToken, recursiveTokens,
} from './recursive';
import { buildSet, type PayloadSetSpec } from './config';

const rule = { id: 'csrf', mode: 'regex', pattern: 'token=(\\w+)', group: 1 } as const;

test('isRecursiveGrepSpec accepts a well-formed spec and rejects others', () => {
  assert.equal(isRecursiveGrepSpec({ kind: 'recursive-grep', initial: 'seed', extract: rule }), true);
  assert.equal(isRecursiveGrepSpec({ kind: 'list', items: ['a'] }), false);
  assert.equal(isRecursiveGrepSpec(undefined), false);
  // malformed: missing extract
  assert.equal(isRecursiveGrepSpec({ kind: 'recursive-grep', initial: 'x' } as unknown as PayloadSetSpec), false);
  // malformed: non-string initial
  assert.equal(isRecursiveGrepSpec({ kind: 'recursive-grep', initial: 1, extract: rule } as unknown as PayloadSetSpec), false);
});

test('buildSet treats a recursive-grep spec as the single seed value', () => {
  const set = buildSet({ kind: 'recursive-grep', initial: 'seed', extract: rule });
  assert.equal(set.count, 1);
  assert.deepEqual([...set.values()], ['seed']);
});

test('buildSet rejects a malformed recursive-grep spec (empty set)', () => {
  assert.equal(buildSet({ kind: 'recursive-grep', initial: 'x' } as unknown as PayloadSetSpec).count, 0);
});

test('clampRecursiveMax bounds the chain length', () => {
  assert.equal(clampRecursiveMax(undefined), DEFAULT_RECURSIVE_MAX);
  assert.equal(clampRecursiveMax(0), DEFAULT_RECURSIVE_MAX);
  assert.equal(clampRecursiveMax(NaN), DEFAULT_RECURSIVE_MAX);
  assert.equal(clampRecursiveMax(5), 5);
  assert.equal(clampRecursiveMax(1_000_000), MAX_RECURSIVE_STEPS);
});

test('nextRecursiveToken reads the recorded column and stops on empty/missing', () => {
  assert.equal(nextRecursiveToken({ csrf: 'abc' }, 'csrf'), 'abc');
  assert.equal(nextRecursiveToken({ csrf: '' }, 'csrf'), null);
  assert.equal(nextRecursiveToken({ csrf: null }, 'csrf'), null);
  assert.equal(nextRecursiveToken(undefined, 'csrf'), null);
  assert.equal(nextRecursiveToken({ other: 'x' }, 'csrf'), null);
});

test('recursiveTokens collects the leading payload of each result', () => {
  assert.deepEqual(recursiveTokens([['a'], ['b'], ['']]), ['a', 'b']);
  assert.deepEqual(recursiveTokens([['t1', 'ignored'], ['t2']]), ['t1', 't2']);
});
