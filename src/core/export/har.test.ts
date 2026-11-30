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
  assert.equal(first.response.content.encoding, 'base64');
  assert.equal(first.response.content.text, 'AP8=');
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
  assert.equal(file.entries[1].responseBody.text, 'AP8=');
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

test('binary bytes survive export even when a server labels them as text', async () => {
  const bytes = Uint8Array.of(0xff, 0x00);
  async function* source() {
    yield { exchange: exchange({ responseBody: { state: 'captured', mimeType: 'text/plain' } }), responseBody: bytes };
  }
  const { log } = JSON.parse((await chunks(exportHar(source(), opts))).join(''));
  assert.equal(log.entries[0].response.content.encoding, 'base64');
  assert.equal(log.entries[0].response.content.text, '/wA=');
});
