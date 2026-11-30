import assert from 'node:assert/strict';
import { test } from 'vitest';
import { EMPTY_SCOPE, inScope, type Scope, type ScopeRule } from './scope';

const rule = (changes: Partial<ScopeRule> = {}): ScopeRule => ({ enabled: true, protocol: 'any', host: '*', ...changes });
const only = (...include: ScopeRule[]): Scope => ({ include, exclude: [] });

test('checks host globs, scheme, ports, paths, disabled rules and exclude precedence', () => {
  const r: ScopeRule = { enabled: true, protocol: 'https', host: '*.EXAMPLE.com', port: 443, pathPrefix: '/api/' };
  const scope = { include: [r], exclude: [{ ...r, host: 'private.example.com' }] };
  for (const host of ['www.example.com', 'FOO.bar.example.com:443']) assert.ok(inScope('https://' + host + '/api/me', scope));
  for (const url of ['https://example.com/api/', 'https://badexample.com/api/', 'https://private.example.com/api/',
    'http://sub.example.com/api/', 'https://sub.example.com:8443/api/', 'https://sub.example.com/api']) assert.ok(!inScope(url, scope));
  assert.ok(inScope('http://localhost/', EMPTY_SCOPE));
  assert.ok(inScope('http://localhost/', { include: [{ ...r, enabled: false }], exclude: [] }));
  assert.ok(!inScope('invalid', EMPTY_SCOPE));
  assert.ok(!inScope('http://localhost/', { include: [], exclude: [{ enabled: true, protocol: 'any', host: '*' }] }));
  assert.ok(inScope('http://abc.test/', { include: [{ enabled: true, protocol: 'http', host: 'a*c.test', port: 80 }], exclude: [] }));
});
test('"*" matches any host; exact hosts do not match subdomains; "*.x" matches subdomains only', () => {
  for (const url of ['http://a.test/', 'https://b.c.d/', 'http://localhost/', 'http://127.0.0.1:8080/', 'http://[::1]/']) {
    assert.ok(inScope(url, only(rule({ host: '*' }))), url);
  }
  const exact = only(rule({ host: 'example.com' }));
  assert.ok(inScope('https://example.com/x', exact));
  assert.ok(inScope('https://EXAMPLE.com/x', exact));
  assert.ok(!inScope('https://www.example.com/', exact));
  assert.ok(!inScope('https://example.com.evil.test/', exact));
  assert.ok(!inScope('https://notexample.com/', exact));
  const wildcard = only(rule({ host: '*.example.com' }));
  assert.ok(inScope('https://a.example.com/', wildcard));
  assert.ok(inScope('https://a.b.example.com/', wildcard));
  assert.ok(!inScope('https://example.com/', wildcard));
  assert.ok(!inScope('https://badexample.com/', wildcard));
  assert.ok(!inScope('https://a.example.com.evil.test/', wildcard));
  assert.ok(inScope('http://[::1]:3000/', only(rule({ host: '[::1]' }))));
  assert.ok(inScope('http://api-v2.test/', only(rule({ host: 'api-*.test' }))));
  assert.ok(!inScope('http://api.test/', only(rule({ host: 'api-*.test' }))));
  assert.ok(!inScope('http://ab/', only(rule({ host: 'ab*b' }))));
});
test('ports: implicit defaults match http 80 / https 443, other ports must match exactly', () => {
  const http80 = only(rule({ protocol: 'http', port: 80 }));
  assert.ok(inScope('http://a.test/', http80));
  assert.ok(inScope('http://a.test:80/', http80));
  assert.ok(!inScope('http://a.test:8080/', http80));
  assert.ok(!inScope('https://a.test/', http80));
  const https443 = only(rule({ protocol: 'https', port: 443 }));
  assert.ok(inScope('https://a.test/', https443));
  assert.ok(!inScope('https://a.test:444/', https443));
  const any8080 = only(rule({ port: 8080 }));
  assert.ok(inScope('http://a.test:8080/', any8080));
  assert.ok(!inScope('http://a.test/', any8080));
  assert.ok(inScope('https://a.test:8080/', any8080));
  assert.ok(inScope('https://a.test:8080/', only(rule({ port: undefined }))));
});
test('pathPrefix alone restricts to the path; protocol "any" accepts http and https', () => {
  const scope = only(rule({ pathPrefix: '/api' }));
  assert.ok(inScope('https://a.test/api', scope));
  assert.ok(inScope('http://b.test/api/v1/users?x=1', scope));
  assert.ok(inScope('https://a.test/apiary', scope));
  assert.ok(!inScope('https://a.test/other/api', scope));
  assert.ok(!inScope('https://a.test/', scope));
  assert.ok(inScope('http://a.test/', only(rule({ protocol: 'any' }))));
  assert.ok(inScope('https://a.test/', only(rule({ protocol: 'any' }))));
  assert.ok(!inScope('http://a.test/', only(rule({ protocol: 'https' }))));
  assert.ok(!inScope('https://a.test/', only(rule({ protocol: 'http' }))));
});
test('accepts URL objects and rejects invalid input', () => {
  assert.ok(inScope(new URL('https://a.test/x'), only(rule({ host: 'a.test' }))));
  assert.ok(!inScope(new URL('https://b.test/x'), only(rule({ host: 'a.test' }))));
  for (const bad of ['', 'not a url', '/relative', '//a.test/x']) assert.ok(!inScope(bad, EMPTY_SCOPE), bad);
});
test('exclude-only scopes include everything except the excluded; disabled rules are ignored', () => {
  const scope: Scope = { include: [], exclude: [rule({ host: 'blocked.test' }), rule({ host: 'x.test', pathPrefix: '/admin' })] };
  assert.ok(inScope('https://any.test/', scope));
  assert.ok(!inScope('https://blocked.test/', scope));
  assert.ok(inScope('https://x.test/public', scope));
  assert.ok(!inScope('https://x.test/admin/panel', scope));
  assert.ok(inScope('https://blocked.test/', { include: [], exclude: [rule({ host: 'blocked.test', enabled: false })] }));
  const both: Scope = { include: [rule({ host: '*.test' })], exclude: [rule({ host: 'skip.test' })] };
  assert.ok(inScope('https://a.test/', both));
  assert.ok(!inScope('https://skip.test/', both));
  assert.ok(!inScope('https://a.other/', both));
});
test('trailing-dot hostnames match the same rules, in the URL and in the rule', () => {
  assert.ok(inScope('https://example.com./x', only(rule({ host: 'example.com' }))));
  assert.ok(inScope('https://example.com/x', only(rule({ host: 'example.com.' }))));
  assert.ok(inScope('https://www.example.com./x', only(rule({ host: '*.example.com' }))));
  assert.ok(!inScope('https://example.com./x', { include: [], exclude: [rule({ host: 'example.com' })] }));
  assert.ok(!inScope('https://example.com./x', only(rule({ host: 'other.test' }))));
});
test('rule hosts are trimmed and case-insensitive; blank hosts match nothing', () => {
  assert.ok(inScope('https://example.com/', only(rule({ host: '  Example.COM \t' }))));
  assert.ok(!inScope('https://example.com/', { include: [], exclude: [rule({ host: ' example.com ' })] }));
  assert.ok(!inScope('https://example.com/', only(rule({ host: '   ' }))));
  assert.ok(!inScope('https://example.com/', only(rule({ host: '' }))));
});
test('ws and wss use default ports 80/443 and follow the http/https rules', () => {
  assert.ok(inScope('ws://a.test/socket', only(rule({ host: 'a.test', port: 80 }))));
  assert.ok(inScope('wss://a.test/socket', only(rule({ host: 'a.test', port: 443 }))));
  assert.ok(!inScope('wss://a.test/socket', only(rule({ host: 'a.test', port: 80 }))));
  assert.ok(inScope('ws://a.test:8080/', only(rule({ host: 'a.test', port: 8080 }))));
  assert.ok(inScope('ws://a.test/', only(rule({ protocol: 'http' }))));
  assert.ok(inScope('wss://a.test/', only(rule({ protocol: 'https' }))));
  assert.ok(!inScope('wss://a.test/', only(rule({ protocol: 'http' }))));
  assert.ok(inScope('wss://a.test/', EMPTY_SCOPE));
  assert.ok(!inScope('wss://a.test/', { include: [], exclude: [rule({ host: 'a.test', port: 443 })] }));
});
test('schemes other than http, https, ws and wss are never in scope', () => {
  const everything = only(rule({ host: '*' }));
  for (const url of ['file:///etc/passwd', 'data:text/plain,hi', 'chrome-extension://abc/page.html', 'chrome://settings',
    'about:blank', 'blob:https://a.test/uuid', 'ftp://a.test/', 'javascript:alert(1)', 'view-source:https://a.test/']) {
    assert.ok(!inScope(url, EMPTY_SCOPE), url);
    assert.ok(!inScope(url, everything), url);
    assert.ok(!inScope(url, { include: [], exclude: [] }), url);
  }
});
test('EMPTY_SCOPE is deeply frozen', () => {
  assert.ok(Object.isFrozen(EMPTY_SCOPE));
  assert.ok(Object.isFrozen(EMPTY_SCOPE.include));
  assert.ok(Object.isFrozen(EMPTY_SCOPE.exclude));
  assert.throws(() => { EMPTY_SCOPE.include.push(rule()); });
  assert.throws(() => { (EMPTY_SCOPE as Scope).include = []; });
  assert.deepEqual(EMPTY_SCOPE, { include: [], exclude: [] });
});
