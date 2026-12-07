import assert from 'node:assert/strict';
import { test } from 'vitest';
import { generate, renderRaw } from './engine';
import { attackSize } from './attack';
import { toPlan, type AttackConfig } from './config';
import { parseMarked, MARKER } from './markers';

const S = MARKER;
const TOKEN = '\u0000SKIP\u0000';
const marked = (s: string) => {
  const parsed = parseMarked(s);
  assert.ok(parsed.ok);
  return parsed.value;
};
const list = (items: string[], rules: AttackConfig['sets'][number]['rules'] = []) =>
  ({ spec: { kind: 'list' as const, items }, rules });

const rawRows = (config: AttackConfig) =>
  [...generate(config, TOKEN)].map(g => (g.skip ? null : renderRaw(config.marked, g.processed)));

test('sniper - one position changes per request, baselines elsewhere', () => {
  const config: AttackConfig = {
    marked: marked(`u=${S}a${S}&p=${S}b${S}`),
    type: 'sniper',
    sets: [list(['1', '2'])],
  };
  assert.deepEqual(rawRows(config), ['u=1&p=b', 'u=2&p=b', 'u=a&p=1', 'u=a&p=2']);
  assert.equal([...generate(config, TOKEN)].length, attackSize(toPlan(config)).count);
});

test('battering ram - same payload in every position', () => {
  const config: AttackConfig = {
    marked: marked(`${S}a${S}:${S}b${S}`),
    type: 'battering-ram',
    sets: [list(['x', 'y'])],
  };
  assert.deepEqual(rawRows(config), ['x:x', 'y:y']);
});

test('pitchfork - zips the per-position sets', () => {
  const config: AttackConfig = {
    marked: marked(`${S}a${S}:${S}b${S}`),
    type: 'pitchfork',
    sets: [list(['1', '2']), list(['9', '8'])],
  };
  assert.deepEqual(rawRows(config), ['1:9', '2:8']);
});

test('cluster bomb - cartesian product, last position fastest', () => {
  const config: AttackConfig = {
    marked: marked(`${S}a${S}:${S}b${S}`),
    type: 'cluster-bomb',
    sets: [list(['1', '2']), list(['9', '8'])],
  };
  assert.deepEqual(rawRows(config), ['1:9', '1:8', '2:9', '2:8']);
});

test('processing rules are applied to the wire payloads', () => {
  const config: AttackConfig = {
    marked: marked(`q=${S}x${S}`),
    type: 'sniper',
    sets: [list(['ab', 'cd'], [{ kind: 'prefix', text: '<' }, { kind: 'suffix', text: '>' }])],
  };
  assert.deepEqual(rawRows(config), ['q=<ab>', 'q=<cd>']);
});

test('skip-if drops a request but keeps numbering and display payloads', () => {
  const config: AttackConfig = {
    marked: marked(`q=${S}x${S}`),
    type: 'sniper',
    sets: [list(['keep', 'drop', 'also'], [{ kind: 'skip-if', pattern: 'drop' }])],
  };
  const items = [...generate(config, TOKEN)];
  assert.equal(items.length, 3);
  assert.deepEqual(items.map(i => i.skip), [false, true, false]);
  assert.deepEqual(items.map(i => i.payloads[0]), ['keep', 'drop', 'also']);
  assert.deepEqual(rawRows(config), ['q=keep', null, 'q=also']);
});

test('generate yields nothing without positions or sets', () => {
  const noPos: AttackConfig = { marked: marked('plain'), type: 'sniper', sets: [list(['1'])] };
  assert.equal([...generate(noPos, TOKEN)].length, 0);
  const noSet: AttackConfig = { marked: marked(`${S}a${S}`), type: 'sniper', sets: [] };
  assert.equal([...generate(noSet, TOKEN)].length, 0);
});

test('renderRaw recomputes Content-Length for payloads of a different length', () => {
  const m = marked(`POST /login HTTP/1.1\r\nHost: a.test\r\nContent-Length: 10\r\n\r\npass=${S}secret${S}`);
  const raw = renderRaw(m, ['a-much-longer-password']);
  assert.match(raw, /Content-Length: 27\r\n/);
  assert.ok(raw.endsWith('pass=a-much-longer-password'));
});
