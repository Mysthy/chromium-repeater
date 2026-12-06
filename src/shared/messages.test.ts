import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isRuntimeRequest, isValidTargetHost } from './messages';
import { exchangeId, gapExchangeId, webRequestExchangeId, toSummary } from './model';
import { exchange } from '../test/exchange';

const target = { scheme: 'http', host: 'localhost', port: 8080 };
const send = { type: 'repeater/send', tabId: 't', raw: '', target };
const withTarget = (changes: Record<string, unknown>) => ({ ...send, target: { ...target, ...changes } });

test('validates runtime requests including optional capture mode', () => {
  for (const value of [send, { type: 'capture/start', tabId: 0 }, { type: 'capture/start', tabId: 2, mode: 'webRequest' },
    { type: 'capture/start', tabId: 2, mode: 'cdp' }, { type: 'capture/stop', tabId: 1 },
    ...['capture/state', 'history/clear', 'settings/changed'].map(type => ({ type }))]) assert.ok(isRuntimeRequest(value));
  for (const value of [null, [], {}, { type: 'other' }, { type: 'capture/start', tabId: 1, mode: 'off' },
    { type: 'capture/stop', tabId: -1 }, { type: 'capture/start', tabId: '1' }, { ...send, target: null },
    { ...send, target: { ...send.target, port: 65536 } }]) assert.ok(!isRuntimeRequest(value));
});
test('rejects non-objects, unknown types and prototype-style type values', () => {
  for (const value of [undefined, null, 0, 1, '', 'capture/state', true, [], [{ type: 'capture/state' }], () => 0, Symbol('x'),
    { type: undefined }, { type: null }, { type: 1 }, { type: ['capture/state'] }, { type: 'Capture/State' }, { type: 'capture/state ' },
    { type: 'toString' }, { type: '__proto__' }, { type: 'constructor' }, { type: 'capture/' }]) {
    assert.equal(isRuntimeRequest(value), false, String(value));
  }
});
test('capture requests need a non-negative integer tab id', () => {
  for (const type of ['capture/start', 'capture/stop']) {
    for (const tabId of [0, 1, 42, 2 ** 31]) assert.ok(isRuntimeRequest({ type, tabId }), type + tabId);
    for (const tabId of [-1, -0.5, 1.5, NaN, Infinity, -Infinity, 2 ** 53, '1', '', null, undefined, true, [], {}, [1]]) {
      assert.equal(isRuntimeRequest({ type, tabId }), false, type + String(tabId));
    }
    assert.equal(isRuntimeRequest({ type }), false);
  }
  for (const mode of [null, 'off', 'CDP', '', 1, {}, []]) assert.equal(isRuntimeRequest({ type: 'capture/start', tabId: 1, mode }), false, String(mode));
});
test('repeater/send validates tab id, raw text, scheme, host and port', () => {
  assert.ok(isRuntimeRequest({ ...send, target: { scheme: 'https', host: 'example.com' } }));
  assert.ok(isRuntimeRequest({ ...send, raw: 'GET / HTTP/1.1\r\n\r\n' }));
  for (const bad of [{ tabId: '' }, { tabId: 1 }, { tabId: undefined }, { raw: 1 }, { raw: undefined }, { raw: null }, { target: undefined },
    { target: [] }, { target: 'http://localhost' }, { target: 5 }]) {
    assert.equal(isRuntimeRequest({ ...send, ...bad }), false, JSON.stringify(bad));
  }
  for (const scheme of ['ftp', 'ws', 'HTTP', '', undefined, 1, 'http:']) assert.equal(isRuntimeRequest(withTarget({ scheme })), false, String(scheme));
  for (const port of [1, 80, 65535]) assert.ok(isRuntimeRequest(withTarget({ port })), String(port));
  assert.ok(isRuntimeRequest(withTarget({ port: undefined })));
  for (const port of [0, -1, 65536, 1.5, NaN, Infinity, '80', null, true, {}, []]) assert.equal(isRuntimeRequest(withTarget({ port })), false, String(port));
});
test('repeater/send host must be a bare hostname or bracketed IPv6 literal', () => {
  for (const host of ['localhost', 'example.com', 'EXAMPLE.com', 'a-b.c_d.test', '127.0.0.1', '[::1]', '[2001:db8::1]', '[::ffff:1.2.3.4]',
    'example.com.', 'xn--e1afmkfd.xn--p1ai', 'пример.рф', 'a']) {
    assert.ok(isValidTargetHost(host), host);
    assert.ok(isRuntimeRequest(withTarget({ host })), host);
  }
  for (const host of ['', ' ', ' example.com', 'example.com ', 'exa mple.com', 'user@example.com', 'example.com@evil.test', 'example.com/path',
    'example.com/', 'example.com:8080', 'example.com:', ':8080', 'example.com?x=1', 'example.com#frag', 'example.com\\evil', 'example.com\nHost: x',
    'example.com\r\n', 'exa\tmple', 'exa\0mple', '%65xample.com', 'example.com%2f', 'http://example.com', '//example.com', '[::1', '::1', '[::1]:80',
    '[::1]/x', '[zzz]', '[]', '[::1]@x', '*.example.com', 'exa*mple.com', '1.2.3', '0x7f.1', '999.1.1.1', '127.1', 'a'.repeat(300), '.', '..',
    'exa<mple', 'exa"mple', 'exa|mple', 'exa^mple', 'exa[mple', 'exa]mple', 'a,b', 'a;b', 'a=b', 'a&b', 'a+b', 'a!b', 'a~b']) {
    assert.equal(isValidTargetHost(host), false, JSON.stringify(host));
    assert.equal(isRuntimeRequest(withTarget({ host })), false, JSON.stringify(host));
  }
  for (const host of [undefined, null, 5, {}, [], ['a.test'], true]) assert.equal(isValidTargetHost(host), false, String(host));
  assert.equal(isRuntimeRequest(withTarget({ host: undefined })), false);
});
const startAttack = {
  type: 'intruder/start',
  attack: {
    title: 'T', target: { scheme: 'https', host: 'host.test' }, markedRaw: 'GET / HTTP/1.1\r\n\r\n',
    type: 'sniper', sets: [], grepMatch: [], grepExtract: [], throttleMs: 0, concurrency: 5,
  },
};
test('intruder/start validates the attack shape', () => {
  assert.ok(isRuntimeRequest(startAttack));
  for (const t of ['sniper', 'battering-ram', 'pitchfork', 'cluster-bomb']) {
    assert.ok(isRuntimeRequest({ ...startAttack, attack: { ...startAttack.attack, type: t } }), t);
  }
  const bad = (changes: Record<string, unknown>) => ({ ...startAttack, attack: { ...startAttack.attack, ...changes } });
  for (const value of [{ ...startAttack, attack: null }, { ...startAttack, attack: [] }, bad({ title: 1 }),
    bad({ markedRaw: 1 }), bad({ type: 'other' }), bad({ type: 'SNIPER' }), bad({ sets: 'x' }), bad({ grepMatch: null }),
    bad({ grepExtract: {} }), bad({ throttleMs: -1 }), bad({ throttleMs: NaN }), bad({ throttleMs: '0' }),
    bad({ concurrency: 0 }), bad({ concurrency: '1' }), bad({ concurrency: NaN }),
    bad({ target: { scheme: 'ftp', host: 'host.test' } }), bad({ target: { scheme: 'https', host: 'bad host' } })]) {
    assert.equal(isRuntimeRequest(value), false, JSON.stringify(value));
  }
});
test('intruder control messages need a non-empty attack id', () => {
  for (const type of ['intruder/pause', 'intruder/resume', 'intruder/stop', 'intruder/delete']) {
    assert.ok(isRuntimeRequest({ type, attackId: 'a' }), type);
    for (const attackId of ['', 1, null, undefined, {}, []]) {
      assert.equal(isRuntimeRequest({ type, attackId }), false, type + String(attackId));
    }
  }
});

test('intercept messages validate tab id and request id', () => {
  for (const type of ['intercept/enable', 'intercept/disable', 'intercept/forward-all']) {
    assert.ok(isRuntimeRequest({ type, tabId: 0 }), type);
    for (const tabId of [-1, '1', 1.5, null, undefined]) assert.equal(isRuntimeRequest({ type, tabId }), false, type + String(tabId));
  }
  assert.ok(isRuntimeRequest({ type: 'intercept/state' }));
  assert.ok(isRuntimeRequest({ type: 'intercept/forward', tabId: 1, id: 'r1' }));
  assert.ok(isRuntimeRequest({ type: 'intercept/forward', tabId: 1, id: 'r1', raw: 'GET / HTTP/1.1\r\n\r\n' }));
  assert.ok(isRuntimeRequest({ type: 'intercept/drop', tabId: 1, id: 'r1' }));
  for (const bad of [{ tabId: 1 }, { tabId: 1, id: '' }, { tabId: -1, id: 'r1' }, { tabId: 1, id: 'r1', raw: 5 }]) {
    assert.equal(isRuntimeRequest({ type: 'intercept/forward', ...bad }), false, JSON.stringify(bad));
  }
  assert.equal(isRuntimeRequest({ type: 'intercept/drop', tabId: 1, id: 1 }), false);
});

test('IDs and summary projection are stable contracts', () => {
  assert.equal(exchangeId('r', 'main', '1', 2), 'r:main:1:2');
  assert.equal(webRequestExchangeId('r', '1'), 'wr:r:1');
  assert.equal(gapExchangeId('r', 2), 'gap:r:2');
  const e = exchange({ responseBody: { state: 'captured', size: 4 } });
  const s = toSummary(e);
  assert.equal(s.responseSize, 4);
  assert.equal(s.responseBodyState, 'captured');
  assert.ok(!('requestHeaders' in s));
});
