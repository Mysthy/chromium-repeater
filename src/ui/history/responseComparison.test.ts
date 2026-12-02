import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { CapturedResponseSnapshot } from '../../shared/db';
import { exchange } from '../../test/exchange';
import { compareCapturedResponses, parseComparisonPair } from './responseComparison';

function snapshot(text: string, mimeType = 'text/plain'): CapturedResponseSnapshot {
  const data = new TextEncoder().encode(text);
  const record = exchange({
    responseHeadersSource: 'cdp-extra',
    responseHeaders: [{ name: 'Content-Type', value: mimeType }],
    responseBody: { state: 'captured', size: data.byteLength, bodyId: 'body', mimeType },
  });
  return {
    exchange: record,
    body: { id: 'body', exchangeId: record.id, part: 'response', data, size: data.byteLength, createdAt: 1, lastAccessedAt: 1 },
  };
}

test('finds status and header differences while hiding captured header values', () => {
  const left = snapshot('abc');
  left.exchange.responseHeaders!.push({ name: 'Set-Cookie', value: 'sid=previous-secret' });
  const right = snapshot('abc');
  right.exchange.wireStatus = 304;
  right.exchange.responseHeaders!.push({ name: 'set-cookie', value: 'sid=new-secret' });
  const result = compareCapturedResponses(left, right);
  assert.equal(result.status, 'different');
  assert.equal(result.headers.verdict, 'different');
  assert.equal(result.body.verdict, 'equal');
  assert.match(JSON.stringify(result.headers.diff), /set-cookie/);
  assert.doesNotMatch(JSON.stringify(result), /previous-secret|new-secret/);
});

test('handles identical prefixes of incomplete bodies and still reports a confirmed difference', () => {
  const left = snapshot('abc');
  left.exchange.responseBody.truncated = true;
  assert.equal(compareCapturedResponses(left, snapshot('abcd')).body.verdict, 'incomplete');
  assert.equal(compareCapturedResponses(left, snapshot('abd')).body.verdict, 'different');
  const missing = snapshot('');
  missing.body = undefined;
  const result = compareCapturedResponses(left, missing);
  assert.equal(result.body.verdict, 'incomplete');
  assert.equal(result.right.bodyInfo.state, 'unavailable-evicted');
});

test('distinguishes a protocol response with no body from a metadata-only capture', () => {
  const empty = { exchange: exchange({ status: 204, responseHeadersSource: 'cdp' }) };
  const metadata = { exchange: exchange({
    status: 204, source: 'webRequest', responseHeadersSource: 'webRequest',
    responseBody: { state: 'unavailable-webrequest' },
  }) };
  const result = compareCapturedResponses(empty, metadata);
  assert.equal(result.status, 'equal');
  assert.equal(result.headers.verdict, 'incomplete');
  assert.equal(result.body.verdict, 'incomplete');
});

test('renders redacted structured changes and keeps opaque body contents out of the result', () => {
  const a = snapshot('{"account":{"token":"first-secret","active":false}}', 'application/json');
  const b = snapshot('{"account":{"token":"second-secret","active":true}}', 'application/json');
  const result = compareCapturedResponses(a, b);
  assert.equal(result.body.verdict, 'different');
  assert.match(JSON.stringify(result.body.diff), /active/);
  assert.doesNotMatch(JSON.stringify(result), /first-secret|second-secret/);

  const opaque = compareCapturedResponses(snapshot('first-secret'), snapshot('second-secret'));
  assert.equal(opaque.body.verdict, 'different');
  assert.equal(opaque.body.diff, null);
});

test('redacts encoded form keys and suppresses malformed form previews', () => {
  const mime = 'application/x-www-form-urlencoded';
  const a = snapshot('%74oken=left-secret&theme=light', mime);
  const b = snapshot('%74oken=right-secret&theme=dark', mime);
  assert.match(JSON.stringify(compareCapturedResponses(a, b).body.diff), /theme/);
  assert.doesNotMatch(JSON.stringify(compareCapturedResponses(a, b)), /left-secret|right-secret/);
  const malformed = snapshot('%fftoken=left-secret', mime);
  assert.equal(compareCapturedResponses(malformed, b).body.diff, null);
});

test('parseComparisonPair validates worker message tuple shape', () => {
  assert.deepEqual(parseComparisonPair(['ex-1', 'ex-2']), ['ex-1', 'ex-2']);
  assert.equal(parseComparisonPair(null), null);
  assert.equal(parseComparisonPair(undefined), null);
  assert.equal(parseComparisonPair('ex-1'), null);
  assert.equal(parseComparisonPair(['ex-1']), null);
  assert.equal(parseComparisonPair(['ex-1', 'ex-2', 'ex-3']), null);
  assert.equal(parseComparisonPair(['', 'ex-2']), null);
  assert.equal(parseComparisonPair(['ex-1', 42]), null);
});
