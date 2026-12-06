import assert from 'node:assert/strict';
import { test } from 'vitest';
import { applyRules, headersToText, targetChanged, type MatchReplaceRule, type MatchReplaceTarget } from './rules';

function target(over: Partial<MatchReplaceTarget> = {}): MatchReplaceTarget {
  return { method: 'GET', url: 'https://example.com/a?x=1', headers: 'Host: example.com\r\nAccept: */*', body: '', status: '', ...over };
}
function rule(over: Partial<MatchReplaceRule> = {}): MatchReplaceRule {
  return { id: 'r', enabled: true, phase: 'request', part: 'url', match: '', replace: '', ...over };
}

test('rewrites the method part', () => {
  const out = applyRules([rule({ part: 'method', match: 'GET', replace: 'POST' })], target());
  assert.equal(out.method, 'POST');
});

test('rewrites the url part', () => {
  const out = applyRules([rule({ part: 'url', match: 'x=1', replace: 'x=2' })], target());
  assert.equal(out.url, 'https://example.com/a?x=2');
});

test('rewrites a header value', () => {
  const out = applyRules([rule({ part: 'header', match: 'Accept: [^\\r\\n]*', replace: 'Accept: application/json' })], target());
  assert.equal(out.headers, 'Host: example.com\r\nAccept: application/json');
});

test('an empty match on the header part appends a new header line', () => {
  const out = applyRules([rule({ part: 'header', match: '', replace: 'X-Added: 1' })], target());
  assert.equal(out.headers, 'Host: example.com\r\nAccept: */*\r\nX-Added: 1');
});

test('rewrites the body part', () => {
  const out = applyRules([rule({ phase: 'request', part: 'body', match: 'secret', replace: 'redacted' })], target({ body: 'a=secret&b=secret' }));
  assert.equal(out.body, 'a=redacted&b=redacted');
});

test('rewrites the status part', () => {
  const out = applyRules([rule({ phase: 'response', part: 'status', match: '403', replace: '200' })], target({ status: '403' }));
  assert.equal(out.status, '200');
});

test('a disabled rule is skipped', () => {
  const base = target();
  const out = applyRules([rule({ enabled: false, part: 'method', match: 'GET', replace: 'POST' })], base);
  assert.equal(out.method, 'GET');
  assert.equal(targetChanged(out, base), false);
});

test('an invalid regex makes the rule a no-op instead of throwing', () => {
  const base = target();
  const out = applyRules([rule({ part: 'url', match: '([', replace: 'X' })], base);
  assert.deepEqual(out, base);
});

test('an empty match on a non-header part changes nothing', () => {
  const base = target();
  const out = applyRules([rule({ part: 'body', match: '', replace: 'INJECT' })], base);
  assert.deepEqual(out, base);
});

test('multiple rules apply in order, each seeing the previous output', () => {
  const out = applyRules([
    rule({ id: 'a', part: 'url', match: 'x=1', replace: 'x=2' }),
    rule({ id: 'b', part: 'url', match: 'x=2', replace: 'x=3' }),
  ], target());
  assert.equal(out.url, 'https://example.com/a?x=3');
});

test('targetChanged detects a difference in any field', () => {
  const base = target();
  assert.equal(targetChanged(base, base), false);
  assert.equal(targetChanged(base, { ...base, body: 'y' }), true);
});

test('headersToText joins header entries as CRLF lines', () => {
  assert.equal(headersToText([{ name: 'Host', value: 'h' }, { name: 'A', value: 'b' }]), 'Host: h\r\nA: b');
});
