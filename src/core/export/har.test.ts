import assert from 'node:assert/strict';
import { test } from 'vitest';
import { exchange } from '../../test/exchange';
import { utf8Encode } from '../bytes';
import { exportHar, type ExportEntry, type ExportOptions } from './har';
import { exportJson } from './json';

const opts: ExportOptions = { includeBodies: true, creator: { name: 'test', version: '1' } };
const rows: ExportEntry[] = [
  { exchange: exchange({ kind: 'capture-gap', gap: { reason: 'restart', from: 10 } }) },
  { exchange: exchange({
    method: 'POST', url: 'https://example.test/a?token=sampleprivate',
    requestHeaders: [{ name: 'Authorization', value: 'sampleprivate' }, { name: 'Content-Type', value: 'application/json' }],
    responseHeaders: [{ name: 'Location', value: '/b?token=sampleprivate' }], flags: ['redirect'],
    requestBody: { state: 'captured' }, responseBody: { state: 'captured', mimeType: 'application/octet-stream' },
  }), requestBody: utf8Encode('{"password":"sampleprivate"}'), responseBody: Uint8Array.of(0, 255) },
  { exchange: exchange({ responseBody: { state: 'evicted-lru' } }), responseBody: utf8Encode('stale') },
];
async function* entries() { yield* rows; }
async function chunks(stream: AsyncIterable<string>) {
  const result = [];
  for await (const chunk of stream) result.push(chunk);
  return result;
}
test('HAR 1.2 streams valid entries with required fields and default redaction', async () => {
  const data = await chunks(exportHar(entries(), opts));
  assert.equal(data.length, 4);
  const text = data.join('');
  assert.ok(!text.includes('sampleprivate'));
  const { log } = JSON.parse(text);
  assert.equal(log.version, '1.2');
  assert.deepEqual(log.creator, opts.creator);
  const [first, second] = log.entries;
  assert.equal(log.entries.length, 2);
  assert.equal(first.startedDateTime, new Date(100).toISOString());
  assert.equal(first.time, 40);
  assert.deepEqual(first.cache, {});
  assert.deepEqual(first.timings, { send: 0, wait: 40, receive: 0 });
  assert.equal(first._source, 'cdp');
  assert.deepEqual(first._flags, ['redirect']);
  for (const part of [first.request, first.response]) {
    for (const key of ['cookies', 'headers', 'httpVersion', 'headersSize', 'bodySize']) assert.ok(key in part, key);
  }
  assert.equal(first.request.queryString[0].value, '[REDACTED]');
  assert.deepEqual(JSON.parse(first.request.postData.text), { password: '[REDACTED]' });
  assert.equal(first.response.content._bodyOmitted, 'redaction');
  assert.equal(first.response.content.text, undefined);
  assert.equal(first.response.content.size, 2);
  assert.equal(second.response.content.text, undefined);
  assert.equal(second.response.content._bodyState, 'evicted-lru');
});
test('JSON includes capture gaps and both formats honor opt-out and body exclusion', async () => {
  for (const exporter of [exportHar, exportJson]) {
    const data = (await chunks(exporter(entries(), { ...opts, redact: false }))).join('');
    assert.ok(data.includes('sampleprivate'));
    assert.ok(data.includes('\\"password\\":\\"sampleprivate\\"'));
    const without = (await chunks(exporter(entries(), { ...opts, includeBodies: false }))).join('');
    assert.ok(!without.includes('"text":'));
    assert.ok(!without.includes('sampleprivate'));
  }
  const data = await chunks(exportJson(entries(), opts));
  assert.equal(data.length, 5);
  const file = JSON.parse(data.join(''));
  assert.equal(file.format, 'chromium-repeater/v1');
  assert.equal(file.entries[0].kind, 'capture-gap');
  assert.equal(file.entries[1].responseBody.text, undefined);
  assert.equal(file.entries[1].responseBody._bodyOmitted, 'redaction');
  assert.ok(!data.join('').includes('sampleprivate'));
});
test('header is available before reading upstream, cancellation closes the iterator', async () => {
  for (const exporter of [exportHar, exportJson]) {
    let reads = 0, closed = false;
    async function* source() { try { reads++; yield rows[1]; reads++; yield rows[2]; } finally { closed = true; } }
    const stream = exporter(source(), opts);
    await stream.next();
    assert.equal(reads, 0);
    await stream.next();
    assert.equal(reads, 1);
    await stream.return(undefined);
    assert.equal(closed, true);
    const empty = JSON.parse((await chunks(exporter((async function* () {})(), opts))).join(''));
    assert.deepEqual((empty.log ?? empty).entries, []);
  }
});

test('binary bytes survive unredacted export even when a server labels them as text', async () => {
  const bytes = Uint8Array.of(0xff, 0x00);
  async function* source() {
    yield { exchange: exchange({ responseBody: { state: 'captured', mimeType: 'text/plain' } }), responseBody: bytes };
  }
  const { log } = JSON.parse((await chunks(exportHar(source(), { ...opts, redact: false }))).join(''));
  assert.equal(log.entries[0].response.content.encoding, 'base64');
  assert.equal(log.entries[0].response.content.text, '/wA=');
});

async function* from(...items: ExportEntry[]) { yield* items; }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const harEntries = async (items: ExportEntry[], options: ExportOptions = opts) =>
  (JSON.parse((await chunks(exportHar(from(...items), options))).join('')) as { log: { entries: Json[] } }).log.entries;

test('every HAR entry carries the required HAR 1.2 fields, even for bare exchanges', async () => {
  const [entry] = await harEntries([{ exchange: exchange() }]);
  for (const key of ['startedDateTime', 'time', 'request', 'response', 'cache', 'timings']) assert.ok(key in entry, key);
  for (const key of ['method', 'url', 'httpVersion', 'cookies', 'headers', 'queryString', 'headersSize', 'bodySize']) {
    assert.ok(key in entry.request, 'request.' + key);
  }
  for (const key of ['status', 'statusText', 'httpVersion', 'cookies', 'headers', 'content', 'redirectURL', 'headersSize', 'bodySize']) {
    assert.ok(key in entry.response, 'response.' + key);
  }
  for (const key of ['size', 'mimeType']) assert.ok(key in entry.response.content, 'content.' + key);
  assert.ok(Array.isArray(entry.request.headers) && Array.isArray(entry.request.cookies) && Array.isArray(entry.request.queryString));
  assert.equal(typeof entry.time, 'number');
  assert.ok(!Number.isNaN(Date.parse(entry.startedDateTime)));
  assert.equal(entry.response.status, 200);
  assert.equal(entry.response.redirectURL, '');
  // A failed exchange without response data still produces a valid entry.
  const [failed] = await harEntries([{ exchange: exchange({ status: undefined, statusText: undefined, responseHeaders: undefined, endedAt: undefined,
    httpVersion: undefined, url: 'not a url', error: 'net::ERR_FAILED' }) }]);
  assert.equal(failed.response.status, 0);
  assert.equal(failed.response.statusText, '');
  assert.deepEqual(failed.response.headers, []);
  assert.deepEqual(failed.request.queryString, []);
  assert.equal(failed.time, 0);
  assert.equal(failed._error, 'net::ERR_FAILED');
});
test('postData and content text exist only when a body was captured and bodies are included', async () => {
  const body = utf8Encode('hello');
  const states = ['none', 'pending', 'skipped-mime', 'skipped-too-large', 'unavailable-redirect', 'error', 'evicted-lru'] as const;
  for (const state of states) {
    const [entry] = await harEntries([{ exchange: exchange({ method: 'POST', requestBody: { state }, responseBody: { state, mimeType: 'text/plain' } }),
      requestBody: body, responseBody: body }]);
    assert.ok(!('postData' in entry.request), state);
    assert.equal(entry.response.content.text, undefined, state);
    assert.equal(entry.response.content._bodyState, state);
    assert.equal(entry.request._bodyState, state);
  }
  const captured = { exchange: exchange({ method: 'POST', requestBody: { state: 'captured', mimeType: 'text/plain' }, responseBody: { state: 'captured', mimeType: 'text/plain' } }) };
  // Captured state but no bytes available: still nothing to export.
  const [missing] = await harEntries([captured]);
  assert.ok(!('postData' in missing.request));
  assert.equal(missing.response.content.text, undefined);
  const [present] = await harEntries([{ ...captured, requestBody: body, responseBody: body }], { ...opts, redact: false });
  assert.equal(present.request.postData.text, 'hello');
  assert.equal(present.request.postData.mimeType, 'text/plain');
  assert.equal(present.response.content.text, 'hello');
  const [without] = await harEntries([{ ...captured, requestBody: body, responseBody: body }], { ...opts, includeBodies: false });
  assert.ok(!('postData' in without.request));
  assert.equal(without.response.content.text, undefined);
  assert.equal(without.response.content._bodyState, 'captured');
});
test('unredacted binary request bodies are base64 encoded', async () => {
  const bytes = Uint8Array.of(0, 1, 2, 255, 254);
  const [entry] = await harEntries([{ exchange: exchange({ method: 'POST', requestBody: { state: 'captured', mimeType: 'application/octet-stream' } }), requestBody: bytes }], { ...opts, redact: false });
  assert.equal(entry.request.postData.encoding, 'base64');
  assert.equal(entry.request.postData.text, 'AAEC//4=');
  assert.equal(entry.request.postData.mimeType, 'application/octet-stream');
  const [labelled] = await harEntries([{ exchange: exchange({ method: 'POST', requestHeaders: [{ name: 'content-type', value: 'image/png' }],
    requestBody: { state: 'captured' } }), requestBody: Uint8Array.of(1, 2, 3) }], { ...opts, redact: false });
  assert.equal(labelled.request.postData.encoding, 'base64');
  assert.equal(labelled.request.postData.mimeType, 'image/png');
});
test('output chunks: header, one chunk per exchange, footer; JSON capture gaps keep their own chunk', async () => {
  const items: ExportEntry[] = [{ exchange: exchange({ id: 'a' }) }, { exchange: exchange({ kind: 'capture-gap', gap: { reason: 'x', from: 1 } }) },
    { exchange: exchange({ id: 'b' }) }, { exchange: exchange({ id: 'c' }) }];
  const har = await chunks(exportHar(from(...items), opts));
  assert.equal(har.length, 5);
  assert.ok(har[0].startsWith('{"log":{"version":"1.2"') && har[0].endsWith('"entries":['));
  assert.equal(har[har.length - 1], ']}}');
  for (const chunk of har.slice(1, -1)) assert.doesNotThrow(() => JSON.parse(chunk.replace(/^,/, '')));
  assert.ok(har[2].startsWith(',') && !har[1].startsWith(','));
  assert.equal(JSON.parse(har.join('')).log.entries.length, 3);
  const json = await chunks(exportJson(from(...items), opts));
  assert.equal(json.length, 6);
  assert.equal(json[0], '{"format":"chromium-repeater/v1","entries":[');
  assert.equal(json[json.length - 1], ']}');
  assert.ok(json[2].startsWith(','));
  assert.equal(JSON.parse(json.join('')).entries.length, 4);
});
test('exportJson redacts metadata and omits bodies of ambiguous type', async () => {
  const leaky: ExportEntry = {
    exchange: exchange({
      url: 'https://a.test/x?token=sampleprivate#access_token=sampleprivate',
      requestHeaders: [{ name: ':path', value: '/x?token=sampleprivate' }, { name: 'Cookie', value: 'sid=sampleprivate' }],
      responseHeaders: [{ name: 'Set-Cookie', value: 'a=sampleprivate; Path=/\nb=sampleprivate' }, { name: 'Location', value: 'https://a.test/cb#access_token=sampleprivate' }],
      error: 'net::ERR_ABORTED https://a.test/x?api_key=sampleprivate',
      requestBody: { state: 'captured' }, responseBody: { state: 'captured', mimeType: 'text/plain' },
    }),
    requestBody: utf8Encode('{"password":"sampleprivate"}'), responseBody: utf8Encode('user=a&password=sampleprivate'),
  };
  for (const exporter of [exportJson, exportHar]) {
    const text = (await chunks(exporter(from(leaky), { includeBodies: true, creator: opts.creator }))).join('');
    assert.ok(!text.includes('sampleprivate'), exporter.name);
    assert.ok(text.includes('REDACTED'));
    const passthrough = (await chunks(exporter(from(leaky), { ...opts, redact: false }))).join('');
    assert.ok(passthrough.includes('sampleprivate'));
    assert.ok(passthrough.includes('api_key=sampleprivate'));
  }
  const file = JSON.parse((await chunks(exportJson(from(leaky), opts))).join(''));
  assert.equal(file.entries[0].error, 'net::ERR_ABORTED https://a.test/x?api_key=%5BREDACTED%5D');
  assert.equal(file.entries[0].responseBody.text, undefined);
  assert.equal(file.entries[0].responseBody._bodyOmitted, 'redaction');
  assert.equal(file.entries[0].requestBody.text, undefined);
  assert.equal(file.entries[0].requestBody._bodyOmitted, 'redaction');
  // Redaction is applied to a copy: the caller's exchange keeps its original values.
  assert.ok(leaky.exchange.url.includes('sampleprivate'));
  assert.equal(leaky.exchange.error, 'net::ERR_ABORTED https://a.test/x?api_key=sampleprivate');
});
