import { describe, expect, it, vi } from 'vitest';
import { matchesOwnRequest, normalizeUrl, RepeaterCorrelator, statusTextFromLine, type RepeaterWebRequestDetails } from './correlate';
import { registerRepeaterListeners } from './listeners';

const EXT = 'abcdefghijklmnop';
const base: RepeaterWebRequestDetails = {
  requestId: 'r1', tabId: -1, method: 'GET', url: 'https://host.test/a?b=1', initiator: 'chrome-extension://' + EXT,
};

describe('matchesOwnRequest', () => {
  const m = (d: Partial<RepeaterWebRequestDetails>) => matchesOwnRequest({ ...base, ...d }, EXT, 'GET', 'https://host.test/a?b=1');
  it('accepts the extension own request', () => {
    expect(m({})).toBe(true);
    expect(m({ method: 'get' })).toBe(true);
    expect(m({ url: 'HTTPS://HOST.test:443/a?b=1' })).toBe(true);
  });
  it('rejects wrong initiator, tab, method or URL', () => {
    expect(m({ initiator: 'https://host.test' })).toBe(false);
    expect(m({ initiator: undefined })).toBe(false);
    expect(m({ initiator: 'chrome-extension://other' })).toBe(false);
    expect(m({ tabId: 5 })).toBe(false);
    expect(m({ method: 'POST' })).toBe(false);
    expect(m({ url: 'https://host.test/a?b=2' })).toBe(false);
  });
  it('normalizes URLs', () => {
    expect(normalizeUrl('https://Host.test:443/a/../b')).toBe('https://host.test/b');
    expect(normalizeUrl('not a url')).toBe('not a url');
  });
});

describe('RepeaterCorrelator', () => {
  const sent = [{ name: 'Cookie', value: 'a=1' }, { name: 'X', binaryValue: [104, 105] }];
  const received = [{ name: 'Set-Cookie', value: 'a=1' }, { name: 'Set-Cookie', value: 'b=2' }, { name: 'Content-Type', value: 'text/plain' }];

  it('collects request headers, status line with headers (incl. Set-Cookie) and the redirect target of the watched send', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('GET', 'https://host.test/a?b=1');
    c.onSendHeaders({ ...base, requestHeaders: sent });
    c.onHeadersReceived({ ...base, statusCode: 302, statusLine: 'HTTP/1.1 302 Found', responseHeaders: received });
    c.onBeforeRedirect({ ...base, redirectUrl: 'https://host.test/next' });
    expect(watch.snapshot()).toEqual({
      requestHeaders: [{ name: 'Cookie', value: 'a=1' }, { name: 'X', value: 'hi' }],
      status: 302, statusText: 'Found',
      responseHeaders: [
        { name: 'Set-Cookie', value: 'a=1' }, { name: 'Set-Cookie', value: 'b=2' }, { name: 'Content-Type', value: 'text/plain' },
      ],
      redirectLocation: 'https://host.test/next',
    });
  });

  it('ignores events with the wrong initiator, tab id, method or URL, and events with no active watch', () => {
    const c = new RepeaterCorrelator(EXT);
    c.onHeadersReceived({ ...base, requestId: 'previous', statusCode: 200, statusLine: 'HTTP/1.1 200 OK', responseHeaders: [] });
    const watch = c.begin('GET', 'https://host.test/a?b=1');
    for (const wrong of [
      { initiator: 'https://host.test' }, { initiator: 'chrome-extension://other' }, { initiator: undefined },
      { tabId: 3 }, { method: 'POST' }, { url: 'https://host.test/other' },
    ]) {
      c.onSendHeaders({ ...base, ...wrong, requestHeaders: sent });
      c.onHeadersReceived({ ...base, ...wrong, statusCode: 200, statusLine: 'HTTP/1.1 200 OK', responseHeaders: received });
      c.onBeforeRedirect({ ...base, ...wrong, redirectUrl: 'https://evil.test/' });
    }
    expect(watch.snapshot()).toEqual({});
  });

  it('keeps independent watches per (method, url) and forgets a watch once it ended', () => {
    const c = new RepeaterCorrelator(EXT);
    const a = c.begin('GET', 'https://host.test/a');
    const b = c.begin('POST', 'https://host.test/a');
    expect(() => c.begin('GET', 'https://host.test/a')).toThrow(/already in flight/);
    const post = { ...base, url: 'https://host.test/a', method: 'POST' };
    c.onSendHeaders({ ...post, requestHeaders: [] });
    c.onHeadersReceived({ ...post, statusCode: 201, statusLine: 'HTTP/2 201', responseHeaders: [] });
    expect(a.snapshot()).toEqual({});
    expect(b.snapshot().status).toBe(201);
    expect(b.snapshot().statusText).toBe('');
    b.end();
    c.onHeadersReceived({ ...base, url: 'https://host.test/a', method: 'POST', statusCode: 500, statusLine: 'HTTP/1.1 500 X', responseHeaders: [] });
    expect(b.snapshot().status).toBe(201);
    expect(() => c.begin('POST', 'https://host.test/a')).not.toThrow();
  });

  it('parses status text', () => {
    expect(statusTextFromLine('HTTP/1.1 404 Not Found')).toBe('Not Found');
    expect(statusTextFromLine('HTTP/1.1 200')).toBe('');
    expect(statusTextFromLine(undefined)).toBe('');
  });
});

describe('registerRepeaterListeners', () => {
  it('registers non-blocking tabId -1 listeners with the documented extraInfoSpec', () => {
    const events = ['onSendHeaders', 'onHeadersReceived', 'onBeforeRedirect'];
    const wr = Object.fromEntries(events.map(n => [n, { addListener: vi.fn() }]));
    vi.stubGlobal('chrome', { webRequest: wr });
    try {
      const c = new RepeaterCorrelator(EXT);
      const watch = c.begin('GET', base.url);
      registerRepeaterListeners(c);
      wr.onSendHeaders.addListener.mock.calls[0][0]({ ...base, requestHeaders: [] });
      for (const n of events) {
        expect(wr[n].addListener).toHaveBeenCalledOnce();
        expect(wr[n].addListener.mock.calls[0][1]).toEqual({ urls: ['<all_urls>'], tabId: -1 });
      }
      expect(wr.onSendHeaders.addListener.mock.calls[0][2]).toEqual(['requestHeaders', 'extraHeaders']);
      expect(wr.onHeadersReceived.addListener.mock.calls[0][2]).toEqual(['responseHeaders', 'extraHeaders']);
      wr.onHeadersReceived.addListener.mock.calls[0][0]({ ...base, statusCode: 204, statusLine: 'HTTP/1.1 204 No Content', responseHeaders: [] });
      expect(watch.snapshot().status).toBe(204);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('requestId binding', () => {
  const ok = [{ name: 'A', value: '1' }];
  const received = (extra: Partial<RepeaterWebRequestDetails>): RepeaterWebRequestDetails =>
    ({ ...base, statusCode: 200, statusLine: 'HTTP/1.1 200 OK', responseHeaders: ok, ...extra });

  it('binds to the first onSendHeaders; later events must carry that requestId', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('get', base.url);
    c.onSendHeaders({ ...base, requestId: 'mine', method: 'GET', requestHeaders: ok });
    c.onHeadersReceived(received({ requestId: 'other', statusCode: 500 }));
    c.onBeforeRedirect({ ...base, requestId: 'other', redirectUrl: 'https://evil.test/' });
    c.onHeadersReceived(received({ requestId: 'mine', statusCode: 302 }));
    c.onBeforeRedirect({ ...base, requestId: 'mine', redirectUrl: 'https://host.test/next' });
    expect(watch.snapshot()).toMatchObject({ status: 302, redirectLocation: 'https://host.test/next', requestHeaders: ok });
  });

  it('ignores response events that arrive before the watch is bound (late events of a previous send)', () => {
    const c = new RepeaterCorrelator(EXT);
    const previous = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'old', requestHeaders: ok });
    previous.end();
    const watch = c.begin('GET', base.url);
    // The old request's response and redirect events show up while the new send has not reached the wire yet.
    c.onHeadersReceived(received({ requestId: 'old', statusCode: 418 }));
    c.onBeforeRedirect({ ...base, requestId: 'old', redirectUrl: 'https://host.test/old' });
    expect(watch.snapshot()).toEqual({});
    c.onSendHeaders({ ...base, requestId: 'new', requestHeaders: [{ name: 'B', value: '2' }] });
    // ... and after binding they are still foreign.
    c.onHeadersReceived(received({ requestId: 'old', statusCode: 418 }));
    c.onHeadersReceived(received({ requestId: 'new', statusCode: 200 }));
    expect(watch.snapshot()).toMatchObject({ status: 200, requestHeaders: [{ name: 'B', value: '2' }] });
    expect(previous.snapshot()).toMatchObject({ requestHeaders: ok });
    expect(previous.snapshot().status).toBeUndefined();
  });

  it('a second candidate requestId for the same method and URL makes the metadata unavailable', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'a', requestHeaders: ok });
    c.onHeadersReceived(received({ requestId: 'a' }));
    c.onSendHeaders({ ...base, requestId: 'b', requestHeaders: [{ name: 'Z', value: '9' }] });
    expect(watch.snapshot()).toEqual({ metadata: 'ambiguous' });
    // Nothing recorded afterwards, for either request.
    c.onHeadersReceived(received({ requestId: 'a', statusCode: 201 }));
    c.onHeadersReceived(received({ requestId: 'b', statusCode: 202 }));
    c.onBeforeRedirect({ ...base, requestId: 'b', redirectUrl: 'https://host.test/x' });
    expect(watch.snapshot()).toEqual({ metadata: 'ambiguous' });
  });

  it('events after end() are ignored', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'a', requestHeaders: ok });
    watch.end();
    c.onHeadersReceived(received({ requestId: 'a' }));
    c.onSendHeaders({ ...base, requestId: 'b', requestHeaders: ok });
    expect(watch.snapshot()).toEqual({ requestHeaders: ok });
  });

  it('events that do not match method, initiator or tab never bind', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'x', tabId: 7, requestHeaders: ok });
    c.onSendHeaders({ ...base, requestId: 'y', method: 'POST', requestHeaders: ok });
    c.onSendHeaders({ ...base, requestId: 'z', initiator: 'https://host.test', requestHeaders: ok });
    c.onSendHeaders({ ...base, requestId: 'mine', requestHeaders: ok });
    expect(watch.snapshot()).toEqual({ requestHeaders: ok });
  });
});

describe('onBeforeRedirect carries real data (merge, never discard)', () => {
  const hdrs = [{ name: 'Set-Cookie', value: 's=1' }, { name: 'Location', value: '/n' }];
  const redirect = (extra: Partial<RepeaterWebRequestDetails> = {}): RepeaterWebRequestDetails =>
    ({ ...base, requestId: 'mine', redirectUrl: 'https://host.test/n', statusCode: 302, statusLine: 'HTTP/1.1 302 Found',
      responseHeaders: hdrs, ...extra });

  it('as the only usable event it provides status, status text, headers and the target', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'mine', requestHeaders: [] });
    c.onBeforeRedirect(redirect());
    expect(watch.snapshot()).toMatchObject({
      status: 302, statusText: 'Found', redirectLocation: 'https://host.test/n', responseHeaders: hdrs,
    });
  });

  it('fields it omits keep the values from onHeadersReceived, and vice versa', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'mine', requestHeaders: [] });
    c.onHeadersReceived({ ...base, requestId: 'mine', statusCode: 302, statusLine: 'HTTP/1.1 302 Found', responseHeaders: hdrs });
    c.onBeforeRedirect({ ...base, requestId: 'mine', redirectUrl: 'https://host.test/n' });
    expect(watch.snapshot()).toMatchObject({
      status: 302, statusText: 'Found', redirectLocation: 'https://host.test/n', responseHeaders: hdrs,
    });
    // The other order: the redirect event first, then headers-received without a redirect target.
    const second = c.begin('POST', 'https://host.test/p');
    const post = { ...base, method: 'POST', url: 'https://host.test/p', requestId: 'p1' };
    c.onSendHeaders({ ...post, requestHeaders: [] });
    c.onBeforeRedirect({ ...post, redirectUrl: 'https://host.test/q', statusCode: 307, statusLine: 'HTTP/1.1 307 Temporary Redirect' });
    c.onHeadersReceived({ ...post, responseHeaders: hdrs });
    expect(second.snapshot()).toMatchObject({
      status: 307, statusText: 'Temporary Redirect', redirectLocation: 'https://host.test/q', responseHeaders: hdrs,
    });
  });

  it('a foreign requestId never contributes', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'mine', requestHeaders: [] });
    c.onBeforeRedirect(redirect({ requestId: 'other' }));
    expect(watch.snapshot()).toEqual({ requestHeaders: [] });
  });
});

describe('missing versus explicitly empty responseHeaders', () => {
  it('an event without responseHeaders leaves them unknown; an empty list is recorded as empty', () => {
    const c = new RepeaterCorrelator(EXT);
    const missing = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestHeaders: [] });
    c.onHeadersReceived({ ...base, statusCode: 200, statusLine: 'HTTP/1.1 200 OK' });
    expect(missing.snapshot().status).toBe(200);
    expect(missing.snapshot().responseHeaders).toBeUndefined();
    missing.end();

    const empty = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'second', requestHeaders: [] });
    c.onHeadersReceived({ ...base, requestId: 'second', statusCode: 200, statusLine: 'HTTP/1.1 200 OK', responseHeaders: [] });
    expect(empty.snapshot().responseHeaders).toEqual([]);
  });

  it('a later event without headers does not erase earlier ones', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestHeaders: [] });
    c.onHeadersReceived({ ...base, statusCode: 302, statusLine: 'HTTP/1.1 302 Found', responseHeaders: [{ name: 'A', value: '1' }] });
    c.onBeforeRedirect({ ...base, redirectUrl: 'https://host.test/z' });
    expect(watch.snapshot().responseHeaders).toEqual([{ name: 'A', value: '1' }]);
  });
});

describe('binding window opens at dispatch', () => {
  it('ignores a delayed previous ID and preserves the current redirect even when the browser clock is behind', () => {
    const c = new RepeaterCorrelator(EXT);
    const previous = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'old' });
    previous.end();

    const watch = c.begin('GET', base.url);
    const current = { ...base, requestId: 'new', timeStamp: Date.now() - 50 };
    const headers = [{ name: 'Location', value: '/next' }];
    c.onSendHeaders({ ...base, requestId: 'old', timeStamp: Date.now() });
    c.onSendHeaders({ ...current, requestHeaders: [] });
    c.onBeforeRedirect({ ...current, statusCode: 307, statusLine: 'HTTP/1.1 307 Temporary Redirect',
      responseHeaders: headers, redirectUrl: 'https://host.test/next' });
    expect(watch.snapshot()).toEqual({ requestHeaders: [], status: 307, statusText: 'Temporary Redirect',
      responseHeaders: headers, redirectLocation: 'https://host.test/next' });
  });

  it('retires IDs seen outside a bound watch, including every candidate of an ambiguous send', () => {
    const c = new RepeaterCorrelator(EXT);
    c.onSendHeaders({ ...base, requestId: 'before' });
    c.onHeadersReceived({ ...base, requestId: 'headers' });
    const previous = c.begin('GET', base.url);
    c.onBeforeRedirect({ ...base, requestId: 'unbound' });
    for (const requestId of ['a', 'b', 'c']) c.onSendHeaders({ ...base, requestId });
    expect(previous.snapshot()).toEqual({ metadata: 'ambiguous' });
    previous.end();
    c.onBeforeRedirect({ ...base, requestId: 'redirect' });

    const watch = c.begin('GET', base.url);
    for (const requestId of ['before', 'headers', 'unbound', 'a', 'b', 'c', 'redirect']) {
      c.onSendHeaders({ ...base, requestId, requestHeaders: [] });
    }
    expect(watch.snapshot()).toEqual({});
    c.onSendHeaders({ ...base, requestId: 'new', requestHeaders: [] });
    expect(watch.snapshot()).toEqual({ requestHeaders: [] });
  });

  it('evicts retired IDs in FIFO order independently for each request key', () => {
    const c = new RepeaterCorrelator(EXT);
    for (let i = 0; i <= 256; i++) c.onSendHeaders({ ...base, requestId: String(i) });
    const watch = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: '1', requestHeaders: [] });
    expect(watch.snapshot()).toEqual({});
    c.onSendHeaders({ ...base, requestId: '0', requestHeaders: [] });
    expect(watch.snapshot()).toEqual({ requestHeaders: [] });

    const post = c.begin('POST', base.url);
    c.onSendHeaders({ ...base, method: 'POST', requestId: '1', requestHeaders: [] });
    expect(post.snapshot()).toEqual({ requestHeaders: [] });
  });

  it('two same-id send events (auth challenge) stay bound to one request', () => {
    const c = new RepeaterCorrelator(EXT);
    const watch = c.begin('GET', base.url);
    c.onSendHeaders({ ...base, requestId: 'a', timeStamp: 1, requestHeaders: [{ name: 'X', value: '1' }] });
    c.onHeadersReceived({ ...base, requestId: 'a', timeStamp: 2, statusCode: 401, statusLine: 'HTTP/1.1 401 U', responseHeaders: [] });
    c.onSendHeaders({ ...base, requestId: 'a', timeStamp: 3, requestHeaders: [{ name: 'X', value: '2' }] });
    c.onHeadersReceived({ ...base, requestId: 'a', timeStamp: 4, statusCode: 200, statusLine: 'HTTP/1.1 200 OK', responseHeaders: [] });
    expect(watch.snapshot()).toMatchObject({ status: 200, requestHeaders: [{ name: 'X', value: '2' }] });
  });
});
