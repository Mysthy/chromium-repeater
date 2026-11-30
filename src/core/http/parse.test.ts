import assert from 'node:assert/strict';
import { test } from 'vitest';
import { utf8Encode, utf8Decode } from '../bytes';
import { buildRawRequest, getHeader, getHeaders, parseRequest, parseResponse, removeHeader, requestUrl, setHeader } from './parse';
import { serializeRequest, serializeResponse } from './serialize';
import type { RawRequest, RawResponse } from './types';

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

test('randomized messages (header count, case, duplicates, whitespace, obs-fold, bodies) round trip byte for byte', () => {
  let seed = 20240607;
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 8; };
  const pick = <T>(items: T[]) => items[next() % items.length];
  const names = ['Host', 'host', 'HOST', 'X-A', 'x-a', 'Content-Type', 'cOnTeNt-LeNgTh', 'Set-Cookie', 'Accept', 'X-Long-Header-Name_1'];
  const values = ['', 'v', 'a b  c', 'quoted "x"', 'a,b', 'é中', 'x;y=z'];
  for (let n = 0; n < 400; n++) {
    const eol = () => pick(['\r\n', '\n']);
    const lines: string[] = [];
    for (let h = next() % 8; h > 0; h--) {
      const space = (max: number) => ' \t'.repeat(next() % max).slice(0, next() % max);
      let line = pick(names) + space(3) + ':' + space(3) + pick(values) + space(3);
      for (let fold = next() % 3 === 0 ? 1 + (next() % 2) : 0; fold > 0; fold--) line += eol() + pick([' ', '\t', '  ']) + 'cont' + next() % 9;
      lines.push(line);
    }
    const head = lines.map(line => line + eol()).join('');
    const body = Uint8Array.from({ length: next() % 50 }, () => next() & 255);
    const startLine = pick(['GET / HTTP/1.1', 'POST /a?b=c HTTP/1.0', 'PUT http://h.test/x HTTP/1.1', 'GET /h2 HTTP/2', 'OPTIONS * HTTP/1.1']);
    const wire = new Uint8Array([...utf8Encode(startLine + eol() + head + eol()), ...body]);
    const parsed = parseRequest(wire);
    assert.ok(parsed.ok, utf8Decode(wire));
    assert.deepEqual(parsed.value.body, body);
    assert.deepEqual(serializeRequest(parsed.value), wire);
    const clone = structuredClone(parsed.value);
    assert.deepEqual(serializeRequest(clone), wire);
    const status = pick(['HTTP/1.1 200 OK', 'HTTP/1.1 404', 'HTTP/2 500 Server  Error', 'HTTP/3 204']);
    const rwire = new Uint8Array([...utf8Encode(status + eol() + head + eol()), ...body]);
    const response = parseResponse(rwire);
    assert.ok(response.ok);
    assert.deepEqual(serializeResponse(spread(response.value)), rwire);
  }
});
function spread<T extends object>(value: T): T { return { ...value }; }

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
test('byte exactness survives spread and structuredClone, and falls back to canonical when edited', () => {
  const wire = 'GET /a HTTP/1.1\nhOsT : x\nX-A:  1 \n\nbody';
  const parsed = parseRequest(wire);
  assert.ok(parsed.ok);
  const original = parsed.value;
  const viaSpread: RawRequest = { ...original };
  const viaClone = structuredClone(original);
  const viaJsonLike: RawRequest = { ...original, _wire: undefined };
  assert.equal(utf8Decode(serializeRequest(viaSpread)), wire);
  assert.equal(utf8Decode(serializeRequest(viaClone)), wire);
  assert.equal(utf8Decode(serializeRequest(viaJsonLike)), 'GET /a HTTP/1.1\r\nhOsT: x\r\nX-A: 1\r\n\r\nbody');
  // Each kind of edit invalidates the fingerprint of the clone.
  assert.equal(utf8Decode(serializeRequest({ ...viaClone, target: '/b' })), 'GET /b HTTP/1.1\r\nhOsT: x\r\nX-A: 1\r\n\r\nbody');
  assert.equal(utf8Decode(serializeRequest({ ...viaClone, method: 'POST' })).startsWith('POST /a HTTP/1.1\r\n'), true);
  assert.equal(utf8Decode(serializeRequest({ ...viaClone, version: 'HTTP/1.0' })).startsWith('GET /a HTTP/1.0\r\n'), true);
  const edited = structuredClone(original);
  edited.headers[1].value = '2';
  assert.equal(utf8Decode(serializeRequest(edited)), 'GET /a HTTP/1.1\r\nhOsT: x\r\nX-A: 2\r\n\r\nbody');
  const added = structuredClone(original);
  added.headers.push({ name: 'X-B', value: '3' });
  assert.ok(utf8Decode(serializeRequest(added)).includes('X-B: 3\r\n'));
  // The wire record is an own field that stays out of the way of header/body edits made through helpers.
  assert.ok(original._wire instanceof Object && original._wire.head instanceof Uint8Array);
  assert.ok(Object.keys(original).includes('_wire'));
  // Malformed wire info (e.g. lost typed array after JSON) is ignored.
  const broken = JSON.parse(JSON.stringify(original)) as RawRequest;
  broken.body = original.body;
  assert.equal(utf8Decode(serializeRequest(broken)), 'GET /a HTTP/1.1\r\nhOsT: x\r\nX-A: 1\r\n\r\nbody');
  const res = parseResponse('HTTP/1.1 200\nX: y\n\nz');
  assert.ok(res.ok);
  assert.equal(utf8Decode(serializeResponse(structuredClone(res.value))), 'HTTP/1.1 200\nX: y\n\nz');
  const changed: RawResponse = { ...res.value, status: 201 };
  assert.equal(utf8Decode(serializeResponse(changed)), 'HTTP/1.1 201 \r\nX: y\r\n\r\nz');
});
test('canonical serialization rejects CR, LF and NUL in start line, header names and values', () => {
  const base = (): RawRequest => ({ method: 'GET', target: '/', version: 'HTTP/1.1', headers: [{ name: 'A', value: 'b' }], body: new Uint8Array() });
  assert.ok(serializeRequest(base()).length > 0);
  for (const bad of ['\r', '\n', '\0', 'x\r\nInjected: 1']) {
    assert.throws(() => serializeRequest({ ...base(), method: 'G' + bad }));
    assert.throws(() => serializeRequest({ ...base(), target: '/' + bad }));
    assert.throws(() => serializeRequest({ ...base(), version: 'HTTP/1.1' + bad }));
    assert.throws(() => serializeRequest({ ...base(), headers: [{ name: 'A' + bad, value: 'b' }] }));
    assert.throws(() => serializeRequest({ ...base(), headers: [{ name: 'A', value: 'b' + bad }] }));
    assert.throws(() => serializeResponse({ version: 'HTTP/1.1', status: 200, reason: 'OK' + bad, headers: [], body: new Uint8Array() }));
  }
  // Edits made to a parsed (wire-backed) message are validated too.
  const parsed = parseRequest('GET / HTTP/1.1\nHost: x\n\n');
  assert.ok(parsed.ok);
  const forged = structuredClone(parsed.value);
  forged.headers[0].value = 'x\r\nX-Evil: 1';
  assert.throws(() => serializeRequest(forged));
});
test('returns errors for malformed heads and warnings for recoverable issues', () => {
  for (const bad of ['garbage', '\r\n\r\n', '', 'GET / HTTP/1.1\nno colon\n\n', 'GET / HTTP/1.1\n folded\n\n',
    'GET / HTTP/1.1\nBad Name: x\n\n', 'GET / HTTP/1.1\n: empty\n\n', 'GET / HTTP/1.1\nHost: a\rb\n\n', 'GET / HTTP/1.1\rHost: a\n\n',
    'GET / HTTP/x\n\n', 'GET / HTTP/1.1.1\n\n', 'GET /\n\n']) {
    assert.equal(parseRequest(bad).ok, false, JSON.stringify(bad));
  }
  for (const bad of ['HTTP/1.1 bad\n\n', 'HTTP/1.1 20\n\n', 'HTTP/x 200\n\n', 'HTTP/1.1 2000\n\n', 'HTTP/1.1\n\n', 'HTTP/1.1 200\nBad Name: x\n\n',
    'HTTP/1.1 200\nX: a\rb\n\n', 'HTTP/1.1 200\n folded\n\n']) {
    assert.equal(parseResponse(bad).ok, false, JSON.stringify(bad));
  }
  const r = parseRequest('POST / HTTP/1.1\r\nContent-Length: 22\nTransfer-Encoding: chunked\n\nabc');
  assert.ok(r.ok);
  assert.equal(r.warnings.length, 3);
  assert.deepEqual(r.value.body, utf8Encode('abc'));
  const noHost = parseRequest('GET / HTTP/1.1\n\n');
  assert.ok(noHost.ok);
  assert.deepEqual(noHost.warnings, ['Missing Host for HTTP/1.1']);
  assert.deepEqual(parseRequest('GET / HTTP/1.0\n\n').ok && (parseRequest('GET / HTTP/1.0\n\n') as { warnings: string[] }).warnings, []);
});
test('accepts HTTP/2 and HTTP/3 versions', () => {
  for (const version of ['HTTP/2', 'HTTP/3', 'HTTP/2.0', 'HTTP/1.0', 'HTTP/1.1']) {
    const req = parseRequest('GET / ' + version + '\r\nHost: a\r\n\r\n');
    assert.ok(req.ok, version);
    assert.equal(req.value.version, version);
    const res = parseResponse(version + ' 204\r\n\r\n');
    assert.ok(res.ok, version);
    assert.equal(res.value.version, version);
    assert.equal(res.value.status, 204);
  }
  assert.equal(parseRequest('GET / HTTP/22\r\n\r\n').ok, false);
});
test('input ending right after the headers parses with an empty body, a warning and exact round trip', () => {
  for (const [input, version] of [['GET / HTTP/1.1\r\nHost: a', 1], ['GET / HTTP/1.1\r\nHost: a\r\n', 1], ['GET / HTTP/1.1\nHost: a\n', 1],
    ['GET / HTTP/1.1', 1], ['GET / HTTP/1.1\n', 1]] as const) {
    const result = parseRequest(input);
    assert.ok(result.ok, JSON.stringify(input) + version);
    assert.equal(result.value.body.length, 0);
    assert.ok(result.warnings.some(w => /missing header terminator/i.test(w)), JSON.stringify(input));
    assert.equal(utf8Decode(serializeRequest(result.value)), input);
    assert.equal(utf8Decode(serializeRequest(structuredClone(result.value))), input);
  }
  for (const input of ['HTTP/1.1 200 OK\r\nX: y', 'HTTP/1.1 200 OK\nX: y\n', 'HTTP/1.1 200']) {
    const result = parseResponse(input);
    assert.ok(result.ok, input);
    assert.ok(result.warnings.some(w => /missing header terminator/i.test(w)));
    assert.equal(utf8Decode(serializeResponse(result.value)), input);
  }
  const terminated = parseRequest('GET / HTTP/1.1\r\nHost: a\r\n\r\n');
  assert.ok(terminated.ok);
  assert.ok(!terminated.warnings.some(w => /terminator/i.test(w)));
  assert.equal(parseRequest('GET / HTTP/1.1\r\nHost: a\r').ok, false);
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
test('requestUrl defaults to https, honours the scheme option and rejects unusable Host or target', () => {
  const req = (host: string | undefined, target = '/p?q=1'): RawRequest => ({ method: 'GET', target, version: 'HTTP/1.1',
    headers: host === undefined ? [] : [{ name: 'host', value: host }], body: new Uint8Array() });
  assert.equal(requestUrl(req('a.test')).href, 'https://a.test/p?q=1');
  assert.equal(requestUrl(req('a.test:8080'), { scheme: 'http' }).href, 'http://a.test:8080/p?q=1');
  assert.equal(requestUrl(req('a.test'), {}).protocol, 'https:');
  assert.throws(() => requestUrl(req(undefined)));
  assert.throws(() => requestUrl(req('')));
  assert.throws(() => requestUrl(req('user@a.test')));
  assert.throws(() => requestUrl(req('a.test/evil')));
  assert.throws(() => requestUrl(req('a.test\\evil')));
  assert.throws(() => requestUrl(req('a.test', 'noslash')));
  assert.equal(requestUrl(req(undefined, 'HTTP://Abs.test/x')).href, 'http://abs.test/x');
});
test('buildRawRequest puts a new Host first and keeps the position of an existing one', () => {
  const body = new Uint8Array();
  const built = buildRawRequest({ method: 'GET', url: 'https://a.test:444/x', headers: [{ name: 'X-A', value: '1' }, { name: 'X-B', value: '2' }], body });
  assert.deepEqual(built.headers.map(h => h.name), ['Host', 'X-A', 'X-B']);
  assert.equal(built.headers[0].value, 'a.test:444');
  const existing = buildRawRequest({ method: 'GET', url: 'https://a.test/x', headers: [{ name: 'X-A', value: '1' }, { name: 'HOST', value: 'old' }], body });
  assert.deepEqual(existing.headers, [{ name: 'X-A', value: '1' }, { name: 'Host', value: 'a.test' }]);
  assert.equal(buildRawRequest({ method: 'GET', url: 'https://a.test', headers: [], body }).target, '/');
});
