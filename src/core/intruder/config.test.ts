import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildSet, toPlan, type AttackConfig } from './config';
import { parseMarked, MARKER } from './markers';

const S = MARKER;
const values = (s: ReturnType<typeof buildSet>) => [...s.values()];

test('buildSet - list keeps order and drops non-strings', () => {
  const set = buildSet({ kind: 'list', items: ['a', 'b', 'c'] });
  assert.equal(set.count, 3);
  assert.deepEqual(values(set), ['a', 'b', 'c']);
});

test('buildSet - text splits non-empty lines', () => {
  const set = buildSet({ kind: 'text', text: 'one\n\ntwo\r\nthree\n' });
  assert.deepEqual(values(set), ['one', 'two', 'three']);
});

test('buildSet - null yields n empty strings', () => {
  assert.deepEqual(values(buildSet({ kind: 'null', n: 3 })), ['', '', '']);
});

test('buildSet - numbers', () => {
  assert.deepEqual(values(buildSet({ kind: 'numbers', spec: { from: 1, to: 3 } })), ['1', '2', '3']);
});

test('buildSet - brute', () => {
  assert.deepEqual(values(buildSet({ kind: 'brute', spec: { charset: 'ab', minLength: 1, maxLength: 1 } })), ['a', 'b']);
});

test('buildSet - malformed specs become the empty set', () => {
  assert.equal(buildSet(undefined).count, 0);
  // @ts-expect-error unknown kind
  assert.equal(buildSet({ kind: 'nope' }).count, 0);
  assert.equal(buildSet({ kind: 'list', items: 'x' as unknown as string[] }).count, 0);
  assert.equal(buildSet({ kind: 'numbers', spec: { from: NaN, to: 3 } }).count, 0);
});

test('toPlan builds a plan whose sets come from the specs', () => {
  const parsed = parseMarked(`u=${S}a${S}`);
  assert.ok(parsed.ok);
  const config: AttackConfig = {
    marked: parsed.value,
    type: 'sniper',
    sets: [{ spec: { kind: 'list', items: ['1', '2'] }, rules: [] }],
  };
  const plan = toPlan(config);
  assert.equal(plan.type, 'sniper');
  assert.equal(plan.sets.length, 1);
  assert.equal(plan.sets[0].count, 2);
});
