import assert from 'node:assert/strict';
import { beforeEach, test } from 'vitest';
import { base64Encode, utf8Decode, utf8Encode } from '../../core/bytes';
import type { MatchReplaceRule } from '../../core/intercept/rules';
import type { PortMessage } from '../../shared/messages';
import type { Scope } from '../../core/scope';
import { InterceptService, type InterceptCdp } from './service';

interface SentCommand { target: { tabId: number; sessionId?: string }; method: string; params?: Record<string, unknown> }

function harness(opts: { captured?: Set<number>; rules?: MatchReplaceRule[]; responseBody?: string; scope?: Scope; maxBodyBytes?: number } = {}) {
  const captured = opts.captured ?? new Set([1]);
  const matchReplaceRules = opts.rules ?? [];
  const sent: SentCommand[] = [];
  const messages: PortMessage[] = [];
  const fetchCalls: { tabId: number; enabled: boolean }[] = [];
  const cdp: InterceptCdp = {
    has: tabId => captured.has(tabId),
    setFetchEnabled: async (tabId, enabled) => { fetchCalls.push({ tabId, enabled }); },
  };
  const service = new InterceptService({
    cdp,
    send: async (target, method, params) => {
      sent.push({ target, method, ...(params ? { params } : {}) });
      if (method === 'Fetch.getResponseBody') {
        return { body: base64Encode(utf8Encode(opts.responseBody ?? 'original-body')), base64Encoded: true };
      }
      return undefined;
    },
    broadcast: m => messages.push(m),
    getSettings: () => ({ matchReplaceRules, ...(opts.scope ? { scope: opts.scope } : {}),
      ...(opts.maxBodyBytes ? { maxBodyBytes: opts.maxBodyBytes } : {}) }),
    now: () => 1000,
  });
  const pause = (id: string, over: Record<string, unknown> = {}) => service.onFetchEvent(1, 'sess', 'Fetch.requestPaused', {
    requestId: id, resourceType: 'XHR',
    request: { method: 'GET', url: 'https://example.com/a', headers: { Accept: '*/*' }, ...over },
  });
  const pauseResponse = (id: string, over: Record<string, unknown> = {}) => service.onFetchEvent(1, 'sess', 'Fetch.requestPaused', {
    requestId: id, resourceType: 'XHR',
    request: { method: 'GET', url: 'https://example.com/a', headers: { Accept: '*/*' } },
    responseStatusCode: 200, responseStatusText: 'OK',
    responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }], ...over,
  });
  return { service, sent, messages, fetchCalls, pause, pauseResponse };
}

let h: ReturnType<typeof harness>;
beforeEach(() => { h = harness(); });

test('enable refuses a tab that is not captured in debugger mode', async () => {
  const bad = harness({ captured: new Set() });
  await assert.rejects(() => bad.service.enable(1), /debugger capture/);
});

test('enable arms the Fetch domain and broadcasts state', async () => {
  await h.service.enable(1);
  assert.deepEqual(h.fetchCalls, [{ tabId: 1, enabled: true }]);
  assert.ok(h.messages.some(m => m.type === 'intercept-state' && m.tabs.some(t => t.tabId === 1 && t.enabled)));
});

test('a paused request while armed is queued and broadcast with an editable raw message', async () => {
  await h.service.enable(1);
  h.pause('r1');
  const paused = h.messages.find(m => m.type === 'intercept-paused');
  assert.ok(paused && paused.type === 'intercept-paused');
  assert.equal(paused.request.id, 'r1');
  assert.match(paused.request.raw, /^GET \/a HTTP\/1\.1\r\nHost: example\.com/);
  assert.equal(h.service.state().pending.length, 1);
  assert.equal(h.sent.length, 0); // still paused, nothing sent yet
});

test('a paused request while disabled is let through immediately', async () => {
  h.pause('r1'); // never enabled
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].method, 'Fetch.continueRequest');
  assert.deepEqual(h.sent[0].params, { requestId: 'r1' });
});

test('forward without edits continues the original request', async () => {
  await h.service.enable(1);
  h.pause('r1');
  await h.service.forward(1, 'r1');
  assert.deepEqual(h.sent.at(-1), { target: { tabId: 1, sessionId: 'sess' }, method: 'Fetch.continueRequest', params: { requestId: 'r1' } });
  assert.equal(h.service.state().pending.length, 0);
  assert.ok(h.messages.some(m => m.type === 'intercept-resolved' && m.action === 'forward'));
});

test('forward with an edited raw request sends the rewritten url, method and body', async () => {
  await h.service.enable(1);
  h.pause('r1');
  await h.service.forward(1, 'r1', 'POST /b?x=1 HTTP/1.1\r\nHost: example.com\r\nX-E: y\r\n\r\nhi');
  const last = h.sent.at(-1)!;
  assert.equal(last.method, 'Fetch.continueRequest');
  assert.equal(last.params!.url, 'https://example.com/b?x=1');
  assert.equal(last.params!.method, 'POST');
  assert.ok(typeof last.params!.postData === 'string');
});

test('forward with an unparseable raw request throws and keeps it paused', async () => {
  await h.service.enable(1);
  h.pause('r1');
  await assert.rejects(() => h.service.forward(1, 'r1', 'garbage line\r\n\r\n'));
  assert.equal(h.service.state().pending.length, 1);
});

test('drop fails the request with BlockedByClient', async () => {
  await h.service.enable(1);
  h.pause('r1');
  await h.service.drop(1, 'r1');
  const last = h.sent.at(-1)!;
  assert.equal(last.method, 'Fetch.failRequest');
  assert.equal(last.params!.errorReason, 'BlockedByClient');
  assert.ok(h.messages.some(m => m.type === 'intercept-resolved' && m.action === 'drop'));
});

test('disable forwards everything still paused and disarms the Fetch domain', async () => {
  await h.service.enable(1);
  h.pause('r1');
  h.pause('r2');
  await h.service.disable(1);
  assert.equal(h.service.state().pending.length, 0);
  assert.equal(h.sent.filter(s => s.method === 'Fetch.continueRequest').length, 2);
  assert.ok(h.fetchCalls.some(c => c.enabled === false));
});

test('closeTab forgets the tab state', async () => {
  await h.service.enable(1);
  h.pause('r1');
  h.service.closeTab(1);
  assert.deepEqual(h.service.state(), { tabs: [], pending: [] });
});

const flush = () => new Promise(res => setTimeout(res, 0));

// ---- response interception (§1A) ------------------------------------------

test('a paused response while armed is queued with phase response, status and an editable raw head', async () => {
  await h.service.enable(1);
  h.pauseResponse('r1');
  const paused = h.messages.find(m => m.type === 'intercept-paused');
  assert.ok(paused && paused.type === 'intercept-paused');
  assert.equal(paused.request.phase, 'response');
  assert.equal(paused.request.status, 200);
  assert.equal(paused.request.statusText, 'OK');
  assert.equal(paused.request.raw, 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n');
  assert.equal(h.service.state().pending.length, 1);
  assert.equal(h.sent.length, 0); // still paused, body not fetched yet
});

test('a paused response while disabled is let through with continueResponse', async () => {
  h.pauseResponse('r1'); // never enabled
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].method, 'Fetch.continueResponse');
  assert.deepEqual(h.sent[0].params, { requestId: 'r1' });
});

test('responseBody reads the paused body and returns the full raw response', async () => {
  const hb = harness({ responseBody: 'the-body' });
  await hb.service.enable(1);
  hb.pauseResponse('r1');
  const raw = await hb.service.responseBody(1, 'r1');
  assert.ok(hb.sent.some(s => s.method === 'Fetch.getResponseBody'));
  assert.ok(raw.endsWith('\r\n\r\nthe-body'), raw);
});

test('forward of an unedited response continues it with continueResponse', async () => {
  await h.service.enable(1);
  h.pauseResponse('r1');
  await h.service.forward(1, 'r1');
  assert.deepEqual(h.sent.at(-1), { target: { tabId: 1, sessionId: 'sess' }, method: 'Fetch.continueResponse', params: { requestId: 'r1' } });
  assert.equal(h.service.state().pending.length, 0);
  assert.ok(h.messages.some(m => m.type === 'intercept-resolved' && m.action === 'forward'));
});

test('forward of an edited response fulfills it with the rewritten status, headers and body', async () => {
  await h.service.enable(1);
  h.pauseResponse('r1');
  await h.service.forward(1, 'r1', 'HTTP/1.1 403 Forbidden\r\nX-E: y\r\n\r\nnope');
  const last = h.sent.at(-1)!;
  assert.equal(last.method, 'Fetch.fulfillRequest');
  assert.equal(last.params!.responseCode, 403);
  assert.deepEqual(last.params!.responseHeaders, [{ name: 'X-E', value: 'y' }]);
  assert.equal(utf8Decode(Buffer.from(last.params!.body as string, 'base64')), 'nope');
});

test('drop of a paused response fails the request with BlockedByClient', async () => {
  await h.service.enable(1);
  h.pauseResponse('r1');
  await h.service.drop(1, 'r1');
  const last = h.sent.at(-1)!;
  assert.equal(last.method, 'Fetch.failRequest');
  assert.equal(last.params!.errorReason, 'BlockedByClient');
});

// ---- Match & Replace (§1B) ------------------------------------------------

test('a matching request rule rewrites and continues silently without enqueueing', async () => {
  const hb = harness({ rules: [{ id: 'a', enabled: true, phase: 'request', part: 'url', match: '/a', replace: '/b' }] });
  await hb.service.enable(1);
  hb.pause('r1');
  assert.equal(hb.service.state().pending.length, 0);
  assert.ok(!hb.messages.some(m => m.type === 'intercept-paused'));
  const last = hb.sent.at(-1)!;
  assert.equal(last.method, 'Fetch.continueRequest');
  assert.equal(last.params!.url, 'https://example.com/b');
});

test('a request rule that does not match leaves the request to a manual pause', async () => {
  const hb = harness({ rules: [{ id: 'a', enabled: true, phase: 'request', part: 'url', match: '/zzz', replace: '/b' }] });
  await hb.service.enable(1);
  hb.pause('r1');
  assert.equal(hb.service.state().pending.length, 1);
  assert.ok(hb.messages.some(m => m.type === 'intercept-paused'));
});

test('a disabled request rule is ignored and the request pauses manually', async () => {
  const hb = harness({ rules: [{ id: 'a', enabled: false, phase: 'request', part: 'url', match: '/a', replace: '/b' }] });
  await hb.service.enable(1);
  hb.pause('r1');
  assert.equal(hb.service.state().pending.length, 1);
});

test('a matching response status rule continues the response (keeping its body) without reading it', async () => {
  const hb = harness({ rules: [{ id: 's', enabled: true, phase: 'response', part: 'status', match: '200', replace: '403' }] });
  await hb.service.enable(1);
  hb.pauseResponse('r1');
  await flush();
  assert.equal(hb.service.state().pending.length, 0);
  assert.ok(!hb.messages.some(m => m.type === 'intercept-paused'));
  assert.ok(!hb.sent.some(s => s.method === 'Fetch.getResponseBody'));
  const last = hb.sent.at(-1)!;
  // fulfillRequest without a body would synthesize an empty response; continueResponse keeps the server's body.
  assert.equal(last.method, 'Fetch.continueResponse');
  assert.equal(last.params!.responseCode, 403);
  assert.equal(last.params!.body, undefined);
});

test('a response body rule never decodes a binary response; it passes through untouched', async () => {
  const hb = harness({ rules: [{ id: 'b', enabled: true, phase: 'response', part: 'body', match: 'x', replace: 'y' }] });
  await hb.service.enable(1);
  hb.pauseResponse('r1', { responseHeaders: [{ name: 'Content-Type', value: 'image/png' }] });
  await flush();
  assert.ok(!hb.sent.some(s => s.method === 'Fetch.getResponseBody'));
  assert.ok(!hb.sent.some(s => s.method === 'Fetch.fulfillRequest'));
});

test('a response body rule skips a body declared larger than the cap', async () => {
  const hb = harness({ maxBodyBytes: 10, rules: [{ id: 'b', enabled: true, phase: 'response', part: 'body', match: 'o', replace: '0' }] });
  await hb.service.enable(1);
  hb.pauseResponse('r1', { responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }, { name: 'Content-Length', value: '999999' }] });
  await flush();
  assert.ok(!hb.sent.some(s => s.method === 'Fetch.getResponseBody'));
});

test('a rewritten response body drops the stale Content-Length header', async () => {
  const hb = harness({ rules: [{ id: 'b', enabled: true, phase: 'response', part: 'body', match: 'original', replace: 'much-longer-patched' }] });
  await hb.service.enable(1);
  hb.pauseResponse('r1', { responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }, { name: 'Content-Length', value: '13' }] });
  await flush();
  const last = hb.sent.at(-1)!;
  assert.equal(last.method, 'Fetch.fulfillRequest');
  assert.ok(!(last.params!.responseHeaders as { name: string }[]).some(h => /content-length/i.test(h.name)));
});

test('out-of-scope traffic is never paused or rewritten', async () => {
  const hb = harness({
    scope: { include: [{ enabled: true, protocol: 'https', host: 'owned.test' }], exclude: [] },
    rules: [{ id: 'h', enabled: true, phase: 'request', part: 'header', match: '', replace: 'Authorization: Bearer secret' }],
  });
  await hb.service.enable(1);
  hb.pause('r1'); // https://example.com/a is outside the scope
  assert.equal(hb.service.state().pending.length, 0);
  const last = hb.sent.at(-1)!;
  assert.equal(last.method, 'Fetch.continueRequest');
  assert.deepEqual(last.params, { requestId: 'r1' });
});

test('a matching response body rule reads the body, rewrites it and fulfills', async () => {
  const hb = harness({
    rules: [{ id: 'b', enabled: true, phase: 'response', part: 'body', match: 'original', replace: 'patched' }],
    responseBody: 'original-body',
  });
  await hb.service.enable(1);
  hb.pauseResponse('r1');
  await flush();
  assert.ok(hb.sent.some(s => s.method === 'Fetch.getResponseBody'));
  assert.equal(hb.service.state().pending.length, 0);
  const last = hb.sent.at(-1)!;
  assert.equal(last.method, 'Fetch.fulfillRequest');
  assert.equal(utf8Decode(Buffer.from(last.params!.body as string, 'base64')), 'patched-body');
});
