import { describe, expect, it } from 'vitest';
import { mergeSettings } from '../../shared/settings';
import type { CapturedExchange, CorrelatorAction } from './types';
import { WebRequestCorrelator, type WebRequestDetails, type WebRequestEventName } from './webrequest-correlator';

function setup(recordingFor: (tabId: number) => string | undefined = () => 'rec') {
  let t = 10_000;
  const correlator = new WebRequestCorrelator({ settings: mergeSettings({}), now: () => t, getRecordingId: recordingFor });
  const rows = new Map<string, CapturedExchange>();
  const send = (name: WebRequestEventName, d: Partial<WebRequestDetails> & { requestId: string }) => {
    const details: WebRequestDetails = { url: 'https://a.test/', method: 'GET', tabId: 3, timeStamp: 1000, ...d };
    const actions: CorrelatorAction[] = correlator.handle(name, details);
    for (const a of actions) if (a.type === 'upsert') rows.set(a.exchange.id, a.exchange);
    return actions;
  };
  return { correlator, rows, send, advance: (ms: number) => { t += ms; } };
}

describe('WebRequestCorrelator', () => {
  it('records a simple GET as metadata only', () => {
    const { send, rows } = setup();
    send('before-request', { requestId: '1', timeStamp: 1000, type: 'xmlhttprequest' });
    send('send-headers', { requestId: '1', requestHeaders: [{ name: 'Cookie', value: 'a=1' }, { name: 'Accept', value: '*/*' }] });
    send('headers-received', { requestId: '1', statusCode: 200, statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: [{ name: 'Set-Cookie', value: 'x=1' }, { name: 'Set-Cookie', value: 'y=2' }] });
    send('completed', { requestId: '1', timeStamp: 1050, statusCode: 200, ip: '1.2.3.4' });
    expect([...rows.keys()]).toEqual(['wr:rec:1']);
    const ex = rows.get('wr:rec:1')!;
    expect(ex).toMatchObject({
      source: 'webRequest', tabId: 3, status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', requestHeadersSource: 'webRequest',
      responseHeadersSource: 'webRequest', remoteAddress: '1.2.3.4', startedAt: 1000, endedAt: 1050, resourceType: 'xmlhttprequest',
      requestBody: { state: 'none' }, responseBody: { state: 'unavailable-webrequest' },
    });
    expect(ex.requestHeaders).toEqual([{ name: 'Cookie', value: 'a=1' }, { name: 'Accept', value: '*/*' }]);
    expect(ex.responseHeaders).toHaveLength(2);
    expect(ex.flags).toEqual([]);
  });

  it('marks request bodies as unavailable for POST', () => {
    const { send, rows } = setup();
    send('before-request', { requestId: '2', method: 'POST', requestBody: { raw: [] } });
    expect(rows.get('wr:rec:2')!.requestBody.state).toBe('unavailable-webrequest');
  });

  it('every redirect is a new hop row', () => {
    const { send, rows } = setup();
    send('before-request', { requestId: '5', url: 'http://a.test/a', timeStamp: 1000 });
    send('headers-received', { requestId: '5', url: 'http://a.test/a', statusCode: 302, statusLine: 'HTTP/1.1 302 Found' });
    send('before-redirect', { requestId: '5', url: 'http://a.test/a', statusCode: 302, redirectUrl: 'http://a.test/b', timeStamp: 1010 });
    send('before-request', { requestId: '5', url: 'http://a.test/b', timeStamp: 1011 });
    send('before-redirect', { requestId: '5', url: 'http://a.test/b', statusCode: 301, redirectUrl: 'http://a.test/c', timeStamp: 1020 });
    send('before-request', { requestId: '5', url: 'http://a.test/c', timeStamp: 1021 });
    send('completed', { requestId: '5', url: 'http://a.test/c', statusCode: 200, timeStamp: 1030 });
    expect([...rows.keys()].sort()).toEqual(['wr:rec:5', 'wr:rec:5:1', 'wr:rec:5:2']);
    const [h0, h1, h2] = ['wr:rec:5', 'wr:rec:5:1', 'wr:rec:5:2'].map(id => rows.get(id)!);
    expect([h0.redirectHop, h1.redirectHop, h2.redirectHop]).toEqual([0, 1, 2]);
    expect(h0).toMatchObject({ status: 302, flags: ['redirect'], responseBody: { state: 'unavailable-redirect' }, endedAt: 1010 });
    expect(h1).toMatchObject({ status: 301, flags: ['redirect'] });
    expect(h2).toMatchObject({ status: 200, url: 'http://a.test/c', flags: [] });
    expect(h2.flags).not.toContain('incomplete');
  });

  it('ignores tabId -1 and other negative tabs', () => {
    const { send, rows } = setup();
    expect(send('before-request', { requestId: '9', tabId: -1 })).toEqual([]);
    expect(send('completed', { requestId: '9', tabId: -1 })).toEqual([]);
    expect(rows.size).toBe(0);
  });

  it('ignores tabs without an active webRequest recording', () => {
    const { send, rows } = setup(() => undefined);
    send('before-request', { requestId: '1' });
    send('completed', { requestId: '1' });
    expect(rows.size).toBe(0);
  });

  it('events for a request never seen start produce a separate flagged row', () => {
    const { send, rows } = setup();
    send('headers-received', { requestId: '77', statusCode: 200, url: 'https://a.test/late' });
    send('completed', { requestId: '77', statusCode: 200 });
    const ex = rows.get('wr:rec:77')!;
    expect(ex.flags).toEqual(expect.arrayContaining(['incomplete', 'ambiguous-collector']));
    expect(ex.status).toBe(200);
  });

  it('keeps the recording id the chain started with after the mode changed', () => {
    let recording: string | undefined = 'rec-a';
    const { send, rows } = setup(() => recording);
    send('before-request', { requestId: '1' });
    recording = undefined; // switched away from webRequest
    send('completed', { requestId: '1', statusCode: 200 });
    expect(rows.get('wr:rec-a:1')!.status).toBe(200);
  });

  it('errors become failed rows', () => {
    const { send, rows } = setup();
    send('before-request', { requestId: '8' });
    send('error', { requestId: '8', error: 'net::ERR_BLOCKED_BY_CLIENT' });
    expect(rows.get('wr:rec:8')).toMatchObject({ error: 'net::ERR_BLOCKED_BY_CLIENT', flags: ['failed'] });
  });

  it('cache hits are flagged and HEAD has no body', () => {
    const { send, rows } = setup();
    send('before-request', { requestId: '4', method: 'HEAD' });
    send('completed', { requestId: '4', statusCode: 200, fromCache: true });
    expect(rows.get('wr:rec:4')).toMatchObject({ flags: ['from-cache'], responseBody: { state: 'none' } });
  });

  it('sweepStale closes unfinished hops as incomplete', () => {
    const { correlator, send, advance } = setup();
    send('before-request', { requestId: '6' });
    advance(100_000);
    const actions = correlator.sweepStale(60_000);
    expect(actions).toHaveLength(1);
    expect((actions[0] as { exchange: CapturedExchange }).exchange.flags).toContain('incomplete');
    expect(correlator.openChains).toBe(0);
  });
});
