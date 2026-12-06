import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Header } from '../http/types';
import { scanExchange, type ScanTarget } from './passive';

const h = (pairs: Record<string, string | string[]>): Header[] => {
  const out: Header[] = [];
  for (const [name, v] of Object.entries(pairs)) {
    for (const one of Array.isArray(v) ? v : [v]) out.push({ name, value: one });
  }
  return out;
};

const target = (over: Partial<ScanTarget> = {}): ScanTarget => ({
  method: 'GET', url: 'https://app.example/page', host: 'app.example', status: 200,
  mimeType: 'text/html', requestHeaders: [], responseHeaders: [], ...over,
});

const ids = (t: ScanTarget): string[] => scanExchange(t).map(f => `${f.ruleId}:${f.marker ?? ''}`);

test('flags missing security headers only on HTML OK responses', () => {
  const bare = ids(target());
  assert.ok(bare.includes('missing-security-header:hsts'));
  assert.ok(bare.includes('missing-security-header:csp'));
  assert.ok(bare.includes('missing-security-header:x-content-type-options'));
  assert.ok(bare.includes('missing-security-header:x-frame-options'));

  const hardened = ids(target({ responseHeaders: h({
    'strict-transport-security': 'max-age=63072000',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
  }) }));
  assert.deepEqual(hardened.filter(x => x.startsWith('missing-security-header')), []);

  assert.deepEqual(ids(target({ mimeType: 'application/json' })).filter(x => x.startsWith('missing-security-header')), []);
  assert.deepEqual(ids(target({ status: 404 })).filter(x => x.startsWith('missing-security-header')), []);
});

test('flags cookies missing Secure/HttpOnly/SameSite', () => {
  const weak = ids(target({ responseHeaders: h({ 'set-cookie': 'sid=abc; Path=/' }) }));
  assert.ok(weak.includes('insecure-cookie:secure'));
  assert.ok(weak.includes('insecure-cookie:httponly'));
  assert.ok(weak.includes('insecure-cookie:samesite'));

  const strong = ids(target({ responseHeaders: h({ 'set-cookie': 'sid=abc; Secure; HttpOnly; SameSite=Strict' }) }));
  assert.deepEqual(strong.filter(x => x.startsWith('insecure-cookie')), []);
});

test('detects reflected query parameters in the body', () => {
  const reflected = scanExchange(target({
    url: 'https://app.example/s?q=<script>zz</script>&n=42',
    responseBody: 'results for <script>zz</script> here',
  }));
  const refl = reflected.filter(f => f.ruleId === 'reflected-input');
  assert.equal(refl.length, 1);
  assert.equal(refl[0].evidence, 'q'); // 'n=42' is numeric and skipped

  assert.deepEqual(scanExchange(target({ url: 'https://app.example/s?q=abcd', responseBody: 'nothing' }))
    .filter(f => f.ruleId === 'reflected-input'), []);
});

test('flags verbose errors from status and body signatures', () => {
  assert.ok(ids(target({ status: 500 })).includes('verbose-error:status-5xx'));
  assert.ok(ids(target({ status: 200, mimeType: 'text/plain', responseBody: 'Traceback (most recent call last): ...' }))
    .includes('verbose-error:stack-trace'));
});

test('flags mixed content and permissive CORS', () => {
  assert.ok(ids(target({ responseBody: '<img src="http://cdn.example/a.png">' })).includes('mixed-content:'));
  assert.ok(ids(target({ responseHeaders: h({ 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true' }) }))
    .includes('permissive-cors:wildcard-credentials'));
  assert.ok(ids(target({ responseHeaders: h({ 'access-control-allow-origin': '*' }) })).includes('permissive-cors:wildcard'));
});

test('orders findings by severity', () => {
  const findings = scanExchange(target({ responseHeaders: h({ 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true' }) }));
  assert.equal(findings[0].severity, 'high');
  for (let i = 1; i < findings.length; i++) {
    const order = { high: 0, medium: 1, low: 2, info: 3 } as const;
    assert.ok(order[findings[i - 1].severity] <= order[findings[i].severity]);
  }
});
