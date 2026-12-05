import assert from 'node:assert/strict';
import { test } from 'vitest';
import { MARKER } from '../../core/intruder/markers';
import { autoMark, buildStartRequest, clearMarks, estimateSize, initialState, markersValid, markSelection,
  neededSets, positionCount } from './model';

const S = MARKER;

test('autoMark marks query values and clearMarks removes them', () => {
  const state = initialState('GET /?a=1&b=2 HTTP/1.1\r\nHost: h\r\n\r\n');
  const marked = autoMark(state.markedRaw);
  assert.equal(positionCount(marked), 2);
  assert.equal(clearMarks(marked), state.markedRaw);
});

test('markSelection wraps the selected range', () => {
  const raw = 'q=abc';
  const marked = markSelection(raw, 2, 5);
  assert.equal(marked, `q=${S}abc${S}`);
  assert.equal(markSelection(raw, 2, 2), raw); // empty selection is a no-op
});

test('neededSets follows the attack type and position count', () => {
  const two = `a=${S}1${S}&b=${S}2${S}`;
  assert.equal(neededSets('sniper', two), 1);
  assert.equal(neededSets('battering-ram', two), 1);
  assert.equal(neededSets('pitchfork', two), 2);
  assert.equal(neededSets('cluster-bomb', two), 2);
  assert.equal(neededSets('cluster-bomb', 'no markers'), 1);
});

test('markersValid rejects an unbalanced marker', () => {
  assert.equal(markersValid(`q=${S}x${S}`), true);
  assert.equal(markersValid(`q=${S}x`), false);
});

test('estimateSize reflects the configuration', () => {
  const state = initialState(`q=${S}x${S}`);
  state.sets = [{ ...state.sets[0], kind: 'text', text: 'a\nb\nc' }];
  assert.deepEqual(estimateSize(state), { count: 3, capped: false });
  assert.equal(estimateSize({ ...state, markedRaw: `q=${S}x` }), null);
});

test('buildStartRequest produces a serializable attack with specs and rules', () => {
  const state = initialState(`q=${S}x${S}`);
  state.title = '  Login  ';
  state.sets = [{ ...state.sets[0], kind: 'text', text: 'a\nb', rules: [{ kind: 'prefix', text: '<' }] }];
  state.grepMatch = [{ id: 'm1', pattern: 'ok', isRegex: false, caseSensitive: false }];
  state.grepExtract = [{ id: 'x1', mode: 'between', pattern: '', group: '', start: 'a=', end: ';' }];
  state.throttleMs = '50';
  const req = buildStartRequest(state);
  assert.equal(req.title, 'Login');
  assert.equal(req.throttleMs, 50);
  assert.deepEqual(req.sets[0].spec, { kind: 'text', text: 'a\nb' });
  assert.deepEqual(req.sets[0].rules, [{ kind: 'prefix', text: '<' }]);
  assert.equal(req.grepMatch.length, 1);
  assert.deepEqual(req.grepExtract[0], { id: 'x1', mode: 'between', start: 'a=', end: ';' });
});
