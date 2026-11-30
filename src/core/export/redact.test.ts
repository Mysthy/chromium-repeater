import assert from 'node:assert/strict';
import { test } from 'vitest';
import { DEFAULT_REDACTION, redactBody, redactHeaders, redactUrl, redactUrlsInText, type RedactionPolicy } from './redact';

const M = '%5BREDACTED%5D';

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
  assert.equal(redactBody('{"id":1,"nested":{"id":2}}', 'application/json', { ...DEFAULT_REDACTION, bodyKeys: [/^id$/g] }),
    '{"id":"[REDACTED]","nested":{"id":"[REDACTED]"}}');
  assert.equal(redactBody('{"password":"incomplete', 'application/json'), '[REDACTED]');
});
test('redacts URL fragments that carry OAuth style parameters', () => {
  assert.equal(redactUrl('https://app.test/cb#access_token=abc&token_type=bearer&state=xyz'),
    'https://app.test/cb#access_token=' + M + '&token_type=bearer&state=xyz');
  assert.equal(redactUrl('https://app.test/cb#id_token=a.b.c&expires_in=3600'), 'https://app.test/cb#id_token=' + M + '&expires_in=3600');
  assert.equal(redactUrl('/cb?code=1&x=2#access_token=t&refresh_token=r'), '/cb?code=' + M + '&x=2#access_token=' + M + '&refresh_token=' + M);
  assert.equal(redactUrl('https://app.test/#/callback?access_token=abc&x=1'), 'https://app.test/#/callback?access_token=' + M + '&x=1');
  assert.equal(redactUrl('https://app.test/a#section-2'), 'https://app.test/a#section-2');
  assert.equal(redactUrl('https://app.test/a#state=ok'), 'https://app.test/a#state=ok');
  assert.equal(redactUrl('https://app.test/a#/path/x=y'), 'https://app.test/a#/path/x=y');
  // A "?" after the "#" belongs to the fragment, not the query.
  assert.equal(redactUrl('https://app.test/a#x?token=1'), 'https://app.test/a#x?token=' + M);
  const loc = redactHeaders([{ name: 'Location', value: 'https://app.test/cb#access_token=abc' }]);
  assert.equal(loc[0].value, 'https://app.test/cb#access_token=' + M);
});
test('HTTP/2 :path pseudo-header and other URL-valued headers go through query redaction', () => {
  const out = redactHeaders([{ name: ':path', value: '/api?token=abc&x=1' }, { name: ':PATH', value: '/a?access_token=z#access_token=y' },
    { name: ':authority', value: 'example.test' }, { name: 'Referer', value: 'https://a.test/?api_key=k' },
    { name: 'Content-Location', value: '/x?secret=s' }, { name: 'Location', value: '/y?code=c' }, { name: 'X-Other', value: '/z?token=keep' }]);
  assert.deepEqual(out.map(h => h.value), ['/api?token=' + M + '&x=1', '/a?access_token=' + M + '#access_token=' + M, 'example.test',
    'https://a.test/?api_key=' + M, '/x?secret=' + M, '/y?code=' + M, '/z?token=keep']);
  assert.deepEqual(out.map(h => h.name), [':path', ':PATH', ':authority', 'Referer', 'Content-Location', 'Location', 'X-Other']);
});
test('multiple Set-Cookie fields (as separate headers or newline joined) keep names and attributes only', () => {
  const out = redactHeaders([
    { name: 'Set-Cookie', value: 'a=1; Path=/; Secure\nb=2; HttpOnly\r\nc=3' },
    { name: 'set-cookie', value: 'd=4; Expires=Wed, 21 Oct 2026 07:28:00 GMT' },
    { name: 'Set-Cookie', value: 'novalue' },
    { name: 'Cookie', value: 'a=1;b=2; c' },
  ]);
  assert.equal(out[0].value, 'a=[REDACTED]; Path=/; Secure\nb=[REDACTED]; HttpOnly\nc=[REDACTED]');
  assert.equal(out[1].value, 'd=[REDACTED]; Expires=Wed, 21 Oct 2026 07:28:00 GMT');
  assert.equal(out[2].value, '[REDACTED]');
  assert.equal(out[3].value, 'a=[REDACTED];b=[REDACTED];[REDACTED]');
  assert.deepEqual(out.map(h => h.name), ['Set-Cookie', 'set-cookie', 'Set-Cookie', 'Cookie']);
});
test('form bodies match keys after "+" and percent decoding, and keep other bytes', () => {
  assert.equal(redactBody('pass+word=hunter&name=x+y&access%5Ftoken=t&Api-Key=k&a=1', 'application/x-www-form-urlencoded; charset=utf-8'),
    'pass+word=' + M + '&name=x+y&access%5Ftoken=' + M + '&Api-Key=' + M + '&a=1');
  assert.equal(redactBody('flag&password&x=1', 'application/x-www-form-urlencoded'), 'flag&password&x=1');
  assert.equal(redactBody('password=a&password=b', 'application/x-www-form-urlencoded'), 'password=' + M + '&password=' + M);
  assert.equal(redactBody('', 'application/x-www-form-urlencoded'), '');
  assert.equal(redactUrl('/p?pass+word=1&session+id=2&sessionid=3&ke%79=4'), '/p?pass+word=1&session+id=2&sessionid=' + M + '&ke%79=' + M);
});
test('JSON bodies: top-level arrays, scalars, nested containers, unicode and invalid input', () => {
  assert.deepEqual(JSON.parse(redactBody('[{"password":"a","n":1},{"token":["x"]},"plain",3,null]', 'application/json')),
    [{ password: '[REDACTED]', n: 1 }, { token: '[REDACTED]' }, 'plain', 3, null]);
  assert.deepEqual(JSON.parse(redactBody('[[{"secret":1}]]', 'application/vnd.api+json')), [[{ secret: '[REDACTED]' }]]);
  assert.equal(redactBody('"just a string"', 'application/json'), '"just a string"');
  assert.equal(redactBody('42', 'application/json'), '42');
  assert.deepEqual(JSON.parse(redactBody('{"é":"keep","Authorization":"x","user":{"sessionToken":"y","name":"n"}}', 'APPLICATION/JSON')),
    { 'é': 'keep', Authorization: '[REDACTED]', user: { sessionToken: '[REDACTED]', name: 'n' } });
  assert.equal(redactBody('not json at all', 'application/json'), '[REDACTED]');
});
test('policy overrides replace the defaults for headers, query parameters and body keys', () => {
  const policy: RedactionPolicy = { headerNames: ['X-Custom'], queryParams: ['custom'], bodyKeys: [/^custom$/] };
  const out = redactHeaders([{ name: 'x-custom', value: 'v' }, { name: 'Authorization', value: 'Bearer abc' }, { name: 'Cookie', value: 'a=b' }], policy);
  assert.deepEqual(out.map(h => h.value), ['[REDACTED]', 'Bearer abc', 'a=b']);
  assert.equal(redactUrl('/a?custom=1&token=2', policy), '/a?custom=' + M + '&token=2');
  assert.equal(redactUrl('/a#custom=1&token=2', policy), '/a#custom=' + M + '&token=2');
  assert.deepEqual(JSON.parse(redactBody('{"custom":1,"password":2}', 'application/json', policy)), { custom: '[REDACTED]', password: 2 });
  assert.equal(redactBody('custom=1&password=2', 'application/x-www-form-urlencoded', policy), 'custom=' + M + '&password=2');
  const none: RedactionPolicy = { headerNames: [], queryParams: [], bodyKeys: [] };
  assert.deepEqual(redactHeaders([{ name: 'Authorization', value: 'x' }], none), [{ name: 'Authorization', value: 'x' }]);
  assert.equal(redactUrl('/a?token=1', none), '/a?token=1');
  assert.equal(redactBody('{"password":"x"}', 'application/json', none), '{"password":"x"}');
});
test('bodies with missing, unknown or text/plain MIME are sniffed for JSON and form data', () => {
  for (const mime of ['', 'text/plain', 'text/plain; charset=utf-8', 'application/octet-stream', 'application/x-unknown', 'text/html']) {
    assert.deepEqual(JSON.parse(redactBody('{"password":"p","ok":1}', mime)), { password: '[REDACTED]', ok: 1 }, mime);
    assert.deepEqual(JSON.parse(redactBody('  [{"token":"t"}]\n', mime)), [{ token: '[REDACTED]' }], mime);
    assert.equal(redactBody('user=a&password=b&x=1', mime), 'user=a&password=' + M + '&x=1', mime);
    assert.equal(redactBody('access_token=abc\n', mime), 'access_token=' + M + '\n', mime);
  }
  // Truncated JSON-looking text containing a sensitive key cannot be scrubbed field by field.
  assert.equal(redactBody('{"user":"a","password":"incomplete', ''), '[REDACTED]');
  assert.equal(redactBody('{"user":"a","note":"incomplete', 'text/plain'), '{"user":"a","note":"incomplete');
  // Ordinary text is untouched.
  for (const text of ['hello world', '<html><body>a=b&password=c</body></html>', 'line one\nline two=3', 'x = 1', '', 'a=b c&password=d', '[INFO] started']) {
    assert.equal(redactBody(text, 'text/plain'), text, text);
  }
  assert.equal(redactBody('{"a":1}', 'text/css'), '{"a":1}');
});
test('URL-like substrings in free text are redacted', () => {
  assert.equal(redactUrlsInText('net::ERR_FAILED at https://u:p@a.test/x?token=abc&y=1#access_token=z.'),
    'net::ERR_FAILED at https://' + M + ':' + M + '@a.test/x?token=' + M + '&y=1#access_token=' + M + '.');
  assert.equal(redactUrlsInText('failed (wss://a.test/s?api_key=k), retry'), 'failed (wss://a.test/s?api_key=' + M + '), retry');
  assert.equal(redactUrlsInText('GET /v1/items?password=p failed'), 'GET /v1/items?password=' + M + ' failed');
  assert.equal(redactUrlsInText('no urls here: a=b, token=visible'), 'no urls here: a=b, token=visible');
  assert.equal(redactUrlsInText('see https://a.test/ok'), 'see https://a.test/ok');
  assert.equal(redactUrlsInText(redactUrlsInText('x https://a.test/?key=1')), 'x https://a.test/?key=' + M);
});
