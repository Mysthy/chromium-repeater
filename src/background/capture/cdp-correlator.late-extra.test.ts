import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mergeSettings, type Settings } from '../../shared/settings';
import { CdpCorrelator, type CdpEvent } from './cdp-correlator';
import type { CapturedExchange, CorrelatorAction } from './types';

const fixture = (name: string): CdpEvent[] =>
  JSON.parse(readFileSync(new URL(`./__fixtures__/${name}.json`, import.meta.url), 'utf8'));

interface Run {
  correlator: CdpCorrelator;
  rows: Map<string, CapturedExchange>;
  actions: CorrelatorAction[];
  reads: Extract<CorrelatorAction, { type: 'read-response-body' | 'read-request-body' }>[];
}
function absorb(run: Run, actions: CorrelatorAction[]): void {
  for (const action of actions) {
    run.actions.push(action);
    if (action.type === 'upsert') run.rows.set(action.exchange.id, action.exchange);
    else if (action.type === 'read-response-body' || action.type === 'read-request-body') run.reads.push(action);
  }
}
function manual(now: () => number, settings: Settings = mergeSettings({})) {
  const correlator = new CdpCorrelator({ recordingId: 'rec', tabId: 7, settings, now });
  const run: Run = { correlator, rows: new Map(), actions: [], reads: [] };
  const feedMore = (events: CdpEvent[]) => { for (const e of events) absorb(run, correlator.handle(e)); };
  return { correlator, run, feedMore };
}
const row = (run: Run, id: string): CapturedExchange => {
  const found = run.rows.get(id);
  if (!found) throw new Error(`no row ${id}; have ${[...run.rows.keys()].join(', ')}`);
  return found;
};

const rws = (requestId: string, url: string, extra: Record<string, unknown> = {}): CdpEvent => ({
  method: 'Network.requestWillBeSent',
  params: { requestId, wallTime: 1_700_000_000, type: 'Fetch', request: { url, method: 'GET', headers: { Accept: '*/*' } }, ...extra },
});
const resp = (requestId: string, url: string, status = 200, extra: Record<string, unknown> = {}): CdpEvent => ({
  method: 'Network.responseReceived',
  params: { requestId, type: 'Fetch', response: { url, status, statusText: '', headers: { 'Content-Type': 'text/plain' }, mimeType: 'text/plain' }, ...extra },
});
const respExtra = (requestId: string, statusCode: number, headers: Record<string, string>): CdpEvent =>
  ({ method: 'Network.responseReceivedExtraInfo', params: { requestId, statusCode, headers } });
const reqExtra = (requestId: string, headers: Record<string, string>): CdpEvent =>
  ({ method: 'Network.requestWillBeSentExtraInfo', params: { requestId, headers } });
const fin = (requestId: string): CdpEvent =>
  ({ method: 'Network.loadingFinished', params: { requestId, encodedDataLength: 5 } });
const failed = (requestId: string): CdpEvent =>
  ({ method: 'Network.loadingFailed', params: { requestId, errorText: 'net::ERR_X' } });

describe('CdpCorrelator: late events never overwrite an existing row', () => {
  it('after sweepStale: the late loadingFinished becomes a separate orphan row', () => {
    let t = 1000;
    const { correlator, run, feedMore } = manual(() => t);
    feedMore([rws('9.1', 'https://a.test/x'), reqExtra('9.1', { Cookie: 'sid=1' })]);
    t = 200_000;
    absorb(run, correlator.sweepStale(60_000));
    const original = structuredClone(row(run, 'rec:main:9.1:0'));
    expect(original.flags).toContain('incomplete');
    expect(original.method).toBe('GET');
    feedMore([fin('9.1')]);
    expect(row(run, 'rec:main:9.1:0')).toEqual(original);
    expect([...run.rows.keys()].sort()).toEqual(['rec:main:9.1:0', 'rec:main:9.1:orphan:1']);
    expect(row(run, 'rec:main:9.1:orphan:1').flags).toEqual(expect.arrayContaining(['incomplete', 'ambiguous-collector']));
    // the next late event of the same request: still no collision
    feedMore([resp('9.1', 'https://a.test/x'), fin('9.1')]);
    expect(row(run, 'rec:main:9.1:0')).toEqual(original);
    expect(row(run, 'rec:main:9.1:orphan:1').method).toBe('');
  });

  it('after the 10 s grace of a finished chain: late responseReceived / ExtraInfo cannot touch the row', () => {
    let t = 1000;
    const { correlator, run, feedMore } = manual(() => t);
    feedMore(fixture('simple-get'));
    absorb(run, correlator.onBodyRead('rec:main:1.1:0', 'response', { ok: true, size: 1000, bodyId: 'b1' }));
    const original = structuredClone(row(run, 'rec:main:1.1:0'));
    expect(original.status).toBe(200);
    t = 20_000;
    correlator.sweepStale(60_000);
    expect(correlator.openChains).toBe(0);
    const before = run.actions.length;
    feedMore([respExtra('1.1', 200, { X: 'late' }), reqExtra('1.1', { X: 'late' })]);
    expect(correlator.openChains).toBe(0); // no stub chain for a request that was already finalized
    expect(run.actions.length).toBe(before);
    feedMore([resp('1.1', 'https://app.example.test/index.html', 200), fin('1.1')]);
    expect(row(run, 'rec:main:1.1:0')).toEqual(original);
    expect(row(run, 'rec:main:1.1:orphan:1')).toBeDefined();
  });

  it('after enforceCaps dropped the chain', () => {
    const { correlator, run, feedMore } = manual(() => 1);
    feedMore([rws('first', 'https://a.test/first'), failed('first')]);
    const original = structuredClone(row(run, 'rec:main:first:0'));
    for (let i = 0; i < 20_010; i++) {
      correlator.handle(rws(`n${i}`, 'https://a.test/n'));
      correlator.handle(failed(`n${i}`));
    }
    expect(correlator.openChains).toBeLessThanOrEqual(20_000);
    feedMore([fin('first')]);
    expect(row(run, 'rec:main:first:0')).toEqual(original);
    expect(row(run, 'rec:main:first:orphan:1')).toBeDefined();
  });

  it('a redirect that continues after the chain was dropped keeps counting hops instead of restarting at 0', () => {
    let t = 1000;
    const { correlator, run, feedMore } = manual(() => t);
    feedMore([rws('r', 'http://a.test/a')]);
    t = 500_000;
    absorb(run, correlator.sweepStale(60_000));
    feedMore([rws('r', 'http://a.test/b', { redirectResponse: { url: 'http://a.test/a', status: 302, headers: {} } })]);
    expect([...run.rows.keys()].sort()).toEqual(['rec:main:r:0', 'rec:main:r:1']);
    expect(row(run, 'rec:main:r:0').flags).toContain('incomplete'); // untouched since the sweep
    expect(row(run, 'rec:main:r:1').method).toBe('GET');
  });
});

describe('CdpCorrelator: ExtraInfo pairing', () => {
  it('internal 307 (redirectHasExtraInfo:false): the https hop gets the extras, not the internal hop', () => {
    const { run, feedMore } = manual(() => 5);
    feedMore([
      rws('30.1', 'http://a.test/x'),
      rws('30.1', 'https://a.test/x', {
        redirectResponse: { url: 'http://a.test/x', status: 307, statusText: 'Internal Redirect', headers: { Location: 'https://a.test/x' } },
        redirectHasExtraInfo: false,
      }),
      reqExtra('30.1', { Cookie: 'sid=https', ':scheme': 'https' }),
      resp('30.1', 'https://a.test/x', 200, { hasExtraInfo: true }),
      respExtra('30.1', 200, { 'Set-Cookie': 'k=1' }),
      fin('30.1'),
    ]);
    const h0 = row(run, 'rec:main:30.1:0');
    const h1 = row(run, 'rec:main:30.1:1');
    expect(h0).toMatchObject({ status: 307, requestHeadersSource: 'cdp', responseHeadersSource: 'cdp', url: 'http://a.test/x' });
    expect(h0.requestHeaders).toEqual([{ name: 'Accept', value: '*/*' }]);
    expect(h1).toMatchObject({ status: 200, requestHeadersSource: 'cdp-extra', responseHeadersSource: 'cdp-extra' });
    expect(h1.requestHeaders).toContainEqual({ name: 'Cookie', value: 'sid=https' });
    expect(h1.responseHeaders).toEqual([{ name: 'Set-Cookie', value: 'k=1' }]);
    expect(h0.wireStatus).toBeUndefined();
  });

  it('a request ExtraInfo that arrived before the internal redirect was known moves to the right hop', () => {
    const { run, feedMore } = manual(() => 5);
    feedMore([
      rws('31.1', 'http://a.test/x'),
      reqExtra('31.1', { Cookie: 'sid=https' }), // optimistically goes to hop 0 ...
      rws('31.1', 'https://a.test/x', {
        redirectResponse: { url: 'http://a.test/x', status: 307, statusText: 'Internal Redirect', headers: {} },
        redirectHasExtraInfo: false, // ... until the redirect proves hop 0 never hit the network
      }),
    ]);
    expect(row(run, 'rec:main:31.1:0').requestHeaders).toEqual([{ name: 'Accept', value: '*/*' }]);
    expect(row(run, 'rec:main:31.1:0').requestHeadersSource).toBe('cdp');
    expect(row(run, 'rec:main:31.1:1').requestHeaders).toContainEqual({ name: 'Cookie', value: 'sid=https' });
  });

  it('hops without ExtraInfo (hasExtraInfo:false, e.g. cache) do not consume one', () => {
    const { run, feedMore } = manual(() => 5);
    feedMore([
      rws('32.1', 'https://a.test/c'),
      resp('32.1', 'https://a.test/c', 200, { hasExtraInfo: false }),
      respExtra('32.1', 200, { 'Set-Cookie': 'stray=1' }),
    ]);
    expect(row(run, 'rec:main:32.1:0').responseHeadersSource).toBe('cdp');
    expect(row(run, 'rec:main:32.1:0').responseHeaders).toEqual([{ name: 'Content-Type', value: 'text/plain' }]);
  });

  it('pre-attach redirect chain: buffered ExtraInfo is never applied to the synthetic hop-0 row', () => {
    const { run, feedMore } = manual(() => 5);
    feedMore([
      respExtra('20.1', 200, { 'Content-Type': 'text/plain', 'Set-Cookie': 'z=1' }), // belongs to the FINAL hop
      rws('20.1', 'https://a.test/b', {
        redirectResponse: { url: 'https://a.test/a', status: 302, statusText: 'Found', headers: { Location: '/b' } },
        redirectHasExtraInfo: true,
      }),
      reqExtra('20.1', { Cookie: 'sid=1' }),
      resp('20.1', 'https://a.test/b', 200, { hasExtraInfo: true }),
      fin('20.1'),
    ]);
    const h0 = row(run, 'rec:main:20.1:0');
    const h1 = row(run, 'rec:main:20.1:1');
    expect(h0.flags).toEqual(expect.arrayContaining(['incomplete', 'ambiguous-collector', 'redirect']));
    expect(h0).toMatchObject({ status: 302, method: '', responseHeadersSource: 'cdp', requestHeadersSource: 'none' });
    expect(h0.responseHeaders).toEqual([{ name: 'Location', value: '/b' }]);
    expect(h1).toMatchObject({ status: 200, responseHeadersSource: 'cdp-extra', requestHeadersSource: 'cdp-extra' });
    expect(h1.responseHeaders).toContainEqual({ name: 'Set-Cookie', value: 'z=1' });
    expect(h1.requestHeaders).toContainEqual({ name: 'Cookie', value: 'sid=1' });
    expect(h1.flags).not.toContain('ambiguous-collector');
  });

  it('an ExtraInfo whose status disagrees with the response is not applied and the row is flagged', () => {
    const { run, feedMore } = manual(() => 5);
    feedMore([
      rws('33.1', 'https://a.test/m'),
      resp('33.1', 'https://a.test/m', 200, { hasExtraInfo: true }),
      respExtra('33.1', 500, { 'X-Wrong': '1' }),
    ]);
    const ex = row(run, 'rec:main:33.1:0');
    expect(ex.responseHeadersSource).toBe('cdp');
    expect(ex.wireStatus).toBeUndefined();
    expect(ex.flags).toContain('ambiguous-collector');
    // the right one arriving later is applied and the flag goes away
    feedMore([respExtra('33.1', 200, { 'X-Right': '1' })]);
    const fixed = row(run, 'rec:main:33.1:0');
    expect(fixed.responseHeaders).toEqual([{ name: 'X-Right', value: '1' }]);
    expect(fixed.flags).not.toContain('ambiguous-collector');
  });

  it('304 on the wire vs 200 for the page is NOT a disagreement', () => {
    const { run, feedMore } = manual(() => 5);
    feedMore([rws('34.1', 'https://a.test/n'), resp('34.1', 'https://a.test/n', 200, { hasExtraInfo: true }), respExtra('34.1', 304, { ETag: '"x"' })]);
    const ex = row(run, 'rec:main:34.1:0');
    expect(ex).toMatchObject({ status: 200, wireStatus: 304, responseHeadersSource: 'cdp-extra' });
    expect(ex.flags).not.toContain('ambiguous-collector');
  });
});

describe('CdpCorrelator: closeSession, release list and budget sizes', () => {
  it('closeSession finalizes only the chains of that child target', () => {
    const { correlator, run, feedMore } = manual(() => 9);
    feedMore([{ ...rws('1.1', 'https://a.test/c'), sessionId: 'child-1' }, rws('1.1', 'https://a.test/m')]);
    absorb(run, correlator.closeSession('child-1'));
    expect(row(run, 'rec:child-1:1.1:0').flags).toContain('incomplete');
    expect(row(run, 'rec:main:1.1:0').flags).not.toContain('incomplete');
    expect(correlator.openChains).toBe(1);
  });

  it('reserves the decoded size when known and the body limit when not (cache hits, no dataReceived)', () => {
    const settings = mergeSettings({});
    const known = manual(() => 5, settings);
    known.feedMore(fixture('simple-get'));
    expect(known.run.reads[0]).toMatchObject({ expectedSize: 1000 });
    const { run, feedMore } = manual(() => 5, settings);
    feedMore([rws('c', 'https://a.test/c'), resp('c', 'https://a.test/c', 200, { hasExtraInfo: false }), fin('c')]);
    expect(run.reads[0]).toMatchObject({ type: 'read-response-body', expectedSize: settings.maxBodyBytes });
  });

  it('drainReleased reports dropped chain keys once', () => {
    let t = 1000;
    const { correlator, feedMore } = manual(() => t);
    feedMore([rws('a', 'https://a.test/a')]);
    t = 500_000;
    correlator.sweepStale(60_000);
    expect(correlator.drainReleased()).toEqual(['main:a']);
    expect(correlator.drainReleased()).toEqual([]);
  });
});
