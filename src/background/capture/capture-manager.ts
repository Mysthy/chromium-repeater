/**
 * Owns per-tab capture state (cdp / webRequest / off), wires the sources to the storage writer and
 * persists state to chrome.storage.session for recovery after a service worker restart.
 */
import type { PortMessage, TabCaptureState } from '../../shared/messages';
import type { CaptureSource, Recording } from '../../shared/model';
import type { Settings } from '../../shared/settings';
import type { WebSocketMode } from '../../shared/websocket';
import { buildGapRow, CAPTURE_GAPS_KEY, CAPTURE_STATE_KEY, parseSavedGaps, parseSavedState, planRecovery,
  GAP_RESTART_REASON, type GapParams, type SavedCaptureTab } from '../recovery';
import type { StorageWriter } from '../storage/writer';
import { BodyBudget, sharedBodyBudget } from './body-budget';
import { CdpSource } from './cdp-source';
import { CollectorRegistry } from './collector-registry';
import type { CaptureSink } from './types';
import { WebRequestCorrelator } from './webrequest-correlator';
import { WebRequestSource } from './webrequest-source';

export type StartResult = { ok: true } | { ok: false; error: string };

interface TabEntry {
  state: TabCaptureState;
  recording?: Recording;
  lastEventAt: number;
  popup: boolean;
}
type OpenGap = Omit<GapParams, 'to'>;
interface CaptureOptions { popup?: boolean; webSocketMode?: WebSocketMode }

export interface CaptureManagerDeps {
  writer: StorageWriter;
  getSettings: () => Settings;
  broadcast: (message: PortMessage) => void;
  now?: () => number;
  /** Awaited by webRequest listeners before they act (boot: settings + recovery). */
  ready?: () => Promise<unknown>;
  newId?: () => string;
  /** Forwards CDP Fetch-domain events to the intercept service (set once it exists). */
  onFetchEvent?: (tabId: number, sessionId: string | undefined, method: string, params: unknown) => void;
}

const PERSIST_EVERY_MS = 5000;

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class CaptureManager {
  readonly registry = new CollectorRegistry();
  readonly cdp: CdpSource;
  readonly webRequest: WebRequestSource;
  private readonly webRequestCorrelator: WebRequestCorrelator;
  private readonly tabs = new Map<number, TabEntry>();
  private readonly openGaps = new Map<number, OpenGap>();
  /** Tail of the start/stop/removal operations of each tab: they never overlap. */
  private readonly tabOps = new Map<number, Promise<unknown>>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private lastPersistAt = 0;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: CaptureManagerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    const sink: CaptureSink = {
      upsert: exchange => deps.writer.putExchange(exchange),
      storeBody: body => deps.writer.putBody(body),
    };
    this.cdp = new CdpSource({
      registry: this.registry, sink, now: this.now, getSettings: deps.getSettings,
      budget: () => this.budget(),
      writeSocket: (connection, frame) => deps.writer.putWebSocket(connection, frame),
      onDetached: (tabId, reason) => { void this.handleDetached(tabId, reason); },
      onActivity: tabId => this.touch(tabId),
      ...(deps.onFetchEvent ? { onFetchEvent: deps.onFetchEvent } : {}),
    });
    this.webRequestCorrelator = new WebRequestCorrelator({
      settings: deps.getSettings(), now: this.now,
      getRecordingId: tabId => {
        const entry = this.tabs.get(tabId);
        return entry?.state.mode === 'webRequest' ? entry.state.recordingId : undefined;
      },
    });
    this.webRequest = new WebRequestSource({
      registry: this.registry, correlator: this.webRequestCorrelator, sink,
      ...(deps.ready ? { ready: deps.ready } : {}), onActivity: tabId => this.touch(tabId),
    });
  }

  /** The one extension-wide body budget; limits follow the settings. */
  budget(): BodyBudget {
    const s = this.deps.getSettings();
    return sharedBodyBudget({ maxBytes: s.bodyBudgetBytes, maxConcurrent: s.maxConcurrentBodyReads });
  }

  settingsChanged(settings: Settings): void {
    this.cdp.updateSettings(settings);
    this.webRequestCorrelator.updateSettings(settings);
    this.budget();
  }

  states(): TabCaptureState[] {
    return [...this.tabs.values()].map(t => ({ ...t.state }));
  }

  modeOf(tabId: number): TabCaptureState['mode'] {
    return this.tabs.get(tabId)?.state.mode ?? 'off';
  }

  // ---- commands ---------------------------------------------------------

  /** Per-tab mutex: start, stop and tab removal of one tab run strictly one after the other. */
  private serialize<T>(tabId: number, job: () => Promise<T>): Promise<T> {
    const previous = this.tabOps.get(tabId) ?? Promise.resolve();
    const run = previous.then(job, job);
    const tail = run.then(() => undefined, () => undefined);
    this.tabOps.set(tabId, tail);
    void tail.then(() => { if (this.tabOps.get(tabId) === tail) this.tabOps.delete(tabId); });
    return run;
  }

  start(tabId: number, mode: CaptureSource = 'cdp', opts: CaptureOptions = {}): Promise<StartResult> {
    return this.serialize(tabId, () => this.startNow(tabId, mode, opts));
  }

  /** Waits for a start that is still attaching, then stops. */
  stop(tabId: number, reason = 'stopped by user'): Promise<void> {
    return this.serialize(tabId, () => this.stopNow(tabId, reason));
  }

  private async startNow(tabId: number, mode: CaptureSource, opts: CaptureOptions): Promise<StartResult> {
    const existing = this.tabs.get(tabId);
    if (existing && existing.state.mode === mode) return { ok: true };
    if (mode === 'webRequest') {
      let granted = false;
      try { granted = await chrome.permissions.contains({ origins: ['<all_urls>'] }); } catch { /* treat as denied */ }
      if (!granted) return { ok: false, error: 'webRequest capture needs the <all_urls> host permission' };
    }
    if (existing && existing.state.mode !== 'off') await this.stopNow(tabId, 'mode switch');

    const recordingId = this.newId();
    const at = this.now();
    const recording: Recording = { id: recordingId, tabId, source: mode, startedAt: at };
    // The mode must be switched BEFORE attaching: a request belongs to the collector active at its start.
    const priorMode = this.registry.currentMode(tabId);
    this.registry.setMode(tabId, mode, at);
    // Only undo what this call did: never reset a mode that somebody else set.
    const undoMode = () => {
      if (priorMode !== mode && this.registry.currentMode(tabId) === mode) this.registry.setMode(tabId, priorMode, this.now());
    };
    if (mode === 'cdp') {
      try {
        await this.cdp.start(tabId, { recordingId, webSocketMode: opts.webSocketMode,
          ...(opts.popup ? { flags: ['popup' as const] } : {}) });
      } catch (error) {
        undoMode();
        return { ok: false, error: errorMessage(error) };
      }
      if (!this.cdp.has(tabId)) {
        // The debugger detached while the attach was still in flight.
        undoMode();
        return { ok: false, error: 'Debugger detached while attaching' };
      }
    }
    this.deps.writer.putRecording(recording);
    this.tabs.set(tabId, {
      state: { tabId, mode, recordingId, since: at,
        ...(mode === 'cdp' && opts.webSocketMode ? { webSocketMode: opts.webSocketMode } : {}) },
      recording, lastEventAt: at, popup: !!opts.popup,
    });
    this.closeOpenGap(tabId, at);
    this.stateChanged();
    return { ok: true };
  }

  private async stopNow(tabId: number, reason: string): Promise<void> {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    if (entry.state.mode === 'cdp') await this.cdp.stop(tabId, reason === 'tab closed' ? 'tab-closed' : 'stopped');
    // webRequest: requests already owned keep completing; new ones are no longer admitted.
    this.registry.setMode(tabId, 'off', this.now());
    this.endRecording(entry, reason);
    this.tabs.delete(tabId);
    this.stateChanged();
  }

  async clearHistory(): Promise<void> {
    this.cdp.clearWebSockets();
    await this.deps.writer.clearAll();
    // Active recordings must stay known to the store.
    for (const entry of this.tabs.values()) if (entry.recording) this.deps.writer.putRecording(entry.recording);
  }

  /**
   * chrome.webNavigation.onCreatedNavigationTarget: a tab opened from a recorded tab (window.open,
   * target=_blank, middle-click) is recorded too, in the same mode its opener uses. This keeps recording
   * scoped to the tab the user started on and the tabs that branch off it — and nothing else. It chains:
   * the child is itself a recorded tab, so tabs it opens are recorded in turn.
   */
  async onPopup(sourceTabId: number, tabId: number): Promise<void> {
    const parentMode = this.modeOf(sourceTabId);
    if (parentMode === 'off' || this.tabs.has(tabId)) return;
    await this.start(tabId, parentMode, { popup: true });
  }

  /**
   * A cdp tab also gets debugger.onDetach(target_closed); whichever arrives first wins. The stop is awaited
   * BEFORE the tab is forgotten, otherwise its late registry write would bring the timeline back.
   */
  onTabRemoved(tabId: number): Promise<void> {
    return this.serialize(tabId, async () => {
      const had = this.tabs.has(tabId) || this.openGaps.has(tabId);
      if (this.tabs.has(tabId)) await this.stopNow(tabId, 'tab closed');
      this.openGaps.delete(tabId);
      this.registry.forgetTab(tabId);
      this.webRequest.closeTab(tabId);
      if (had) this.stateChanged();
    });
  }

  /**
   * chrome.permissions.onRemoved: webRequest capture cannot keep working without the host permission.
   * Tabs recorded that way go to 'off' with a visible reason.
   */
  async onPermissionsRemoved(removed: { origins?: string[] } | undefined): Promise<void> {
    if (!removed?.origins?.length) return;
    let granted = false;
    try { granted = await chrome.permissions.contains({ origins: ['<all_urls>'] }); } catch { /* treat as revoked */ }
    if (granted) return;
    const affected = [...this.tabs].filter(([, e]) => e.state.mode === 'webRequest').map(([tabId]) => tabId);
    await Promise.all(affected.map(tabId => this.serialize(tabId, async () => {
      const entry = this.tabs.get(tabId);
      if (!entry || entry.state.mode !== 'webRequest') return;
      const at = this.now();
      this.registry.setMode(tabId, 'off', at);
      this.endRecording(entry, 'host permission revoked', at);
      this.webRequest.closeTab(tabId); // unfinished rows become incomplete
      this.tabs.set(tabId, { state: { tabId, mode: 'off',
        lastError: 'The <all_urls> host permission was revoked; webRequest capture stopped' }, lastEventAt: at, popup: false });
      this.stateChanged();
    })));
  }

  /** Debugger detached on its own. canceled_by_user is NEVER re-attached automatically. */
  async handleDetached(tabId: number, reason: string): Promise<void> {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    const at = this.now();
    this.registry.setMode(tabId, 'off', at);
    this.endRecording(entry, reason, at);
    if (reason === 'target_closed') {
      this.tabs.delete(tabId);
    } else {
      const canceled = reason === 'canceled_by_user';
      if (entry.state.recordingId) {
        const gap = { recordingId: entry.state.recordingId, tabId, source: entry.state.mode as CaptureSource,
          from: at, reason: `debugger detached: ${reason}` };
        this.openGaps.set(tabId, gap);
        this.deps.writer.putExchange(buildGapRow(gap, at));
      }
      this.tabs.set(tabId, { state: { tabId, mode: 'off', lastError: `Debugger detached: ${reason}`,
        ...(canceled ? { canceledByUser: true } : {}) }, lastEventAt: at, popup: false });
    }
    this.stateChanged();
  }

  // ---- recovery ---------------------------------------------------------

  /** Called once from the boot sequence. Reconciles saved state with the browser's real state. */
  async recover(): Promise<void> {
    let saved: SavedCaptureTab[] = [];
    let gaps: GapParams[] = [];
    try {
      const stored = await chrome.storage.session.get([CAPTURE_STATE_KEY, CAPTURE_GAPS_KEY]);
      saved = parseSavedState(stored[CAPTURE_STATE_KEY]);
      gaps = parseSavedGaps(stored[CAPTURE_GAPS_KEY]);
    } catch (error) {
      console.error('capture state read failed', error);
    }
    if (!saved.length && !gaps.length) return;
    let targets: chrome.debugger.TargetInfo[] = [];
    try { targets = await chrome.debugger.getTargets(); } catch (error) { console.error('getTargets failed', error); }
    // getTargets only lists tabs with a page target; confirm remaining ones directly.
    const known = new Set(targets.map(t => t.tabId));
    for (const tab of saved) {
      if (known.has(tab.tabId)) continue;
      try {
        await chrome.tabs.get(tab.tabId);
        targets.push({ type: 'page', id: `tab-${tab.tabId}`, tabId: tab.tabId, attached: false, title: '', url: '' });
      } catch { /* tab is gone */ }
    }
    const now = this.now();
    // Gaps still open when the worker died stay open until the tab is recorded again; a closed tab ends them now.
    for (const gap of gaps) {
      if (targets.some(t => t.tabId === gap.tabId)) this.openGaps.set(gap.tabId, gap);
      else this.deps.writer.putExchange(buildGapRow({ ...gap, to: now }, now));
    }
    for (const action of planRecovery(saved, targets, now)) {
      switch (action.type) {
        case 'write-gap':
          this.deps.writer.putExchange(buildGapRow(action.gap, now));
          break;
        case 'end-recording':
          this.deps.writer.putRecording({ id: action.recordingId, tabId: action.tabId, source: action.source,
            startedAt: action.startedAt, endedAt: action.endedAt, endReason: action.reason });
          await this.deps.writer.finalizeRecording(action.recordingId, GAP_RESTART_REASON);
          break;
        case 'keep-off':
          this.tabs.set(action.tab.tabId, { state: action.tab, lastEventAt: now, popup: false });
          break;
        case 'drop':
          this.registry.forgetTab(action.tabId);
          break;
        case 'reattach': {
          const result = await this.start(action.tabId, 'cdp', { popup: action.popup, webSocketMode: action.webSocketMode });
          if (!result.ok) this.markFailed(action.tabId, `Could not re-attach after restart: ${result.error}`);
          break;
        }
        case 'restart-webrequest': {
          const result = await this.start(action.tabId, 'webRequest');
          if (!result.ok) this.markFailed(action.tabId, `Could not resume after restart: ${result.error}`);
          break;
        }
      }
    }
    this.stateChanged();
  }

  // ---- internals --------------------------------------------------------

  private markFailed(tabId: number, message: string): void {
    this.tabs.set(tabId, { state: { tabId, mode: 'off', lastError: message }, lastEventAt: this.now(), popup: false });
  }

  private endRecording(entry: TabEntry, reason: string, at = this.now()): void {
    if (entry.recording) this.deps.writer.putRecording({ ...entry.recording, endedAt: at, endReason: reason });
  }

  private closeOpenGap(tabId: number, at: number): void {
    const gap = this.openGaps.get(tabId);
    if (!gap) return;
    this.openGaps.delete(tabId);
    this.deps.writer.putExchange(buildGapRow({ ...gap, to: at }, at));
  }

  private touch(tabId: number): void {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    const at = this.now();
    entry.lastEventAt = at;
    if (at - this.lastPersistAt > PERSIST_EVERY_MS) this.persist();
  }

  private stateChanged(): void {
    this.persist();
    this.deps.broadcast({ type: 'capture-state', tabs: this.states() });
  }

  private persist(): void {
    this.lastPersistAt = this.now();
    const saved: SavedCaptureTab[] = [...this.tabs.values()].map(t => ({
      ...t.state, lastEventAt: t.lastEventAt, ...(t.popup ? { popup: true } : {}),
    }));
    const gaps: OpenGap[] = [...this.openGaps.values()];
    this.persistChain = this.persistChain
      .then(() => chrome.storage.session.set({ [CAPTURE_STATE_KEY]: saved, [CAPTURE_GAPS_KEY]: gaps }))
      .catch(error => { console.error('capture state persist failed', error); });
  }

  /** Test helper: wait for queued persistence. */
  async idle(): Promise<void> {
    await this.persistChain;
  }
}
