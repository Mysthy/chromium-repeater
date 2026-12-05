import assert from 'node:assert/strict';
import { test } from 'vitest';
import { base64Encode, utf8Decode, utf8Encode } from '../bytes';
import { buildContinueParams, renderPausedRaw } from './edit';

test('renderPausedRaw produces an origin-form message with a Host header', () => {
  const raw = renderPausedRaw({
    method: 'GET',
    url: 'https://example.com/a/b?q=1',
    headers: [{ name: 'Accept', value: '*/*' }],
  });
  assert.equal(raw, 'GET /a/b?q=1 HTTP/1.1\r\nHost: example.com\r\nAccept: */*\r\n\r\n');
});

test('renderPausedRaw decodes a base64 body', () => {
  const raw = renderPausedRaw({
    method: 'POST',
    url: 'https://h/x',
    headers: [{ name: 'Content-Type', value: 'text/plain' }],
    postDataB64: base64Encode(utf8Encode('hello')),
  });
  assert.ok(raw.endsWith('\r\n\r\nhello'));
});

test('buildContinueParams returns an absolute url, method, headers and base64 body', () => {
  const res = buildContinueParams('POST /submit?a=1 HTTP/1.1\r\nHost: api.example.com\r\nX-Edited: yes\r\n\r\nbody', { scheme: 'https' });
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.params.url, 'https://api.example.com/submit?a=1');
  assert.equal(res.params.method, 'POST');
  assert.deepEqual(res.params.headers, [{ name: 'Host', value: 'api.example.com' }, { name: 'X-Edited', value: 'yes' }]);
  assert.equal(utf8Decode(Buffer.from(res.params.postData!, 'base64')), 'body');
});

test('buildContinueParams keeps the paused scheme for an origin-form target', () => {
  const res = buildContinueParams('GET / HTTP/1.1\r\nHost: plain.test\r\n\r\n', { scheme: 'http' });
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.params.url, 'http://plain.test/');
  assert.equal(res.params.postData, undefined);
});

test('buildContinueParams reports a parse error instead of throwing', () => {
  const res = buildContinueParams('not a request line\r\n\r\n', { scheme: 'https' });
  assert.equal(res.ok, false);
});

test('buildContinueParams rejects a request with no Host and an origin-form target', () => {
  const res = buildContinueParams('GET /x HTTP/1.1\r\n\r\n', { scheme: 'https' });
  assert.equal(res.ok, false);
});
