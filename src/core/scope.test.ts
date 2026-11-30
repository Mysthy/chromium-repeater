import assert from 'node:assert/strict';
import { test } from 'vitest';
import { EMPTY_SCOPE, inScope, type ScopeRule } from './scope';

test('checks host globs, scheme, ports, paths, disabled rules and exclude precedence', () => {
  const rule: ScopeRule = { enabled: true, protocol: 'https', host: '*.EXAMPLE.com', port: 443, pathPrefix: '/api/' };
  const scope = { include: [rule], exclude: [{ ...rule, host: 'private.example.com' }] };
  for (const host of ['www.example.com', 'FOO.bar.example.com:443']) assert.ok(inScope('https://' + host + '/api/me', scope));
  for (const url of ['https://example.com/api/', 'https://badexample.com/api/', 'https://private.example.com/api/',
    'http://sub.example.com/api/', 'https://sub.example.com:8443/api/', 'https://sub.example.com/api']) assert.ok(!inScope(url, scope));
  assert.ok(inScope('http://localhost/', EMPTY_SCOPE));
  assert.ok(inScope('http://localhost/', { include: [{ ...rule, enabled: false }], exclude: [] }));
  assert.ok(!inScope('invalid', EMPTY_SCOPE));
  assert.ok(!inScope('http://localhost/', { include: [], exclude: [{ enabled: true, protocol: 'any', host: '*' }] }));
  assert.ok(inScope('http://abc.test/', { include: [{ enabled: true, protocol: 'http', host: 'a*c.test', port: 80 }], exclude: [] }));
});
