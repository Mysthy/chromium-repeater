import type { CaptureSource, ExchangeSummary, RepeaterRunStatus, RepeaterTarget } from './model';

export const HISTORY_PORT = 'history';
export interface TabCaptureState {
  tabId: number;
  mode: CaptureSource | 'off';
  recordingId?: string;
  since?: number;
  lastError?: string;
  canceledByUser?: boolean;
}
export type PortMessage =
  | { type: 'exchange'; id: string; summary: ExchangeSummary }
  | { type: 'exchanges-removed'; ids: string[] }
  | { type: 'cleared' }
  | { type: 'capture-state'; tabs: TabCaptureState[] }
  | { type: 'repeater-run'; runId: string; tabId: string; status: RepeaterRunStatus };

type Failure = { ok: false; error: string };
type Route<Request, Result = object> = { request: Request; response: ({ ok: true } & Result) | Failure };
type Empty = Record<never, never>;
export interface RequestMap {
  'capture/start': Route<{ tabId: number; mode?: CaptureSource }>;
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
export function isRuntimeRequest(x: unknown): x is RuntimeRequest {
  if (!record(x)) return false;
  switch (x.type) {
    case 'capture/start':
      return validTab(x.tabId) && (x.mode === undefined || x.mode === 'cdp' || x.mode === 'webRequest');
    case 'capture/stop': return validTab(x.tabId);
    case 'capture/state':
    case 'history/clear':
    case 'settings/changed': return true;
    case 'repeater/send': {
      const t = x.target;
      return typeof x.tabId === 'string' && !!x.tabId && typeof x.raw === 'string' && record(t)
        && (t.scheme === 'http' || t.scheme === 'https') && typeof t.host === 'string' && !!t.host.trim()
        && (t.port === undefined || (typeof t.port === 'number' && Number.isInteger(t.port) && t.port >= 1 && t.port <= 65535));
    }
    default: return false;
  }
}
