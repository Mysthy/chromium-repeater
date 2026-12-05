import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assignments, attackSize, buildRequest, setsNeeded, type AttackPlan } from './attack';
import { parseMarked, MARKER } from './markers';
import { listSet } from './payloads';

const S = MARKER;
const marked = (s: string) => {
  const parsed = parseMarked(s);
  assert.ok(parsed.ok);
  return parsed.value;
};
const rows = (plan: AttackPlan) => [...assignments(plan)].map(a => buildRequest(plan.marked, a.payloads));

test('sniper walks each position with baselines elsewhere', () => {
  const plan: AttackPlan = {
    type: 'sniper',
    marked: marked(`u=${S}a${S}&p=${S}b${S}`),
    sets: [listSet(['1', '2'])],
  };
  assert.deepEqual(attackSize(plan), { count: 4, capped: false });
  assert.deepEqual(rows(plan), ['u=1&p=b', 'u=2&p=b', 'u=a&p=1', 'u=a&p=2']);
});

test('battering ram puts the same payload in every position', () => {
  const plan: AttackPlan = {
    type: 'battering-ram',
    marked: marked(`${S}x${S}-${S}y${S}`),
    sets: [listSet(['A', 'B'])],
  };
  assert.equal(attackSize(plan).count, 2);
  assert.deepEqual(rows(plan), ['A-A', 'B-B']);
});

test('pitchfork zips per-position sets to the shortest length', () => {
  const plan: AttackPlan = {
    type: 'pitchfork',
    marked: marked(`${S}a${S}:${S}b${S}`),
    sets: [listSet(['1', '2', '3']), listSet(['x', 'y'])],
  };
  assert.equal(attackSize(plan).count, 2);
  assert.deepEqual(rows(plan), ['1:x', '2:y']);
});

test('cluster bomb is the cartesian product, last position fastest', () => {
  const plan: AttackPlan = {
    type: 'cluster-bomb',
    marked: marked(`${S}a${S}:${S}b${S}`),
    sets: [listSet(['1', '2']), listSet(['x', 'y'])],
  };
  assert.deepEqual(attackSize(plan), { count: 4, capped: false });
  assert.deepEqual(rows(plan), ['1:x', '1:y', '2:x', '2:y']);
});

test('buildRequest splices payloads of different length without corrupting offsets', () => {
  const m = marked(`[${S}aa${S}][${S}b${S}]`);
  assert.equal(buildRequest(m, ['LONGER', '']), '[LONGER][]');
});

test('no positions or no sets yields nothing', () => {
  const empty: AttackPlan = { type: 'sniper', marked: marked('plain'), sets: [listSet(['x'])] };
  assert.equal(attackSize(empty).count, 0);
  assert.deepEqual(rows(empty), []);
});

test('setsNeeded', () => {
  assert.equal(setsNeeded('sniper', 3), 1);
  assert.equal(setsNeeded('battering-ram', 3), 1);
  assert.equal(setsNeeded('cluster-bomb', 3), 3);
  assert.equal(setsNeeded('pitchfork', 2), 2);
});
