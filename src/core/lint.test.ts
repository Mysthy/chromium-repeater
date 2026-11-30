import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildRawRequest } from './http/serialize';
import { DNR_OVERRIDE_HEADERS, hasBlockingIssues, isFetchForbiddenHeader, lintRequest, UNOVERRIDABLE_HEADERS, type LintCode } from './lint';
import type { RawRequest } from './http/types';

const url = new URL('https://example.test/path');
const initial = buildRawRequest({ method: 'GET', url, headers: [], body: new Uint8Array() });
const lint = (changes: Partial<RawRequest>) => lintRequest({ ...initial, ...changes }, { url, transport: 'browser' });
test('valid browser request has precisely one informational issue', () => {
  assert.deepEqual(lint({}).map(i => i.code), ['REDIRECT_BODY_UNAVAILABLE']);
  assert.ok(!hasBlockingIssues(lint({})));
  assert.ok(!lint({ target: '/path?x=/../' }).some(i => i.code === 'DOT_SEGMENTS'));
  assert.ok(!lint({ headers: [{ name: 'Host', value: 'EXAMPLE.test:443' }] }).some(i => i.code === 'HOST_MISMATCH'));
});
test('reports each browser constraint at the correct severity', () => {
  function check(changes: Partial<RawRequest>, code: LintCode, severity: string) {
    assert.ok(lint(changes).some(i => i.code === code && i.severity === severity), code);
  }
  check({ headers: [{ name: 'Host', value: 'example.test:444' }] }, 'HOST_MISMATCH', 'error');
  for (const path of ['/./a', '/x/..', '/%2E./a', 'https://example.test/x/%2e/a']) check({ target: path }, 'DOT_SEGMENTS', 'warning');
  for (const method of ['HEAD', 'get']) check({ method, body: Uint8Array.of(1) }, 'BODY_ON_GET_HEAD', 'error');
  for (const method of ['TRACE', 'track', 'CONNECT']) check({ method }, 'FORBIDDEN_METHOD', 'error');
  const field = { name: 'Content-Length', value: '1' };
  check({ headers: [field, field] }, 'DUPLICATE_CONTENT_LENGTH', 'error');
  check({ headers: [field] }, 'CONTENT_LENGTH_MISMATCH', 'warning');
  const headers = [...UNOVERRIDABLE_HEADERS, 'proxy-test'].map(name => ({ name, value: 'value' }));
  assert.equal(lint({ headers }).filter(i => i.code === 'UNOVERRIDABLE_HEADER' && i.severity === 'error').length, headers.length);
  for (const name of ['Sec-Test', 'accept-encoding']) check({ headers: [{ name, value: 'test' }] }, 'BROWSER_MANAGED_HEADER', 'warning');
  check({}, 'REDIRECT_BODY_UNAVAILABLE', 'info');
  assert.ok(hasBlockingIssues(lint({ method: 'CONNECT' })));
});
test('recognizes Fetch forbidden names and method-dependent overrides', () => {
  for (const key of ['Cookie', 'ORIGIN', 'referer', 'user-agent']) assert.ok(DNR_OVERRIDE_HEADERS.has(key.toLowerCase()));
  for (const key of ['Sec-Fetch-Mode', 'proxy-test', 'Set-Cookie', 'Content-Length']) assert.ok(isFetchForbiddenHeader(key));
  assert.ok(!isFetchForbiddenHeader('x-demo'));
  assert.ok(!isFetchForbiddenHeader('x-http-method', 'PATCH'));
  assert.ok(isFetchForbiddenHeader('X-Method-Override', 'GET, trace'));
});
