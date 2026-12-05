import type { CaptureSource, ExchangeSummary, RepeaterRunStatus, RepeaterTarget } from './model';
import type { WebSocketMode } from './websocket';

export const HISTORY_PORT = 'history';
export interface TabCaptureState {
  tabId: number;
  mode: CaptureSource | 'off';
  recordingId?: string;
  since?: number;
  lastError?: string;
  canceledByUser?: boolean;
  webSocketMode?: WebSocketMode;
}
export type PortMessage =
  | { type: 'exchange'; id: string; summary: ExchangeSummary }
  | { type: 'exchanges-removed'; ids: string[] }
  | { type: 'cleared' }
  | { type: 'websocket-changed' }
  | { type: 'capture-state'; tabs: TabCaptureState[] }
  | { type: 'repeater-run'; runId: string; tabId: string; status: RepeaterRunStatus };

type Failure = { ok: false; error: string };
type Route<Request, Result = object> = { request: Request; response: ({ ok: true } & Result) | Failure };
type Empty = Record<never, never>;
export interface RequestMap {
  'capture/start': Route<{ tabId: number; mode?: CaptureSource; webSocketMode?: WebSocketMode }>;
  'capture/stop': Route<{ tabId: number }>;
  'capture/state': Route<Empty, { tabs: TabCaptureState[] }>;
  'history/clear': Route<Empty>;
  'repeater/send': Route<{ tabId: string; raw: string; target: RepeaterTarget }, { runId: string }>;
  'settings/changed': Route<Empty>;
}
export type RuntimeRequest = {
  [K in keyof RequestMap]: { type: K } & RequestMap[K]['request']
}[keyof RequestMap];
function record(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function validTab(id: unknown): boolean {
  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 0;
}
/**
 * A repeater target host must be a bare hostname or a bracketed IPv6 literal: no userinfo, port, path, query,
 * fragment, backslash, percent-escape, whitespace or control character. Hostnames must survive a URL parse
 * round trip unchanged (so "1.2.3" or "0x7f.1", which URL rewrites into other addresses, are refused).
 */
export function isValidTargetHost(host: unknown): host is string {
  if (typeof host !== 'string' || !host || host.length > 255) return false;
  if (/[\s\x00-\x1f\x7f/@?#\\%]/.test(host)) return false;
  const bracketed = host.startsWith('[');
  if (bracketed ? !/^\[[0-9a-fA-F:.]+\]$/.test(host) : /[:[\]]/.test(host)) return false;
  let url: URL;
  try { url = new URL('https://' + host); } catch { return false; }
  if (url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/') return false;
  if (bracketed) return /^\[[0-9a-f:.]+\]$/.test(url.hostname);
  // ASCII names must round-trip exactly; internationalized names are accepted by their punycode form.
  const ascii = !/[^\x00-\x7f]/.test(host);
  return /^(?:[a-z0-9_-]+\.)*[a-z0-9_-]+\.?$/.test(url.hostname) && (!ascii || url.hostname === host.toLowerCase());
}
function validPort(port: unknown): boolean {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}
export function isRuntimeRequest(x: unknown): x is RuntimeRequest {
  if (!record(x)) return false;
  switch (x.type) {
    case 'capture/start':
      return validTab(x.tabId) && (x.mode === undefined || x.mode === 'cdp' || x.mode === 'webRequest')
        && (x.webSocketMode === undefined || (x.mode !== 'webRequest'
          && (x.webSocketMode === 'metadata' || x.webSocketMode === 'payload')));
    case 'capture/stop': return validTab(x.tabId);
    case 'capture/state':
    case 'history/clear':
    case 'settings/changed': return true;
    case 'repeater/send': {
      const t = x.target;
      return typeof x.tabId === 'string' && !!x.tabId && typeof x.raw === 'string' && record(t)
        && (t.scheme === 'http' || t.scheme === 'https') && isValidTargetHost(t.host)
        && (t.port === undefined || validPort(t.port));
    }
    default: return false;
  }
}
