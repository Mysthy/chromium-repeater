import { describe, expect, it } from 'vitest';
import { mergeSettings } from '../../shared/settings';
import type { CapturedExchange, CorrelatorAction } from './types';
import { WebRequestCorrelator, type WebRequestDetails, type WebRequestEventName } from './webrequest-correlator';

function setup() {
  let t = 10_000;
  const correlator = new WebRequestCorrelator({ settings: mergeSettings({}), now: () => t, getRecordingId: () => 'rec' });
  const rows = new Map<string, CapturedExchange>();
  const send = (name: WebRequestEventName, d: Partial<WebRequestDetails> & { requestId: string }) => {
    const details: WebRequestDetails = { url: 'https://a.test/', method: 'GET', tabId: 3, timeStamp: 1000, ...d };
    const actions: CorrelatorAction[] = correlator.handle(name, details);
    for (const a of actions) if (a.type === 'upsert') rows.set(a.exchange.id, a.exchange);
    return actions;
  };
  return { correlator, rows, send, advance: (ms: number) => { t += ms; } };
}

describe('WebRequestCorrelator: late events never overwrite an existing row', () => {
  it('after sweepStale of an unfinished chain: a late completed is a separate orphan row', () => {
    const { correlator, rows, send, advance } = setup();
    send('before-request', { requestId: '1', method: 'POST', requestBody: { raw: [] } });
    send('send-headers', { requestId: '1', requestHeaders: [{ name: 'Cookie', value: 'a=1' }] });
    advance(100_000);
    for (const a of correlator.sweepStale(60_000)) if (a.type === 'upsert') rows.set(a.exchange.id, a.exchange);
    const original = structuredClone(rows.get('wr:rec:1')!);
    expect(original.flags).toContain('incomplete');
    expect(original.requestHeaders).toHaveLength(1);
    send('completed', { requestId: '1', statusCode: 200 });
    expect(rows.get('wr:rec:1')).toEqual(original);
    expect(rows.get('wr:rec:1:orphan:1')).toMatchObject({ method: 'GET', status: 200 });
    expect(rows.get('wr:rec:1:orphan:1')!.flags).toEqual(expect.arrayContaining(['incomplete', 'ambiguous-collector']));
  });

  it('after the 10 s grace of a finished chain: late events and a restarted request keep distinct ids', () => {
    const { correlator, rows, send, advance } = setup();
    send('before-request', { requestId: '2' });
    send('completed', { requestId: '2', statusCode: 200 });
    advance(20_000);
    correlator.sweepStale(60_000);
    expect(correlator.openChains).toBe(0);
    const original = structuredClone(rows.get('wr:rec:2')!);
    send('headers-received', { requestId: '2', statusCode: 500 });
    expect(rows.get('wr:rec:2')).toEqual(original);
    expect(rows.get('wr:rec:2:orphan:1')).toBeDefined();
    // same requestId starts again (e.g. a redirect hop after the drop): numbering continues
    send('before-request', { requestId: '2', url: 'https://a.test/next' });
    expect(rows.get('wr:rec:2')).toEqual(original);
    expect(rows.get('wr:rec:2:2')).toMatchObject({ url: 'https://a.test/next', redirectHop: 2 });
  });

  it('drainReleased lists swept requests so the source can release their claims', () => {
    const { correlator, send, advance } = setup();
    send('before-request', { requestId: '7' });
    advance(100_000);
    correlator.sweepStale(60_000);
    expect(correlator.drainReleased()).toEqual([{ tabId: 3, requestId: '7' }]);
    expect(correlator.drainReleased()).toEqual([]);
  });
});
