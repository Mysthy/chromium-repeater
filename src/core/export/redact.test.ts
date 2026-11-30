import assert from 'node:assert/strict';
import { test } from 'vitest';
import { DEFAULT_REDACTION, redactBody, redactHeaders, redactUrl } from './redact';

test('redacts credentials, cookie values and query duplicates without changing unrelated bytes', () => {
  const h = [{ name: 'Cookie', value: 'theme=a; session=b==' }, { name: 'Set-Cookie', value: 'id=abc; Path=/; HttpOnly' },
    { name: 'Proxy-Authorization', value: 'sample' }, { name: 'Other', value: 'ok' }];
  assert.deepEqual(redactHeaders(h).map(f => f.value), ['theme=[REDACTED]; session=[REDACTED]', 'id=[REDACTED]; Path=/; HttpOnly', '[REDACTED]', 'ok']);
  assert.equal(h[0].value, 'theme=a; session=b==');
  const url = new URL(redactUrl('https://usr:pw@host.test/a?ToKeN=a&%74oken=b&x=%20#frag'));
  assert.equal(decodeURIComponent(url.username), '[REDACTED]');
  assert.equal(decodeURIComponent(url.password), '[REDACTED]');
  assert.equal(url.search, '?ToKeN=%5BREDACTED%5D&%74oken=%5BREDACTED%5D&x=%20');
  assert.equal(url.hash, '#frag');
  assert.equal(redactUrl('/a?z=a%20b+%26'), '/a?z=a%20b+%26');
});
test('redacts nested objects, arrays, form values and respects custom policies', () => {
  const raw = '{"items":[{"apiKey":"v","plain":1}],"password":{"x":1}}';
  assert.deepEqual(JSON.parse(redactBody(raw, 'application/problem+json; charset=UTF-8')),
    { items: [{ apiKey: '[REDACTED]', plain: 1 }], password: '[REDACTED]' });
  assert.equal(redactBody('x=1&access_token=a&secret=b', 'application/x-www-form-urlencoded'),
    'x=1&access_token=%5BREDACTED%5D&secret=%5BREDACTED%5D');
  assert.equal(redactBody(raw, 'text/plain'), raw);
  assert.equal(redactBody('{"id":1,"nested":{"id":2}}', 'application/json', { ...DEFAULT_REDACTION, bodyKeys: [/^id$/g] }),
    '{"id":"[REDACTED]","nested":{"id":"[REDACTED]"}}');
  assert.equal(redactBody('{"password":"incomplete', 'application/json'), '[REDACTED]');
});
