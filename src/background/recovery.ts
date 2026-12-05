/**
 * Service worker restart recovery. planRecovery is PURE (no chrome); the wiring in capture-manager.ts
 * feeds it chrome.storage.session state and chrome.debugger.getTargets() and executes the actions.
 */
import type { TabCaptureState } from '../shared/messages';
import { gapExchangeId, type CaptureSource } from '../shared/model';
import type { WebSocketMode } from '../shared/websocket';
import type { CapturedExchange } from './capture/types';

export const CAPTURE_STATE_KEY = 'captureState';
/** chrome.storage.session key of the gaps that are still open (debugger detached, not re-attached yet). */
export const CAPTURE_GAPS_KEY = 'captureOpenGaps';
export const GAP_RESTART_REASON = 'service worker restarted';

/** TabCaptureState as persisted in chrome.storage.session. */
export interface SavedCaptureTab extends TabCaptureState {
  lastEventAt?: number;
  popup?: boolean;
}
export interface DebuggerTargetLike { tabId?: number; attached: boolean; extensionId?: string }

export interface GapParams {
  recordingId: string;
  tabId: number;
  source: CaptureSource;
  from: number;
  to?: number;
  reason: string;
}

export type RecoveryAction =
  /** Always emitted for every tab that was recording: the span from lastEventAt to now is unobserved. */
  | { type: 'write-gap'; gap: GapParams }
  | { type: 'end-recording'; recordingId: string; tabId: number; source: CaptureSource; startedAt: number; endedAt: number; reason: string }
  | { type: 'reattach'; tabId: number; alreadyAttached: boolean; popup: boolean; webSocketMode?: WebSocketMode }
  | { type: 'restart-webrequest'; tabId: number }
  /** Tab stays visible as off (e.g. the user canceled the debugger); it is NOT re-attached. */
  | { type: 'keep-off'; tab: TabCaptureState }
  | { type: 'drop'; tabId: number; reason: string };

export function buildGapRow(g: GapParams, now: number): CapturedExchange {
  return {
    id: gapExchangeId(g.recordingId, g.from), kind: 'capture-gap', recordingId: g.recordingId, source: g.source,
    tabId: g.tabId, requestId: 'gap', redirectHop: 0, startedAt: g.from, ...(g.to !== undefined ? { endedAt: g.to } : {}),
    method: '', url: '', host: '', requestHeaders: [], requestHeadersSource: 'none',
    requestBody: { state: 'none' }, responseBody: { state: 'none' }, flags: [], inScope: true,
    gap: { reason: g.reason, from: g.from, ...(g.to !== undefined ? { to: g.to } : {}) }, lastAccessedAt: now,
  };
}

export function planRecovery(
  saved: SavedCaptureTab[],
  debuggerTargets: DebuggerTargetLike[],
  now: number,
): RecoveryAction[] {
  const actions: RecoveryAction[] = [];
  const open = new Map<number, DebuggerTargetLike>();
  for (const target of debuggerTargets) if (target.tabId !== undefined) open.set(target.tabId, target);

  for (const tab of saved) {
    const exists = open.has(tab.tabId);
    if (tab.mode === 'off') {
      if (!exists) actions.push({ type: 'drop', tabId: tab.tabId, reason: 'tab closed' });
      else if (tab.canceledByUser) actions.push({ type: 'keep-off', tab: pickState(tab) });
      continue;
    }
    if (tab.recordingId) {
      const from = tab.lastEventAt ?? tab.since ?? now;
      actions.push({
        type: 'write-gap',
        gap: { recordingId: tab.recordingId, tabId: tab.tabId, source: tab.mode, from: Math.min(from, now), to: now,
          reason: exists ? GAP_RESTART_REASON : `${GAP_RESTART_REASON}; tab closed` },
      });
      actions.push({
        type: 'end-recording', recordingId: tab.recordingId, tabId: tab.tabId, source: tab.mode,
        startedAt: tab.since ?? from, endedAt: now, reason: exists ? GAP_RESTART_REASON : 'tab closed',
      });
    }
    if (!exists) {
      actions.push({ type: 'drop', tabId: tab.tabId, reason: 'tab closed' });
      continue;
    }
    if (tab.canceledByUser) {
      actions.push({ type: 'keep-off', tab: { tabId: tab.tabId, mode: 'off', canceledByUser: true,
        ...(tab.lastError ? { lastError: tab.lastError } : {}) } });
      continue;
    }
    if (tab.mode === 'cdp') {
      actions.push({ type: 'reattach', tabId: tab.tabId, alreadyAttached: open.get(tab.tabId)!.attached, popup: !!tab.popup,
        ...(tab.webSocketMode ? { webSocketMode: tab.webSocketMode } : {}) });
    } else {
      actions.push({ type: 'restart-webrequest', tabId: tab.tabId });
    }
  }
  return actions;
}

function pickState(tab: SavedCaptureTab): TabCaptureState {
  return { tabId: tab.tabId, mode: tab.mode, ...(tab.recordingId ? { recordingId: tab.recordingId } : {}),
    ...(tab.since !== undefined ? { since: tab.since } : {}), ...(tab.lastError ? { lastError: tab.lastError } : {}),
    ...(tab.canceledByUser ? { canceledByUser: true } : {}) };
}

/** Defensive parse of the persisted open gaps. */
export function parseSavedGaps(value: unknown): GapParams[] {
  if (!Array.isArray(value)) return [];
  const out: GapParams[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const g = item as Record<string, unknown>;
    if (typeof g.recordingId !== 'string' || typeof g.tabId !== 'number' || !Number.isSafeInteger(g.tabId) || g.tabId < 0) continue;
    if (g.source !== 'cdp' && g.source !== 'webRequest') continue;
    if (typeof g.from !== 'number' || !Number.isFinite(g.from) || typeof g.reason !== 'string') continue;
    out.push({ recordingId: g.recordingId, tabId: g.tabId, source: g.source, from: g.from, reason: g.reason });
  }
  return out;
}

/** Defensive parse of whatever chrome.storage.session returned. */
export function parseSavedState(value: unknown): SavedCaptureTab[] {
  if (!Array.isArray(value)) return [];
  const out: SavedCaptureTab[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const t = item as Record<string, unknown>;
    if (typeof t.tabId !== 'number' || !Number.isSafeInteger(t.tabId) || t.tabId < 0) continue;
    if (t.mode !== 'cdp' && t.mode !== 'webRequest' && t.mode !== 'off') continue;
    out.push({
      tabId: t.tabId, mode: t.mode,
      ...(typeof t.recordingId === 'string' ? { recordingId: t.recordingId } : {}),
      ...(typeof t.since === 'number' ? { since: t.since } : {}),
      ...(typeof t.lastError === 'string' ? { lastError: t.lastError } : {}),
      ...(t.canceledByUser === true ? { canceledByUser: true } : {}),
      ...(typeof t.lastEventAt === 'number' ? { lastEventAt: t.lastEventAt } : {}),
      ...(t.popup === true ? { popup: true } : {}),
      ...(t.mode === 'cdp' && (t.webSocketMode === 'metadata' || t.webSocketMode === 'payload')
        ? { webSocketMode: t.webSocketMode } : {}),
    });
  }
  return out;
}

export interface BootContext { now: number }
export type BootHook = (ctx: BootContext) => void | Promise<void>;

/**
 * Hooks run once per service worker start, after settings are loaded and capture recovery finished.
 * M4 pushes its DNR session-rule sweep and Repeater run recovery here.
 */
export const onBootHooks: BootHook[] = [];

export async function runBootHooks(ctx: BootContext): Promise<void> {
  for (const hook of [...onBootHooks]) {
    try { await hook(ctx); } catch (error) { console.error('boot hook failed', error); }
  }
}
