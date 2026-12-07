import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { MatchReplaceRule } from '../intercept/rules';
import {
  RULE_BUNDLE_KIND, RULE_BUNDLE_VERSION, buildBundle, isMatchReplaceRule, mergeMatchReplace, parseBundle, serializeBundle,
} from './bundle';

function rule(over: Partial<MatchReplaceRule> = {}): MatchReplaceRule {
  return { id: 'r1', enabled: true, phase: 'request', part: 'url', match: 'a', replace: 'b', ...over };
}

test('build + serialize + parse round-trips a rule list', () => {
  const rules = [rule(), rule({ id: 'r2', part: 'header', name: 'add x' })];
  const text = serializeBundle(buildBundle(rules, 1700000000000));
  const parsed = parseBundle(text);
  assert.ok(parsed.ok);
  assert.equal(parsed.bundle.kind, RULE_BUNDLE_KIND);
  assert.equal(parsed.bundle.version, RULE_BUNDLE_VERSION);
  assert.equal(parsed.bundle.exportedAt, 1700000000000);
  assert.deepEqual(parsed.bundle.matchReplace, rules);
});

test('buildBundle omits exportedAt when no clock is given and copies rules', () => {
  const rules = [rule()];
  const bundle = buildBundle(rules);
  assert.equal('exportedAt' in bundle, false);
  rules[0]!.replace = 'mutated';
  assert.equal(bundle.matchReplace[0]!.replace, 'b');
});

test('parseBundle rejects bad JSON, foreign files and unknown versions', () => {
  assert.equal((parseBundle('{ not json') as { ok: false; error: string }).error, 'not valid JSON');
  assert.equal((parseBundle('[]') as { ok: false; error: string }).error, 'not a rules bundle');
  assert.equal(parseBundle(JSON.stringify({ kind: 'other', version: 1, matchReplace: [] })).ok, false);
  assert.equal(parseBundle(JSON.stringify({ kind: RULE_BUNDLE_KIND, version: 999, matchReplace: [] })).ok, false);
  assert.equal(parseBundle(JSON.stringify({ kind: RULE_BUNDLE_KIND, version: 1, matchReplace: 'x' })).ok, false);
});

test('parseBundle rejects a malformed rule, naming the index', () => {
  const r = parseBundle(JSON.stringify({ kind: RULE_BUNDLE_KIND, version: 1, matchReplace: [rule(), { id: 'x', phase: 'nope', part: 'url', match: '', replace: '' }] }));
  assert.equal(r.ok, false);
  assert.match((r as { ok: false; error: string }).error, /matchReplace\[1\]/);
});

test('parseBundle defaults a missing enabled to false (imported rules need review) and drops a non-string name', () => {
  const r = parseBundle(JSON.stringify({ kind: RULE_BUNDLE_KIND, version: 1, matchReplace: [{ id: 'x', phase: 'response', part: 'body', match: 'a', replace: 'b' }] }));
  assert.ok(r.ok);
  assert.equal(r.bundle.matchReplace[0]!.enabled, false);
  assert.equal('name' in r.bundle.matchReplace[0]!, false);
});

test('isMatchReplaceRule validates shape', () => {
  assert.equal(isMatchReplaceRule(rule()), true);
  assert.equal(isMatchReplaceRule({ ...rule(), part: 'cookie' }), false);
  assert.equal(isMatchReplaceRule({ ...rule(), id: '' }), false);
  assert.equal(isMatchReplaceRule(null), false);
});

test('mergeMatchReplace replace swaps the list out', () => {
  const merged = mergeMatchReplace([rule({ id: 'old' })], [rule({ id: 'new' })], 'replace');
  assert.deepEqual(merged.map(r => r.id), ['new']);
});

test('mergeMatchReplace append de-duplicates colliding ids deterministically', () => {
  const merged = mergeMatchReplace(
    [rule({ id: 'r1' })],
    [rule({ id: 'r1' }), rule({ id: 'r1' }), rule({ id: 'r2' })],
    'append',
  );
  assert.deepEqual(merged.map(r => r.id), ['r1', 'r1#2', 'r1#3', 'r2']);
});
