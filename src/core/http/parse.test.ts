import assert from 'node:assert/strict';
import { test } from 'vitest';
import { utf8Encode, utf8Decode } from '../bytes';
import { buildRawRequest, getHeader, getHeaders, parseRequest, parseResponse, removeHeader, requestUrl, setHeader } from './parse';
import { serializeRequest, serializeResponse } from './serialize';

test('round trips mixed line endings, unusual whitespace, duplicate fields and arbitrary body bytes', () => {
  let seed = 941;
  function next() { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; }
  for (let n = 0; n < 240; n++) {
    const eol = () => (next() >>> 16) % 2 ? '\n' : '\r\n';
    const fields = ['hOsT \t: localhost  ', 'X-Item:first', 'x-item:\tsecond', '\tcontinued'];
    const head = fields.map(h => h + eol()).join('') + eol();
    const body = Uint8Array.from({ length: n }, () => next() >>> 24);
    if (n >= 4) body.set([13, 10, 13, 10]);
    const wire = (line: string) => new Uint8Array([...utf8Encode(line + eol() + head), ...body]);
    const req = wire('POST http://localhost/messages HTTP/1.1');
    const result = parseRequest(req);
    assert.ok(result.ok);
    assert.deepEqual(result.value.body, body);
    assert.deepEqual(getHeaders(result.value.headers, 'X-item'), ['first', 'second continued']);
    assert.deepEqual(serializeRequest(result.value), req);
    const res = wire(n % 2 ? 'HTTP/1.1 200' : 'HTTP/1.0 200 OK');
    const response = parseResponse(res);
    assert.ok(response.ok);
    assert.deepEqual(serializeResponse(response.value), res);
  }
});

test('retains non-UTF8 wire bytes and takes ownership of input', () => {
  const bytes = Uint8Array.from([...utf8Encode('HTTP/1.1 200\nX: '), 255, 10, 10, 254]);
  const original = bytes.slice();
  const res = parseResponse(bytes);
  assert.ok(res.ok);
  bytes.fill(1);
  assert.deepEqual(serializeResponse(res.value), original);
});
test('editing headers, body or status switches to canonical serialization', () => {
  const res = parseResponse('HTTP/1.1 200\nx \t: y\n\nabc');
  assert.ok(res.ok);
  res.value.body[1] = 100;
  assert.equal(utf8Decode(serializeResponse(res.value)), 'HTTP/1.1 200 \r\nx: y\r\n\r\nadc');
  res.value.reason = 'OK';
  res.value.headers[0].value = 'changed';
  assert.equal(utf8Decode(serializeResponse(res.value)), 'HTTP/1.1 200 OK\r\nx: changed\r\n\r\nadc');
});
test('returns errors for malformed heads and warnings for recoverable issues', () => {
  for (const bad of ['garbage', '\r\n\r\n', 'GET / HTTP/1.1\nno colon\n\n', 'GET / HTTP/1.1\n folded\n\n']) {
    assert.equal(parseRequest(bad).ok, false);
  }
  assert.equal(parseResponse('HTTP/1.1 bad\n\n').ok, false);
  const r = parseRequest('POST / HTTP/1.1\r\nContent-Length: 22\nTransfer-Encoding: chunked\n\nabc');
  assert.ok(r.ok);
  assert.equal(r.warnings.length, 3);
  assert.deepEqual(r.value.body, utf8Encode('abc'));
});
test('URL and header helpers preserve authority, duplicates, and ordering', () => {
  const req = buildRawRequest({ method: 'POST', url: 'http://[::1]:8080/a?b=1#frag', headers: [], body: utf8Encode('é') });
  assert.equal(req.target, '/a?b=1');
  assert.equal(requestUrl(req, { scheme: 'http' }).href, 'http://[::1]:8080/a?b=1');
  req.target = '//other/path';
  assert.equal(requestUrl(req).host, '[::1]:8080');
  req.target = 'https://example.test/z';
  assert.equal(requestUrl(req).href, req.target);
  const headers = [{ name: 'x', value: '1' }, { name: 'Y', value: '2' }, { name: 'X', value: '3' }];
  assert.equal(getHeader(headers, 'X'), '1');
  assert.deepEqual(setHeader(headers, 'X', '4'), [{ name: 'X', value: '4' }, headers[1]]);
  assert.deepEqual(removeHeader(headers, 'x'), [headers[1]]);
});
