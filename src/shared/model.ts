import type { Header } from '../core/http/types';
import type { LintIssue } from '../core/lint';

export type CaptureSource = 'cdp' | 'webRequest';
export type BodyState = 'none' | 'pending' | 'captured' | 'skipped-out-of-scope' | 'skipped-mime'
  | 'skipped-too-large' | 'skipped-budget' | 'unavailable-redirect' | 'unavailable-evicted'
  | 'unavailable-webrequest' | 'unavailable-cache' | 'error' | 'evicted-lru';
export interface BodyInfo {
  state: BodyState;
  reason?: string;
  size?: number;
  bodyId?: string;
  mimeType?: string;
  truncated?: boolean;
}
export type ExchangeFlag = 'ambiguous-collector' | 'redirect' | 'not-modified' | 'from-cache'
  | 'from-service-worker' | 'incomplete' | 'failed' | 'popup' | 'child-target';
type HeaderSource = 'cdp-extra' | 'cdp' | 'webRequest';
export interface CaptureContext {
  frameId?: string | number;
  initiatorOrigin?: string;
  initiatorType?: string;
  cache?: 'disk' | 'prefetch' | 'service-worker' | 'browser';
  startedClock?: 'browser' | 'observer';
}
export interface Exchange {
  id: string;
  kind: 'exchange' | 'capture-gap';
  recordingId: string;
  source: CaptureSource;
  tabId: number;
  sessionId?: string;
  requestId: string;
  redirectHop: number;
  startedAt: number;
  endedAt?: number;
  method: string;
  url: string;
  host: string;
  httpVersion?: string;
  requestHeaders: Header[];
  requestHeadersSource: HeaderSource | 'none';
  status?: number;
  /** Wire status when it differs from `status` (e.g. 304 revalidation shown as 200). */
  wireStatus?: number;
  statusText?: string;
  responseHeaders?: Header[];
  responseHeadersSource?: HeaderSource;
  mimeType?: string;
  resourceType?: string;
  remoteAddress?: string;
  context?: CaptureContext;
  requestBody: BodyInfo;
  responseBody: BodyInfo;
  error?: string;
  flags: ExchangeFlag[];
  inScope: boolean;
  gap?: { reason: string; from: number; to?: number };
  lastAccessedAt: number;
}

export const exchangeId = (recordingId: string, sessionId: string, requestId: string, redirectHop: number) =>
  [recordingId, sessionId, requestId, redirectHop].join(':');
export const webRequestExchangeId = (recordingId: string, requestId: string) => ['wr', recordingId, requestId].join(':');
export const gapExchangeId = (recordingId: string, from: number) => ['gap', recordingId, from].join(':');

export interface ExchangeSummary extends Pick<Exchange,
  'id' | 'kind' | 'startedAt' | 'endedAt' | 'method' | 'url' | 'host' | 'status' | 'mimeType' | 'source' | 'tabId' | 'flags' | 'inScope' | 'error'> {
  recordingId?: string;
  sessionId?: string;
  requestId?: string;
  redirectHop?: number;
  startedClock?: CaptureContext['startedClock'];
  responseSize?: number;
  responseBodyState: BodyState;
  wireStatus?: number;
  gap?: { reason: string; from: number; to?: number };
}
export function toSummary(e: Exchange): ExchangeSummary {
  const { id, kind, startedAt, method, url, host, status, mimeType, source, tabId, flags, inScope, error } = e;
  const summary: ExchangeSummary = { id, kind, startedAt, method, url, host, status, mimeType, source, tabId, flags, inScope, error,
    recordingId: e.recordingId, requestId: e.requestId, redirectHop: e.redirectHop,
    responseSize: e.responseBody.size, responseBodyState: e.responseBody.state };
  if (e.endedAt !== undefined) summary.endedAt = e.endedAt;
  if (e.sessionId !== undefined) summary.sessionId = e.sessionId;
  if (e.context?.startedClock !== undefined) summary.startedClock = e.context.startedClock;
  if (e.wireStatus !== undefined) summary.wireStatus = e.wireStatus;
  if (e.gap !== undefined) summary.gap = e.gap;
  return summary;
}

export interface BodyRecord {
  id: string;
  exchangeId: string;
  part: 'request' | 'response';
  data: Uint8Array;
  size: number;
  mimeType?: string;
  createdAt: number;
  lastAccessedAt: number;
}
export interface Recording {
  id: string;
  tabId: number;
  source: CaptureSource;
  startedAt: number;
  endedAt?: number;
  endReason?: string;
}
export interface RepeaterTarget { scheme: 'http' | 'https'; host: string; port?: number }
export interface RepeaterTab {
  id: string;
  title: string;
  order: number;
  raw: string;
  target: RepeaterTarget;
  sourceExchangeId?: string;
  createdAt: number;
  updatedAt: number;
}
export type RepeaterRunStatus = 'pending' | 'completed' | 'failed' | 'blocked' | 'outcome-unknown';
export interface RepeaterRun {
  id: string;
  tabId: string;
  createdAt: number;
  status: RepeaterRunStatus;
  method: string;
  url: string;
  requestRaw: string;
  lintIssues: LintIssue[];
  blockReason?: string;
  reportedRequestHeaders?: Header[];
  response?: {
    status: number;
    statusText: string;
    headers: Header[];
    headersSource: 'webRequest' | 'fetch';
    redirectLocation?: string;
    setCookie?: string[];
    fetchType?: string;
    body?: Uint8Array;
    bodyState: BodyState;
    truncated?: boolean;
  };
  startedAt?: number;
  endedAt?: number;
  error?: string;
}
