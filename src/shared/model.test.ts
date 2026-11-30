import { describe, expect, it } from 'vitest';
import { toSummary, type Exchange } from './model';

const base = (): Exchange => ({
  id: 'r:s:1:0', kind: 'exchange', recordingId: 'r', source: 'cdp', tabId: 1, requestId: '1', redirectHop: 0,
  startedAt: 1, method: 'GET', url: 'https://example.com/', host: 'example.com',
  requestHeaders: [], requestHeadersSource: 'none',
  requestBody: { state: 'none' }, responseBody: { state: 'captured', size: 5 },
  flags: [], inScope: true, lastAccessedAt: 1,
});

describe('toSummary', () => {
  it('copies wireStatus and gap when present', () => {
    const gap = { reason: 'worker-restart', from: 10, to: 20 };
    const s = toSummary({ ...base(), status: 200, wireStatus: 304, gap });
    expect(s.wireStatus).toBe(304);
    expect(s.gap).toEqual(gap);
    expect(s.responseSize).toBe(5);
  });

  it('omits wireStatus and gap when absent', () => {
    const s = toSummary(base());
    expect('wireStatus' in s).toBe(false);
    expect('gap' in s).toBe(false);
  });
});
