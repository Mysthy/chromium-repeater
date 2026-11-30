import type { Exchange } from '../shared/model';

export function exchange(overrides: Partial<Exchange> = {}): Exchange {
  return {
    id: 'r:main:1:0', kind: 'exchange', recordingId: 'r', source: 'cdp', tabId: 2, requestId: '1',
    redirectHop: 0, startedAt: 100, endedAt: 140, method: 'GET', url: 'https://example.test/', host: 'example.test',
    requestHeaders: [], requestHeadersSource: 'cdp', status: 200, statusText: 'OK', responseHeaders: [],
    requestBody: { state: 'none' }, responseBody: { state: 'none' }, flags: [], inScope: true, lastAccessedAt: 100,
    ...overrides,
  };
}
