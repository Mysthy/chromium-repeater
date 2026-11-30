import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isRuntimeRequest } from './messages';
import { exchangeId, gapExchangeId, webRequestExchangeId, toSummary } from './model';
import { exchange } from '../test/exchange';

test('validates runtime requests including optional capture mode', () => {
  const send = { type: 'repeater/send', tabId: 't', raw: '', target: { scheme: 'http', host: 'localhost', port: 8080 } };
  for (const value of [send, { type: 'capture/start', tabId: 0 }, { type: 'capture/start', tabId: 2, mode: 'webRequest' },
    { type: 'capture/start', tabId: 2, mode: 'cdp' }, { type: 'capture/stop', tabId: 1 },
    ...['capture/state', 'history/clear', 'settings/changed'].map(type => ({ type }))]) assert.ok(isRuntimeRequest(value));
  for (const value of [null, [], {}, { type: 'other' }, { type: 'capture/start', tabId: 1, mode: 'off' },
    { type: 'capture/stop', tabId: -1 }, { type: 'capture/start', tabId: '1' }, { ...send, target: null },
    { ...send, target: { ...send.target, port: 65536 } }]) assert.ok(!isRuntimeRequest(value));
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
