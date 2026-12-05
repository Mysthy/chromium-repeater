import assert from 'node:assert/strict';
import { beforeEach, test } from 'vitest';
import type { PortMessage } from '../../shared/messages';
import { InterceptService, type InterceptCdp } from './service';

interface SentCommand { target: { tabId: number; sessionId?: string }; method: string; params?: Record<string, unknown> }

function harness(opts: { captured?: Set<number> } = {}) {
  const captured = opts.captured ?? new Set([1]);
  const sent: SentCommand[] = [];
  const messages: PortMessage[] = [];
  const fetchCalls: { tabId: number; enabled: boolean }[] = [];
  const cdp: InterceptCdp = {
    has: tabId => captured.has(tabId),
    setFetchEnabled: async (tabId, enabled) => { fetchCalls.push({ tabId, enabled }); },
  };
  const service = new InterceptService({
    cdp,
    send: async (target, method, params) => { sent.push({ target, method, ...(params ? { params } : {}) }); },
    broadcast: m => messages.push(m),
    now: () => 1000,
  });
  const pause = (id: string, over: Record<string, unknown> = {}) => service.onFetchEvent(1, 'sess', 'Fetch.requestPaused', {
    requestId: id, resourceType: 'XHR',
    request: { method: 'GET', url: 'https://example.com/a', headers: { Accept: '*/*' }, ...over },
  });
  return { service, sent, messages, fetchCalls, pause };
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
