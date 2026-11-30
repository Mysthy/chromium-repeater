import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { utf8Decode } from '../../core/bytes';
import { mergeSettings, type Settings } from '../../shared/settings';
import { CdpCorrelator, parseHeadersText, type CdpEvent } from './cdp-correlator';
import type { CapturedExchange, CorrelatorAction } from './types';

const fixture = (name: string): CdpEvent[] =>
  JSON.parse(readFileSync(new URL(`./__fixtures__/${name}.json`, import.meta.url), 'utf8'));

const scoped = (host: string, extra: Partial<Settings> = {}) =>
  mergeSettings({ scope: { include: [{ enabled: true, protocol: 'any', host }], exclude: [] }, ...extra });

interface Run {
  correlator: CdpCorrelator;
  rows: Map<string, CapturedExchange>;
  actions: CorrelatorAction[];
  reads: Extract<CorrelatorAction, { type: 'read-response-body' | 'read-request-body' }>[];
  stored: Extract<CorrelatorAction, { type: 'store-body' }>[];
}

function feed(events: CdpEvent[], settings: Settings = mergeSettings({}), now = () => 5000): Run {
  const correlator = new CdpCorrelator({ recordingId: 'rec', tabId: 7, settings, now });
  const run: Run = { correlator, rows: new Map(), actions: [], reads: [], stored: [] };
  for (const event of events) absorb(run, correlator.handle(event));
  return run;
}
function absorb(run: Run, actions: CorrelatorAction[]): void {
  for (const action of actions) {
    run.actions.push(action);
    if (action.type === 'upsert') run.rows.set(action.exchange.id, action.exchange);
    else if (action.type === 'store-body') run.stored.push(action);
    else run.reads.push(action);
  }
}
const row = (run: Run, id: string): CapturedExchange => {
  const found = run.rows.get(id);
  if (!found) throw new Error(`no row ${id}; have ${[...run.rows.keys()].join(', ')}`);
  return found;
};

describe('CdpCorrelator: simple GET', () => {
  it('builds the row, prefers extra headers (cookies kept) and splits Set-Cookie', () => {
    const run = feed(fixture('simple-get'));
    expect([...run.rows.keys()]).toEqual(['rec:main:1.1:0']);
    const ex = row(run, 'rec:main:1.1:0');
    expect(ex).toMatchObject({
      kind: 'exchange', source: 'cdp', tabId: 7, recordingId: 'rec', method: 'GET', status: 200, statusText: 'OK',
      url: 'https://app.example.test/index.html', host: 'app.example.test', httpVersion: 'HTTP/2',
      mimeType: 'text/html', resourceType: 'Document', requestHeadersSource: 'cdp-extra',
      responseHeadersSource: 'cdp-extra', inScope: true, remoteAddress: '203.0.113.7:443',
    });
    expect(ex.requestHeaders).toEqual([
      { name: 'Accept', value: 'text/html' }, { name: 'User-Agent', value: 'UA' }, { name: 'Cookie', value: 'sid=abc' },
    ]);
    expect(ex.responseHeaders!.filter(h => h.name === 'Set-Cookie')).toEqual([
      { name: 'Set-Cookie', value: 'a=1' }, { name: 'Set-Cookie', value: 'b=2' },
    ]);
    expect(ex.endedAt).toBe(5000);
    expect(ex.startedAt).toBe(1_700_000_000_000);
  });

  it('asks for the body with the DECODED size (sum of dataReceived), then records the result', () => {
    const run = feed(fixture('simple-get'));
    expect(run.reads).toEqual([{ type: 'read-response-body', exchangeId: 'rec:main:1.1:0', requestId: '1.1', expectedSize: 1000 }]);
    expect(row(run, 'rec:main:1.1:0').responseBody).toEqual({ state: 'pending' });
    absorb(run, run.correlator.onBodyRead('rec:main:1.1:0', 'response', { ok: true, size: 1000, bodyId: 'b1' }));
    expect(row(run, 'rec:main:1.1:0').responseBody).toEqual({ state: 'captured', size: 1000, bodyId: 'b1', mimeType: 'text/html' });
  });

  it('records body read failures with their state and reason', () => {
    const run = feed(fixture('simple-get'));
    absorb(run, run.correlator.onBodyRead('rec:main:1.1:0', 'response',
      { ok: false, state: 'unavailable-evicted', reason: 'No resource with given identifier found' }));
    expect(row(run, 'rec:main:1.1:0').responseBody)
      .toEqual({ state: 'unavailable-evicted', reason: 'No resource with given identifier found' });
  });

  it('ignores a body result for an unknown exchange', () => {
    const run = feed([]);
    expect(run.correlator.onBodyRead('nope', 'response', { ok: true, size: 1, bodyId: 'x' })).toEqual([]);
  });
});

describe('CdpCorrelator: request bodies', () => {
  it('stores postData directly without a read action', () => {
    const run = feed(fixture('post-with-postdata'));
    const ex = row(run, 'rec:main:2.1:0');
    expect(ex.requestBody).toEqual({ state: 'captured', size: 12, bodyId: 'rec:main:2.1:0:request', mimeType: 'application/json' });
    expect(run.stored).toHaveLength(1);
    expect(utf8Decode(run.stored[0].data)).toBe('{"user":"a"}');
    expect(run.reads.filter(r => r.type === 'read-request-body')).toHaveLength(0);
    // The body must be stored before the upsert that points to it.
    const firstStore = run.actions.findIndex(a => a.type === 'store-body');
    const firstUpsert = run.actions.findIndex(a => a.type === 'upsert');
    expect(firstStore).toBeLessThan(firstUpsert);
  });

  it('asks to read it when hasPostData is set but postData is missing', () => {
    const run = feed(fixture('post-haspostdata-only'));
    expect(run.reads[0]).toEqual({ type: 'read-request-body', exchangeId: 'rec:main:3.1:0', requestId: '3.1' });
    expect(row(run, 'rec:main:3.1:0').requestBody).toEqual({ state: 'pending' });
    absorb(run, run.correlator.onBodyRead('rec:main:3.1:0', 'request', { ok: true, size: 4, bodyId: 'rb' }));
    expect(row(run, 'rec:main:3.1:0').requestBody.state).toBe('captured');
  });

  it('decodes postDataEntries bytes and respects maxBodyBytes', () => {
    const events = fixture('post-with-postdata');
    const params = events[0].params;
    delete params.request.postData;
    params.request.postDataEntries = [{ bytes: Buffer.from('ab').toString('base64') }, { bytes: Buffer.from('cd').toString('base64') }];
    const ok = feed(events);
    expect(utf8Decode(ok.stored[0].data)).toBe('abcd');
    // Bypass mergeSettings clamping: the correlator must honor whatever limit it is given.
    const tooLarge = feed(events, { ...mergeSettings({}), maxBodyBytes: 3 });
    expect(row(tooLarge, 'rec:main:2.1:0').requestBody).toMatchObject({ state: 'skipped-too-large', size: 4 });
    expect(tooLarge.stored).toHaveLength(0);
  });

  it('skips request bodies of the wrong MIME type or outside the scope', () => {
    const events = fixture('post-with-postdata');
    events[0].params.request.headers['Content-Type'] = 'image/png';
    expect(row(feed(events), 'rec:main:2.1:0').requestBody.state).toBe('skipped-mime');
    expect(row(feed(fixture('post-with-postdata'), scoped('elsewhere.test')), 'rec:main:2.1:0').requestBody.state)
      .toBe('skipped-out-of-scope');
  });
});

describe('CdpCorrelator: redirects and ExtraInfo ordering', () => {
  const run = feed(fixture('redirect-chain'));

  it('creates one row per hop with distinct ids', () => {
    expect([...run.rows.keys()].sort()).toEqual(['rec:main:4.1:0', 'rec:main:4.1:1', 'rec:main:4.1:2']);
    expect([0, 1, 2].map(i => row(run, `rec:main:4.1:${i}`).redirectHop)).toEqual([0, 1, 2]);
  });

  it('finalizes redirected hops from redirectResponse with flag and unavailable-redirect body', () => {
    for (const i of [0, 1]) {
      const ex = row(run, `rec:main:4.1:${i}`);
      expect(ex.status).toBe(302);
      expect(ex.flags).toContain('redirect');
      expect(ex.responseBody.state).toBe('unavailable-redirect');
    }
    expect(row(run, 'rec:main:4.1:2').flags).not.toContain('redirect');
    expect(row(run, 'rec:main:4.1:2').status).toBe(200);
  });

  it('attaches ExtraInfo that came BEFORE the base event (hop 0 request, hop 2 request)', () => {
    expect(row(run, 'rec:main:4.1:0').requestHeaders).toContainEqual({ name: ':path', value: '/a' });
    expect(row(run, 'rec:main:4.1:0').requestHeadersSource).toBe('cdp-extra');
    expect(row(run, 'rec:main:4.1:2').requestHeaders).toContainEqual({ name: 'Cookie', value: 'sid=3' });
  });

  it('attaches ExtraInfo that came AFTER the base event (hop 1 request, hop 1 late response)', () => {
    expect(row(run, 'rec:main:4.1:1').requestHeaders).toContainEqual({ name: 'Cookie', value: 'sid=2' });
    expect(row(run, 'rec:main:4.1:1').responseHeaders).toContainEqual({ name: 'Set-Cookie', value: 'y=1' });
    expect(row(run, 'rec:main:4.1:0').responseHeaders).toContainEqual({ name: 'Set-Cookie', value: 'x=1' });
    expect(row(run, 'rec:main:4.1:2').responseHeaders).toContainEqual({ name: 'Set-Cookie', value: 'z=1' });
  });

  it('only the final hop reads a body', () => {
    expect(run.reads.map(r => r.exchangeId)).toEqual(['rec:main:4.1:2']);
  });
});

describe('CdpCorrelator: 304 revalidation', () => {
  const run = feed(fixture('revalidation-304'));
  const ex = row(run, 'rec:main:5.1:0');

  it('keeps both statuses and flags it', () => {
    expect(ex.status).toBe(200);
    expect(ex.wireStatus).toBe(304);
    expect(ex.flags).toEqual(expect.arrayContaining(['not-modified', 'from-cache']));
  });

  it('uses the extra headers (wire view); the budget reserves the limit when the decoded size is unknown', () => {
    expect(ex.responseHeaders).toEqual([{ name: 'ETag', value: '"v1"' }]);
    // No dataReceived for a cache hit: Content-Length is only a hint for the too-large check, not a reservation.
    expect(run.reads[0]).toMatchObject({ type: 'read-response-body', expectedSize: mergeSettings({}).maxBodyBytes });
  });

  it('does not flag a normal 200', () => {
    expect(row(feed(fixture('simple-get')), 'rec:main:1.1:0').wireStatus).toBeUndefined();
  });
});

describe('CdpCorrelator: failures, cache, scope, size, concurrency, sessions', () => {
  it('loadingFailed -> error, failed flag, no body', () => {
    const ex = row(feed(fixture('loading-failed')), 'rec:main:6.1:0');
    expect(ex.error).toBe('net::ERR_CONNECTION_REFUSED');
    expect(ex.flags).toContain('failed');
    expect(ex.responseBody.state).toBe('none');
    expect(ex.endedAt).toBe(5000);
  });

  it('requestServedFromCache -> from-cache', () => {
    expect(row(feed(fixture('served-from-cache')), 'rec:main:7.1:0').flags).toContain('from-cache');
  });

  it('out-of-scope response body is skipped when bodiesOnlyInScope', () => {
    const run = feed(fixture('out-of-scope'), scoped('app.example.test'));
    const ex = row(run, 'rec:main:8.1:0');
    expect(ex.inScope).toBe(false);
    expect(ex.responseBody.state).toBe('skipped-out-of-scope');
    expect(run.reads).toHaveLength(0);
  });

  it('reads out-of-scope bodies when bodiesOnlyInScope is off', () => {
    const run = feed(fixture('out-of-scope'), scoped('app.example.test', { bodiesOnlyInScope: false }));
    expect(run.reads).toHaveLength(1);
  });

  it('skips non-allowed MIME types', () => {
    const events = fixture('simple-get');
    events[2].params.response.mimeType = 'image/png';
    const run = feed(events);
    expect(row(run, 'rec:main:1.1:0').responseBody.state).toBe('skipped-mime');
    expect(run.reads).toHaveLength(0);
  });

  it('too-large is decided from dataReceived sum even when encodedDataLength is tiny', () => {
    const settings = mergeSettings({});
    const run = feed(fixture('too-large'), settings);
    const ex = row(run, 'rec:main:9.1:0');
    expect(ex.responseBody.state).toBe('skipped-too-large');
    expect(ex.responseBody.size).toBe(6 * 1024 * 1024);
    expect(ex.responseBody.reason).toContain(String(6 * 1024 * 1024));
    expect(ex.responseBody.reason).toContain(String(settings.maxBodyBytes));
    expect(run.reads).toHaveLength(0);
  });

  it('HEAD, 204 and 304 responses have no body', () => {
    const head = fixture('simple-get');
    head[0].params.request.method = 'HEAD';
    expect(row(feed(head), 'rec:main:1.1:0').responseBody.state).toBe('none');
    const nc = fixture('simple-get');
    nc[2].params.response.status = 204;
    nc[3].params.statusCode = 204;
    expect(row(feed(nc), 'rec:main:1.1:0').responseBody.state).toBe('none');
  });

  it('two concurrent identical POSTs stay separate rows', () => {
    const run = feed(fixture('concurrent-posts'));
    const a = row(run, 'rec:main:10.1:0');
    const b = row(run, 'rec:main:10.2:0');
    expect(a.id).not.toBe(b.id);
    expect(a.url).toBe(b.url);
    expect(a.method).toBe(b.method);
    expect(a.startedAt).toBe(b.startedAt);
    expect([a.status, b.status]).toEqual([409, 200]);
    expect(a.requestBody.bodyId).not.toBe(b.requestBody.bodyId);
    expect(run.rows.size).toBe(2);
  });

  it('child sessions keep their own rows and get child-target', () => {
    const run = feed(fixture('child-session'));
    expect([...run.rows.keys()].sort()).toEqual(['rec:child-1:11.1:0', 'rec:main:11.1:0']);
    expect(row(run, 'rec:child-1:11.1:0')).toMatchObject({ sessionId: 'child-1', url: 'https://widget.example.test/frame' });
    expect(row(run, 'rec:child-1:11.1:0').flags).toContain('child-target');
    expect(row(run, 'rec:main:11.1:0').flags).not.toContain('child-target');
    expect(run.reads.find(r => r.exchangeId === 'rec:child-1:11.1:0')).toMatchObject({ sessionId: 'child-1' });
    expect(run.reads.find(r => r.exchangeId === 'rec:main:11.1:0')?.sessionId).toBeUndefined();
  });

  it('events for requests that started before attach become flagged, separate rows', () => {
    const run = feed(fixture('started-before-attach'));
    const seen = row(run, 'rec:main:12.1:0');
    expect(seen.flags).toEqual(expect.arrayContaining(['incomplete', 'ambiguous-collector']));
    expect(seen.status).toBe(200);
    const blind = row(run, 'rec:main:12.2:0');
    expect(blind.flags).toEqual(expect.arrayContaining(['incomplete', 'ambiguous-collector']));
    expect(blind.responseBody.state).toBe('error');
  });

  it('baseFlags (popup) are applied to every row', () => {
    const correlator = new CdpCorrelator({ recordingId: 'rec', tabId: 7, settings: mergeSettings({}), now: () => 1, baseFlags: ['popup'] });
    const run: Run = { correlator, rows: new Map(), actions: [], reads: [], stored: [] };
    for (const e of fixture('simple-get')) absorb(run, correlator.handle(e));
    expect(row(run, 'rec:main:1.1:0').flags).toContain('popup');
  });
});

describe('CdpCorrelator: housekeeping', () => {
  it('sweepStale marks unfinished rows incomplete and forgets them', () => {
    let t = 1000;
    const correlator = new CdpCorrelator({ recordingId: 'rec', tabId: 1, settings: mergeSettings({}), now: () => t });
    const events = fixture('simple-get');
    correlator.handle(events[0]);
    t = 100_000;
    const actions = correlator.sweepStale(60_000);
    expect(actions).toHaveLength(1);
    expect((actions[0] as { exchange: CapturedExchange }).exchange.flags).toContain('incomplete');
    expect(correlator.openChains).toBe(0);
  });

  it('sweepStale leaves fresh and in-flight body reads alone; closeAll forces', () => {
    let t = 1000;
    const correlator = new CdpCorrelator({ recordingId: 'rec', tabId: 1, settings: mergeSettings({}), now: () => t });
    for (const e of fixture('simple-get')) correlator.handle(e); // ends with a pending response body read
    t = 500_000;
    expect(correlator.sweepStale(60_000)).toEqual([]);
    const forced = correlator.closeAll();
    expect((forced[0] as { exchange: CapturedExchange }).exchange.responseBody.state).toBe('error');
    expect(correlator.openChains).toBe(0);
  });

  it('closeAll flags unfinished requests', () => {
    const correlator = new CdpCorrelator({ recordingId: 'rec', tabId: 1, settings: mergeSettings({}), now: () => 9 });
    correlator.handle(fixture('simple-get')[0]);
    const actions = correlator.closeAll();
    expect((actions[0] as { exchange: CapturedExchange }).exchange).toMatchObject({ flags: ['incomplete'], endedAt: 9 });
  });

  it('emitted snapshots are not mutated by later events', () => {
    const correlator = new CdpCorrelator({ recordingId: 'rec', tabId: 1, settings: mergeSettings({}), now: () => 9 });
    const events = fixture('simple-get');
    const first = correlator.handle(events[0])[0] as { exchange: CapturedExchange };
    for (const e of events.slice(1)) correlator.handle(e);
    expect(first.exchange.status).toBeUndefined();
    expect(first.exchange.flags).toEqual([]);
  });

  it('parseHeadersText keeps order, duplicates and case', () => {
    expect(parseHeadersText('HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nset-cookie: b=2\r\nX-A:  v \r\n\r\nbody:ignored')).toEqual([
      { name: 'Set-Cookie', value: 'a=1' }, { name: 'set-cookie', value: 'b=2' }, { name: 'X-A', value: 'v' },
    ]);
  });

  it('uses headersText of ExtraInfo when present', () => {
    const events = fixture('simple-get');
    events[3].params.headersText = 'HTTP/1.1 200 OK\r\nB: 2\r\nA: 1\r\nB: 3\r\n\r\n';
    const ex = row(feed(events), 'rec:main:1.1:0');
    expect(ex.responseHeaders).toEqual([{ name: 'B', value: '2' }, { name: 'A', value: '1' }, { name: 'B', value: '3' }]);
  });
});
