import assert from 'node:assert/strict';
import { test } from 'vitest';
import { applyRules, decode, encode, hashPayload } from './processing';

test('prefix, suffix, reverse, case, substring', () => {
  assert.equal(applyRules('bc', [{ kind: 'prefix', text: 'a' }, { kind: 'suffix', text: 'd' }]), 'abcd');
  assert.equal(applyRules('abc', [{ kind: 'reverse' }]), 'cba');
  assert.equal(applyRules('AbC', [{ kind: 'case', mode: 'lower' }]), 'abc');
  assert.equal(applyRules('abcdef', [{ kind: 'substring', start: 1, end: 4 }]), 'bcd');
});

test('match-replace is global by default and tolerates a bad regex as literal', () => {
  assert.equal(applyRules('a.a.a', [{ kind: 'match-replace', pattern: '\\.', replacement: '-' }]), 'a-a-a');
  assert.equal(applyRules('a(b', [{ kind: 'match-replace', pattern: '(', replacement: '[' }]), 'a[b');
});

test('encode/decode round trips', () => {
  assert.equal(encode('a b&c', 'url'), 'a%20b%26c');
  assert.equal(encode('AB', 'url-all'), '%41%42');
  assert.equal(encode('<a>', 'html'), '&lt;a&gt;');
  assert.equal(encode('hi', 'hex'), '6869');
  assert.equal(encode('hi', 'base64'), 'aGk=');
  for (const enc of ['url', 'base64', 'hex'] as const) {
    assert.equal(decode(encode('пример x', enc as 'url'), enc), 'пример x');
  }
  // A malformed value is returned unchanged rather than throwing.
  assert.equal(decode('zzz', 'hex'), 'zzz');
});

test('skip-if drops the payload', () => {
  assert.equal(applyRules('admin', [{ kind: 'skip-if', pattern: 'adm' }]), null);
  assert.equal(applyRules('guest', [{ kind: 'skip-if', pattern: 'adm' }]), 'guest');
});

test('hashPayload returns a hex SHA-256 digest', async () => {
  const hex = await hashPayload('abc', 'SHA-256');
  assert.equal(hex, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
