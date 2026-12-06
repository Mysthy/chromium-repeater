import assert from 'node:assert/strict';
import { test } from 'vitest';
import { base64Encode, utf8Decode, utf8Encode } from '../bytes';
import { parseForwardedResponse, renderPausedResponse } from './response';

test('renderPausedResponse produces a status line, headers and a blank-line terminator with no body', () => {
  const raw = renderPausedResponse({
    status: 200, statusText: 'OK',
    headers: [{ name: 'Content-Type', value: 'text/plain' }],
  });
  assert.equal(raw, 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n');
});

test('renderPausedResponse decodes a base64 body and appends it after the head', () => {
  const raw = renderPausedResponse({
    status: 200, statusText: 'OK',
    headers: [{ name: 'Content-Type', value: 'text/plain' }],
    bodyB64: base64Encode(utf8Encode('hello')),
  });
  assert.ok(raw.endsWith('\r\n\r\nhello'));
});

test('render then parse round-trips the status code, headers and body', () => {
  const raw = renderPausedResponse({
    status: 201, statusText: 'Created',
    headers: [{ name: 'X-A', value: '1' }, { name: 'X-B', value: '2' }],
    bodyB64: base64Encode(utf8Encode('{"ok":true}')),
  });
  const res = parseForwardedResponse(raw);
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.responseCode, 201);
  assert.deepEqual(res.responseHeaders, [{ name: 'X-A', value: '1' }, { name: 'X-B', value: '2' }]);
  assert.equal(utf8Decode(Buffer.from(res.body, 'base64')), '{"ok":true}');
});

test('parseForwardedResponse returns the edited headers and a base64 body', () => {
  const res = parseForwardedResponse('HTTP/1.1 403 Forbidden\r\nX-Edited: yes\r\n\r\nnope');
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.responseCode, 403);
  assert.deepEqual(res.responseHeaders, [{ name: 'X-Edited', value: 'yes' }]);
  assert.equal(utf8Decode(Buffer.from(res.body, 'base64')), 'nope');
});

test('parseForwardedResponse keeps a body that itself contains CRLFs', () => {
  const body = 'line1\r\nline2\r\n';
  const res = parseForwardedResponse('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n' + body);
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(utf8Decode(Buffer.from(res.body, 'base64')), body);
});

test('parseForwardedResponse folds a continuation header onto the preceding field', () => {
  const res = parseForwardedResponse('HTTP/1.1 200 OK\r\nX-Long: a\r\n b\r\n\r\n');
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.deepEqual(res.responseHeaders, [{ name: 'X-Long', value: 'a b' }]);
});

test('parseForwardedResponse reports an empty-body response as an empty string', () => {
  const res = parseForwardedResponse('HTTP/1.1 204 No Content\r\n\r\n');
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.body, '');
});

test('parseForwardedResponse reports a parse error instead of throwing', () => {
  const res = parseForwardedResponse('not a status line\r\n\r\n');
  assert.equal(res.ok, false);
});
