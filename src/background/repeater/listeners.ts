import type { RepeaterCorrelator, RepeaterWebRequestDetails } from './correlate';

/**
 * MV3 rule: call synchronously at the top level of the service worker. The listeners only read events and never
 * block. `tabId: -1` restricts them to requests that do not belong to a tab.
 */
export function registerRepeaterListeners(correlator: RepeaterCorrelator): void {
  const filter = { urls: ['<all_urls>'], tabId: -1 };
  const wr = chrome.webRequest;
  // The extraInfoSpec unions in @types/chrome differ per event; the runtime values are what Chrome documents.
  const add = (event: { addListener: (...args: any[]) => void }, handler: (d: RepeaterWebRequestDetails) => void, spec: string[]) =>
    event.addListener((details: unknown) => { handler(details as RepeaterWebRequestDetails); }, filter, spec);
  add(wr.onSendHeaders, d => correlator.onSendHeaders(d), ['requestHeaders', 'extraHeaders']);
  add(wr.onHeadersReceived, d => correlator.onHeadersReceived(d), ['responseHeaders', 'extraHeaders']);
  add(wr.onBeforeRedirect, d => correlator.onBeforeRedirect(d), ['responseHeaders', 'extraHeaders']);
}
