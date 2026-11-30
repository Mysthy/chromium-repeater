import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildRawRequest } from './http/serialize';
import { DNR_OVERRIDE_HEADERS, hasBlockingIssues, isFetchForbiddenHeader, lintRequest, UNOVERRIDABLE_HEADERS,
  type LintCode, type LintIssue } from './lint';
import type { RawRequest } from './http/types';

const url = new URL('https://example.test/path');
const initial = buildRawRequest({ method: 'GET', url, headers: [], body: new Uint8Array() });
const lint = (changes: Partial<RawRequest>, target: URL = url) => lintRequest({ ...initial, ...changes }, { url: target, transport: 'browser' });
const codes = (issues: LintIssue[]) => issues.map(i => i.code);
const has = (changes: Partial<RawRequest>, code: LintCode, target?: URL) => codes(lint(changes, target)).includes(code);
const field = (name: string, value = 'v') => ({ name, value });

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
  const lengthField = { name: 'Content-Length', value: '1' };
  check({ headers: [lengthField, lengthField] }, 'DUPLICATE_CONTENT_LENGTH', 'error');
  check({ headers: [lengthField] }, 'CONTENT_LENGTH_MISMATCH', 'warning');
  const headers = [...UNOVERRIDABLE_HEADERS, 'proxy-test'].map(name => ({ name, value: 'value' }));
  assert.equal(lint({ headers }).filter(i => i.code === 'UNOVERRIDABLE_HEADER' && i.severity === 'error').length, headers.length);
  for (const name of ['Sec-Test', 'accept-encoding']) check({ headers: [{ name, value: 'test' }] }, 'BROWSER_MANAGED_HEADER', 'warning');
  check({}, 'REDIRECT_BODY_UNAVAILABLE', 'info');
  assert.ok(hasBlockingIssues(lint({ method: 'CONNECT' })));
});

test('HOST_MISMATCH: Host header and absolute-form target are both checked against the destination', () => {
  const issue = (changes: Partial<RawRequest>) => lint(changes).find(i => i.code === 'HOST_MISMATCH');
  assert.equal(issue({ headers: [field('Host', 'evil.test')] })?.severity, 'error');
  assert.ok(issue({ headers: [field('Host', 'example.test:8443')] }));
  assert.ok(issue({ headers: [field('Host', 'user@example.test')] }));
  assert.ok(issue({ headers: [field('Host', 'example.test/x')] }));
  assert.ok(issue({ headers: [field('Host', '')] }));
  assert.ok(issue({ headers: [field('Host', 'example.test'), field('host', 'evil.test')] }));
  for (const target of ['https://evil.test/path', 'http://example.test/path', 'https://example.test:8443/path',
    'https://example.test.evil.test/', 'wss://example.test/', 'https://', 'https://user@evil.test/']) {
    assert.equal(issue({ target })?.severity, 'error', target);
  }
  for (const target of ['https://example.test/path', 'HTTPS://EXAMPLE.TEST:443/path?x=1', 'https://example.test', '/path', '/path?u=http://evil.test/']) {
    assert.ok(!issue({ target }), target);
  }
  // Absolute-form does not excuse a mismatching Host header, and vice versa.
  assert.ok(issue({ target: 'https://example.test/', headers: [field('Host', 'evil.test')] }));
  assert.ok(!issue({ target: 'https://example.test/', headers: [field('Host', 'example.test')] }));
  const alt = new URL('http://localhost:8080/');
  assert.ok(!has({ target: 'http://localhost:8080/x', headers: [field('Host', 'localhost:8080')] }, 'HOST_MISMATCH', alt));
  assert.ok(has({ target: 'http://localhost:9090/x' }, 'HOST_MISMATCH', alt));
  assert.ok(hasBlockingIssues(lint({ target: 'https://evil.test/' })));
});
test('DOT_SEGMENTS: dot segments, encoded variants and backslashes are flagged, lookalikes are not', () => {
  for (const target of ['/a/../b', '/a/./b', '/..', '/.', '/a/%2e%2e/b', '/a/%2E/b', '/a/.%2e/b', '/a/%2e./b?x=1', '/a/..#frag',
    '/a\\..\\b', '/a\\.\\b', '\\..\\x', 'https://example.test/a\\..\\b', 'https://example.test/a/%2e%2e/b']) {
    const issue = lint({ target }).find(i => i.code === 'DOT_SEGMENTS');
    assert.equal(issue?.severity, 'warning', target);
  }
  const backslash = lint({ target: '/a\\b' }).find(i => i.code === 'DOT_SEGMENTS');
  assert.ok(backslash && /backslash/i.test(backslash.message));
  for (const target of ['/', '/a.b/c', '/..a/', '/a../b', '/.../x', '/a/%2e%2e%2e/b', '/x?q=/../', '/x?q=\\..\\', '/x#/../',
    '/a/b.', 'https://example.test/a.b', '/%2f..']) {
    assert.ok(!has({ target }, 'DOT_SEGMENTS'), target);
  }
});
test('BODY_ON_GET_HEAD: only GET/HEAD with a non-empty body', () => {
  for (const method of ['GET', 'HEAD', 'get', 'Head']) {
    assert.ok(has({ method, body: Uint8Array.of(1) }, 'BODY_ON_GET_HEAD'));
    assert.ok(!has({ method, body: new Uint8Array() }, 'BODY_ON_GET_HEAD'));
  }
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']) {
    assert.ok(!has({ method, body: Uint8Array.of(1, 2) }, 'BODY_ON_GET_HEAD'), method);
  }
});
test('FORBIDDEN_METHOD: TRACE, TRACK, CONNECT in any case; ordinary methods pass', () => {
  for (const method of ['TRACE', 'trace', 'TRACK', 'Track', 'CONNECT', 'connect']) assert.ok(has({ method }, 'FORBIDDEN_METHOD'), method);
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'PUT', 'TRACED']) assert.ok(!has({ method }, 'FORBIDDEN_METHOD'), method);
});
test('Content-Length checks: duplicates and mismatch, with negatives', () => {
  const body = Uint8Array.of(1, 2, 3);
  assert.ok(has({ headers: [field('Content-Length', '3'), field('content-length', '3')], body }, 'DUPLICATE_CONTENT_LENGTH'));
  assert.ok(!has({ headers: [field('Content-Length', '3')], body }, 'DUPLICATE_CONTENT_LENGTH'));
  assert.ok(!has({ headers: [], body }, 'DUPLICATE_CONTENT_LENGTH'));
  assert.ok(!has({ method: 'POST', headers: [field('Content-Length', '3')], body }, 'CONTENT_LENGTH_MISMATCH'));
  assert.ok(!has({ method: 'POST', headers: [field('Content-Length', '0')], body: new Uint8Array() }, 'CONTENT_LENGTH_MISMATCH'));
  assert.ok(!has({ method: 'POST', headers: [], body }, 'CONTENT_LENGTH_MISMATCH'));
  for (const value of ['4', '0', 'abc', '-3', '3.0', '']) {
    assert.ok(has({ method: 'POST', headers: [field('Content-Length', value)], body }, 'CONTENT_LENGTH_MISMATCH'), value);
  }
  const mismatch = lint({ method: 'POST', headers: [field('Content-Length', '9')], body }).find(i => i.code === 'CONTENT_LENGTH_MISMATCH');
  assert.equal(mismatch?.severity, 'warning');
  assert.equal(mismatch?.header, 'Content-Length');
});
test('UNOVERRIDABLE_HEADER is reported once per header, never for lookalikes', () => {
  for (const name of [...UNOVERRIDABLE_HEADERS, 'Transfer-Encoding', 'KEEP-ALIVE', 'Proxy-Authorization', 'proxy-x']) {
    const issues = lint({ headers: [field(name)] }).filter(i => i.code === 'UNOVERRIDABLE_HEADER');
    assert.equal(issues.length, 1, name);
    assert.equal(issues[0].severity, 'error');
    assert.equal(issues[0].header, name);
  }
  assert.equal(lint({ headers: [field('Connection'), field('connection'), field('Upgrade')] }).filter(i => i.code === 'UNOVERRIDABLE_HEADER').length, 3);
  for (const name of ['x-proxy', 'Connection-Id', 'X-Upgrade', 'Content-Type', 'Cookie', 'Origin', 'Date', 'Host', 'Accept-Language', 'x-te']) {
    assert.ok(!has({ headers: [field(name)] }, 'UNOVERRIDABLE_HEADER'), name);
  }
});
test('BROWSER_MANAGED_HEADER: sec-* and accept-encoding only', () => {
  for (const name of ['Sec-Fetch-Mode', 'sec-ch-ua', 'SEC-X', 'Accept-Encoding', 'accept-encoding']) {
    const issue = lint({ headers: [field(name)] }).find(i => i.code === 'BROWSER_MANAGED_HEADER');
    assert.equal(issue?.severity, 'warning', name);
    assert.equal(issue?.header, name);
  }
  for (const name of ['Accept-Language', 'Accept', 'x-sec-test', 'Secure', 'X-Accept-Encoding', 'User-Agent', 'Content-Encoding']) {
    assert.ok(!has({ headers: [field(name)] }, 'BROWSER_MANAGED_HEADER'), name);
  }
});
test('INVALID_HEADER: names fetch rejects and values with CR, LF or NUL', () => {
  for (const name of ['', ' ', 'Bad Name', ':authority', ':path', 'A:B', 'A\tB', 'café', 'A/B', 'A(B)', 'A,B', 'A\r\nB', 'A"B']) {
    const issue = lint({ headers: [field(name)] }).find(i => i.code === 'INVALID_HEADER');
    assert.equal(issue?.severity, 'error', JSON.stringify(name));
    assert.equal(issue?.header, name);
  }
  for (const value of ['a\r\nInjected: 1', 'a\nb', 'a\rb', 'a\0b']) {
    assert.ok(has({ headers: [field('X-Ok', value)] }, 'INVALID_HEADER'), JSON.stringify(value));
  }
  for (const name of ['X-Ok', 'x_y', 'A.b', "A!#$%&'*+-^_`|~9", 'Content-Type']) assert.ok(!has({ headers: [field(name, 'ok value\t')] }, 'INVALID_HEADER'), name);
  assert.ok(!has({ headers: [field('X-Ok', '')] }, 'INVALID_HEADER'));
  assert.ok(hasBlockingIssues(lint({ headers: [field(':authority', 'example.test')] })));
  // An invalid header is reported as invalid only, not as a second kind of issue.
  assert.deepEqual(codes(lint({ headers: [field('Connection\r\n', 'x')] })).filter(code => code !== 'REDIRECT_BODY_UNAVAILABLE'), ['INVALID_HEADER']);
});
test('REDIRECT_BODY_UNAVAILABLE is always reported, as info', () => {
  for (const changes of [{}, { method: 'POST', body: Uint8Array.of(1) }, { headers: [field('X-A')] }, { method: 'TRACE' }]) {
    const issues = lint(changes).filter(i => i.code === 'REDIRECT_BODY_UNAVAILABLE');
    assert.equal(issues.length, 1);
    assert.equal(issues[0].severity, 'info');
  }
});
test('hasBlockingIssues is true only when an error is present', () => {
  assert.equal(hasBlockingIssues([]), false);
  assert.equal(hasBlockingIssues([{ code: 'DOT_SEGMENTS', severity: 'warning', message: '' }, { code: 'REDIRECT_BODY_UNAVAILABLE', severity: 'info', message: '' }]), false);
  assert.equal(hasBlockingIssues([{ code: 'FORBIDDEN_METHOD', severity: 'error', message: '' }]), true);
  // A request with only warnings (browser-managed header, dot segments, length mismatch) is not blocked.
  const warned = lint({ method: 'POST', target: '/a/../b', body: Uint8Array.of(1), headers: [field('Sec-Fetch-Mode'), field('Content-Length', '5')] });
  assert.deepEqual(codes(warned).sort(), ['BROWSER_MANAGED_HEADER', 'CONTENT_LENGTH_MISMATCH', 'DOT_SEGMENTS', 'REDIRECT_BODY_UNAVAILABLE']);
  assert.equal(hasBlockingIssues(warned), false);
  assert.equal(hasBlockingIssues(lint({ method: 'GET', body: Uint8Array.of(1) })), true);
  assert.equal(hasBlockingIssues(lint({ method: 'PATCH', body: Uint8Array.of(1) })), false);
});
test('recognizes Fetch forbidden names and method-dependent overrides', () => {
  for (const key of ['Cookie', 'ORIGIN', 'referer', 'user-agent']) assert.ok(DNR_OVERRIDE_HEADERS.has(key.toLowerCase()));
  for (const key of ['Sec-Fetch-Mode', 'proxy-test', 'Set-Cookie', 'Content-Length']) assert.ok(isFetchForbiddenHeader(key));
  assert.ok(!isFetchForbiddenHeader('x-demo'));
  assert.ok(!isFetchForbiddenHeader('x-http-method', 'PATCH'));
  assert.ok(isFetchForbiddenHeader('X-Method-Override', 'GET, trace'));
});
test('header sets have exactly the documented members', () => {
  assert.deepEqual([...UNOVERRIDABLE_HEADERS].sort(),
    ['connection', 'expect', 'http2-settings', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
  assert.deepEqual([...DNR_OVERRIDE_HEADERS].sort(), [
    'accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method', 'content-length',
    'cookie', 'cookie2', 'date', 'dnt', 'host', 'origin', 'referer', 'set-cookie', 'user-agent', 'via',
  ]);
  for (const name of UNOVERRIDABLE_HEADERS) assert.ok(!DNR_OVERRIDE_HEADERS.has(name), name);
  for (const name of DNR_OVERRIDE_HEADERS) {
    if (name !== 'user-agent') assert.ok(isFetchForbiddenHeader(name), name);
  }
  assert.ok(!isFetchForbiddenHeader('user-agent'));
  for (const name of ['Accept-Language', 'Content-Type', 'Authorization', 'X-Proxy', 'Connection-Id', 'Accept']) assert.ok(!isFetchForbiddenHeader(name), name);
  for (const name of ['PROXY-Authorization', 'Sec-Fetch-Site', 'sec-x']) assert.ok(isFetchForbiddenHeader(name), name);
  assert.ok(isFetchForbiddenHeader('X-HTTP-Method-Override', 'CONNECT'));
  assert.ok(!isFetchForbiddenHeader('X-HTTP-Method-Override'));
  assert.ok(!isFetchForbiddenHeader('X-HTTP-Method-Override', 'DELETE, PUT'));
});
