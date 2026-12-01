import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { deleteRepeaterTab, listRepeaterTabs, putRepeaterTab } from '../../shared/db';
import type { RepeaterRun, RepeaterTab, RepeaterTarget } from '../../shared/model';
import { sendMessage } from '../lib/runtime';
import '../styles/repeater.css';
import { LintPanel } from './LintPanel';
import { PasteDialog, type CreateResult } from './PasteDialog';
import { RequestEditor } from './RequestEditor';
import { ResponseView, SentHeaders } from './ResponseView';
import { RunComparisonView } from './RunComparison';
import { RunsList } from './RunsList';
import { TabsBar } from './TabsBar';
import {
  analyzeRequest,
  createBlankTab,
  describeLineEndings,
  formatHostPort,
  inferTarget,
  mergeLoadedTabs,
  originPattern,
  reorderTabs,
  targetOrigin,
  type Scheme,
} from './model';
import { createSendGuard, startSend, type SendOutcome, type SendPhase } from './sendFlow';
import { onTablistKeyDown } from './tablist';
import { TabSaver, type SaveStatus } from './tabSaver';
import { useRuns } from './useRuns';

type Detail = 'response' | 'sent' | 'compare';

const message = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

function TargetFields({ target, onChange }: { target: RepeaterTarget; onChange: (target: RepeaterTarget) => void }) {
  const origin = targetOrigin(target);
  return (
    <div className="repeater-target" role="group" aria-label="Destination">
      <label className="repeater-field">
        <span>Scheme</span>
        <select
          className="input"
          value={target.scheme}
          onChange={e => onChange({ ...target, scheme: e.target.value as Scheme })}
        >
          <option value="https">https</option>
          <option value="http">http</option>
        </select>
      </label>
      <label className="repeater-field repeater-field-grow">
        <span>Host</span>
        <input
          className="input mono"
          value={target.host}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={origin === null}
          onChange={e => {
            const value = e.target.value.trim();
            // Pasting a whole URL fills scheme, host and port.
            const fromUrl = /^https?:\/\//i.test(value) ? inferTarget({ target: value, headers: [] }, target.scheme) : null;
            onChange(fromUrl?.ok ? fromUrl.target : { ...target, host: value });
          }}
        />
      </label>
      <label className="repeater-field repeater-field-port">
        <span>Port</span>
        <input
          className="input mono"
          inputMode="numeric"
          placeholder="default"
          value={target.port === undefined ? '' : String(target.port)}
          aria-invalid={target.port !== undefined && origin === null}
          onChange={e => {
            const digits = e.target.value.replace(/\D/g, '').slice(0, 5);
            const next: RepeaterTarget = { scheme: target.scheme, host: target.host };
            if (digits) next.port = Number(digits);
            onChange(next);
          }}
        />
      </label>
    </div>
  );
}

export function RepeaterPanel({ focusTabId }: { focusTabId?: string }) {
  const [tabs, setTabs] = useState<RepeaterTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ state: 'saved' });
  const [actionError, setActionError] = useState<string | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [phase, setPhase] = useState<SendPhase | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [denied, setDenied] = useState<string | null>(null);
  const [granted, setGranted] = useState<Record<string, boolean>>({});
  const [viewRunId, setViewRunId] = useState<string | null>(null);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [detail, setDetail] = useState<Detail>('response');

  const tabsRef = useRef<RepeaterTab[]>([]);
  const activeIdRef = useRef<string | null>(null);
  const mounted = useRef(true);
  const guard = useRef(createSendGuard()).current;
  const saverRef = useRef<TabSaver | null>(null);
  if (saverRef.current === null) {
    saverRef.current = new TabSaver({
      write: putRepeaterTab,
      read: id => tabsRef.current.find(t => t.id === id),
      onStatus: status => {
        if (mounted.current) setSaveStatus(status);
      },
    });
  }
  const saver = saverRef.current;

  const commit = useCallback((next: RepeaterTab[]) => {
    tabsRef.current = next;
    setTabs(next);
  }, []);

  const select = useCallback((id: string | null) => {
    activeIdRef.current = id;
    setActiveId(id);
  }, []);

  /* ------------------------------------------------------------ persistence */

  const updateTab = useCallback((id: string, patch: Partial<Pick<RepeaterTab, 'raw' | 'target' | 'title'>>) => {
    if (saver.isClosing(id)) return; // a late edit of a tab that is being closed must not bring it back
    commit(tabsRef.current.map(t => (t.id === id ? { ...t, ...patch, updatedAt: Date.now() } : t)));
    saver.schedule(id);
  }, [commit, saver]);

  useEffect(() => {
    mounted.current = true;
    // Edits still waiting for the debounce are written when the panel is hidden, closed or left.
    const flush = () => void saver.flush();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [saver]);

  /* ---------------------------------------------------------------- loading */

  const load = useCallback(async (selectId?: string) => {
    setLoadError(null);
    try {
      await saver.flush();
      const list = await listRepeaterTabs();
      if (!mounted.current) return;
      // Edits made while the read was running win over what was read.
      const merged = mergeLoadedTabs(list, tabsRef.current, saver.dirtyIds(), saver.closingIds());
      commit(merged);
      const prev = activeIdRef.current;
      if (selectId && merged.some(t => t.id === selectId)) select(selectId);
      else if (!(prev && merged.some(t => t.id === prev))) select(merged[0]?.id ?? null);
    } catch (err) {
      if (mounted.current) setLoadError(message(err, 'Could not read the saved tabs.'));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [commit, saver, select]);

  useEffect(() => {
    void load(focusTabId);
  }, [load, focusTabId]);

  /* ------------------------------------------------------------- tab actions */

  /** Adds the tab and resolves once it is stored; on failure the tab is rolled back and the error returned. */
  const addTab = useCallback(async (tab: RepeaterTab): Promise<CreateResult> => {
    const previous = activeIdRef.current;
    commit([...tabsRef.current, tab]);
    select(tab.id);
    saver.schedule(tab.id);
    if (await saver.flush([tab.id])) return { ok: true };
    const error = saver.errorFor(tab.id) ?? 'Could not save the tab.';
    saver.discard(tab.id);
    if (mounted.current) {
      commit(tabsRef.current.filter(t => t.id !== tab.id));
      if (activeIdRef.current === tab.id) select(previous && tabsRef.current.some(t => t.id === previous) ? previous : tabsRef.current[0]?.id ?? null);
    }
    return { ok: false, error };
  }, [commit, saver, select]);

  const newTab = async () => {
    setActionError(null);
    const result = await addTab(createBlankTab(tabsRef.current, Date.now(), crypto.randomUUID()));
    if (!result.ok && mounted.current) setActionError(`The new tab was not created: ${result.error}`);
  };

  const renameTab = (id: string, title: string) => {
    updateTab(id, { title });
    void saver.flush([id]);
  };

  const closeTab = async (id: string) => {
    setActionError(null);
    const sorted = [...tabsRef.current].sort((a, b) => a.order - b.order);
    const index = sorted.findIndex(t => t.id === id);
    const remaining = sorted.filter(t => t.id !== id);
    // Mark it closing first: from here on no edit or retry can write the tab again.
    const settled = saver.markClosing(id);
    commit(remaining);
    if (activeIdRef.current === id) select(remaining[Math.min(index, remaining.length - 1)]?.id ?? null);
    await settled;
    try {
      await deleteRepeaterTab(id);
    } catch (err) {
      saver.reopen(id);
      if (mounted.current) {
        setActionError(`The tab was not deleted: ${message(err, 'Could not delete the tab.')}`);
        void load();
      }
    }
  };

  const moveTab = async (id: string, toIndex: number) => {
    const reordered = reorderTabs(tabsRef.current, id, toIndex);
    const changed = reordered.filter(t => tabsRef.current.find(old => old.id === t.id)?.order !== t.order);
    if (changed.length === 0) return;
    commit(reordered);
    for (const t of changed) saver.schedule(t.id);
    await saver.flush(changed.map(t => t.id));
  };

  /* ------------------------------------------------------------------- runs */

  const activeTab = tabs.find(t => t.id === activeId) ?? null;
  const { runs, loading: runsLoading, error: runsError, refresh: refreshRun } = useRuns(activeId);

  useEffect(() => {
    setViewRunId(null);
    setCompareIds([]);
    setDetail('response');
    setSendError(null);
    setDenied(null);
  }, [activeId]);

  // The run on show is the user's choice. Until they pick one it is the newest run of the tab when it was
  // entered; runs that arrive later (from a background update) do not take the view away.
  useEffect(() => {
    if (viewRunId === null && runs.length > 0) setViewRunId(runs[0].id);
  }, [runs, viewRunId]);

  const viewRun: RepeaterRun | null = runs.find(r => r.id === viewRunId) ?? runs[0] ?? null;
  const compareRuns = compareIds.map(id => runs.find(r => r.id === id)).filter((r): r is RepeaterRun => r !== undefined);
  const [older, newer] = compareRuns.length === 2
    ? (compareRuns[0].createdAt <= compareRuns[1].createdAt ? compareRuns : [compareRuns[1], compareRuns[0]])
    : [null, null];

  const toggleCompare = (id: string) => {
    setCompareIds(prev => {
      const next = prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id].slice(-2);
      if (next.length === 2 && !prev.includes(id)) setDetail('compare');
      return next;
    });
  };

  /* ------------------------------------------------------------------- send */

  const activeTabId = activeTab?.id ?? null;
  const activeTarget = activeTab?.target ?? null;
  const deferredRaw = useDeferredValue(activeTab?.raw ?? '');
  const analysis = useMemo(
    () => (activeTabId !== null && activeTarget ? analyzeRequest(deferredRaw, activeTarget) : null),
    [activeTabId, activeTarget, deferredRaw],
  );
  const endings = useMemo(() => describeLineEndings(deferredRaw), [deferredRaw]);

  const pattern = activeTarget ? originPattern(activeTarget) : null;
  useEffect(() => {
    if (!pattern || typeof chrome === 'undefined' || !chrome.permissions?.contains) return;
    let live = true;
    chrome.permissions.contains({ origins: [pattern] }).then(
      ok => {
        if (live) setGranted(prev => ({ ...prev, [pattern]: ok }));
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [pattern]);

  const handleOutcome = (outcome: SendOutcome, origin: string | null) => {
    if (!mounted.current) return;
    // A late acknowledgment belongs to the tab it was sent from; it never touches what another tab shows.
    const sameTab = activeIdRef.current === outcome.tabId;
    switch (outcome.kind) {
      case 'sent':
        refreshRun(outcome.runId);
        if (sameTab) {
          setViewRunId(outcome.runId);
          setDetail('response');
        }
        break;
      case 'denied':
        if (sameTab) setDenied(origin);
        break;
      case 'rejected':
      case 'failed':
        if (sameTab) setSendError(outcome.error);
        break;
      case 'cancelled':
        break;
    }
  };

  const onSendClick = () => {
    // Read the tab now: this is what was validated, and what is sent.
    const tab = tabsRef.current.find(t => t.id === activeIdRef.current);
    if (!tab || guard.busy) return;
    const needle = originPattern(tab.target);
    if (needle === null || analyzeRequest(tab.raw, tab.target).blocking) return;
    setSendError(null);
    setDenied(null);
    const origin = targetOrigin(tab.target);
    const pending = startSend(
      guard,
      {
        // Always asked in the click itself (user gesture). Chrome answers at once while the access is held and
        // prompts again after it was revoked, so a remembered grant is never trusted here.
        requestAccess: async access => {
          if (typeof chrome === 'undefined' || !chrome.permissions?.request) return true;
          const ok = await chrome.permissions.request({ origins: [access] });
          if (mounted.current) setGranted(prev => ({ ...prev, [access]: ok }));
          return ok;
        },
        isTabOpen: id => tabsRef.current.some(t => t.id === id) && !saver.isClosing(id),
        persist: id => saver.flush([id]),
        send: t => sendMessage('repeater/send', { tabId: t.id, raw: t.raw, target: t.target }),
        onPhase: next => {
          if (mounted.current) setPhase(next);
        },
      },
      tab,
      needle,
    );
    if (pending) void pending.then(outcome => handleOutcome(outcome, origin));
  };
  const sendRef = useRef(onSendClick);
  sendRef.current = onSendClick;
  const submit = useCallback(() => sendRef.current(), []);

  /* ----------------------------------------------------------------- render */

  const sending = phase !== null;
  const sendDisabled = !activeTab || !analysis || analysis.blocking || sending;
  const hostAccess = pattern === null ? null : granted[pattern];

  return (
    <section className="repeater" aria-label="Repeater">
      <TabsBar
        tabs={tabs}
        activeId={activeId}
        onSelect={select}
        onNew={() => void newTab()}
        onPaste={() => setPasteOpen(true)}
        onRename={renameTab}
        onClose={id => void closeTab(id)}
        onMove={(id, to) => void moveTab(id, to)}
      />

      {loadError && (
        <div className="repeater-banner repeater-banner-danger" role="alert">
          {loadError}{' '}
          <button type="button" className="btn btn-sm" onClick={() => void load(focusTabId)}>Try again</button>
        </div>
      )}
      {saveStatus.state === 'error' && (
        <div className="repeater-banner repeater-banner-danger" role="alert">
          Your latest edits are not saved: {saveStatus.error}{' '}
          <button type="button" className="btn btn-sm" onClick={() => void saver.flush()}>Try saving again</button>
        </div>
      )}
      {actionError && (
        <div className="repeater-banner repeater-banner-danger" role="alert">{actionError}</div>
      )}

      {loading && <p className="muted repeater-pad" role="status">Loading saved tabs…</p>}

      {!loading && !loadError && tabs.length === 0 && (
        <div className="repeater-empty">
          <h2>No Repeater tabs yet</h2>
          <p className="muted">
            Open a request from History with “Send to Repeater”, paste a raw request, or start from a blank one.
          </p>
          <div className="repeater-empty-actions">
            <button type="button" className="btn btn-primary" onClick={() => setPasteOpen(true)}>Paste raw request</button>
            <button type="button" className="btn" onClick={() => void newTab()}>New tab</button>
          </div>
        </div>
      )}

      {activeTab && analysis && (
        <div className="repeater-work">
          <div className="repeater-col repeater-col-request">
            <div className="repeater-toolbar">
              <TargetFields target={activeTab.target} onChange={target => updateTab(activeTab.id, { target })} />
              <div className="repeater-send">
                <button
                  type="button"
                  className="btn btn-primary repeater-send-btn"
                  disabled={sendDisabled}
                  aria-describedby={analysis.blocking ? 'repeater-send-why' : undefined}
                  title="Send once (Ctrl+Enter)"
                  onClick={onSendClick}
                >
                  {phase === 'asking' ? 'Waiting for Chrome…' : phase === 'sending' ? 'Sending…' : 'Send'}
                </button>
              </div>
            </div>
            <div className="repeater-hint muted">
              <span>
                Destination{' '}
                <span className="mono">{targetOrigin(activeTab.target) ?? `${activeTab.target.scheme}://${formatHostPort(activeTab.target)}`}</span>
              </span>
              <span>
                {hostAccess === true && 'Host access granted.'}
                {hostAccess === false && 'Chrome will ask for host access when you send.'}
              </span>
              <span
                className={`repeater-eol repeater-eol-${endings.kind}`}
                title="Line endings in the current editor draft (including unsaved edits). Fetch serializes the request line and headers itself; stray CR/LF characters that differ from the draft's separator are marked in the editor."
              >
                Line endings: {endings.label}
                {endings.kind === 'mixed' && endings.detail ? ` (${endings.detail})` : ''}
              </span>
              <span className={`repeater-save repeater-save-${saveStatus.state}`} role="status">
                {saveStatus.state === 'saving' ? 'Saving…' : saveStatus.state === 'error' ? 'Not saved' : 'Saved'}
              </span>
            </div>
            {analysis.blocking && (
              <p id="repeater-send-why" className="repeater-why">{analysis.explanation}</p>
            )}
            {denied && (
              <div className="repeater-banner repeater-banner-warn" role="alert">
                Chrome did not grant access to <span className="mono">{denied}</span>, so nothing was sent. The Repeater
                needs host access to send there; press Send and allow it to continue.
              </div>
            )}
            {sendError && (
              <div className="repeater-banner repeater-banner-danger" role="alert">
                The request was not handed to the service worker: {sendError}
              </div>
            )}
            <RequestEditor
              key={activeTab.id}
              initialRaw={activeTab.raw}
              label={`Raw request for ${activeTab.title}`}
              onChange={raw => updateTab(activeTab.id, { raw })}
              onSubmit={submit}
            />
            <LintPanel analysis={analysis} />
          </div>

          <div className="repeater-col repeater-col-result">
            <section className="repeater-runs-wrap" aria-label="Runs">
              <header className="repeater-section-head">
                <h3>Runs</h3>
                <span className="muted">
                  {compareIds.length === 2 ? 'Two runs selected' : 'Tick two runs to compare them'}
                </span>
              </header>
              {runsError && <div className="repeater-banner repeater-banner-danger" role="alert">{runsError}</div>}
              {runsLoading && runs.length === 0 ? (
                <p className="muted repeater-pad" role="status">Loading runs…</p>
              ) : (
                <RunsList
                  runs={runs}
                  viewId={viewRun?.id ?? null}
                  compareIds={compareIds}
                  onView={id => {
                    setViewRunId(id);
                    if (detail === 'compare') setDetail('response');
                  }}
                  onToggleCompare={toggleCompare}
                />
              )}
            </section>

            <div className="tab-strip repeater-detail-tabs" role="tablist" aria-label="Run details" onKeyDown={onTablistKeyDown}>
              {(['response', 'sent', 'compare'] as const).map(key => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={detail === key}
                  tabIndex={detail === key ? 0 : -1}
                  className={`tab-btn ${detail === key ? 'is-active' : ''}`}
                  onClick={() => setDetail(key)}
                >
                  {key === 'response' ? 'Response' : key === 'sent' ? 'Sent headers' : 'Compare'}
                </button>
              ))}
            </div>

            <div className="repeater-detail">
              {detail === 'compare' ? (
                older && newer ? (
                  <RunComparisonView left={older} right={newer} />
                ) : (
                  <p className="muted repeater-pad">Tick two runs in the list to see how their responses differ.</p>
                )
              ) : viewRun ? (
                detail === 'sent' ? <SentHeaders run={viewRun} /> : <ResponseView run={viewRun} />
              ) : (
                <div className="repeater-empty repeater-empty-inline">
                  <h2>No response yet</h2>
                  <p className="muted">Press Send to run this request. Each run is saved with its response.</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {pasteOpen && (
        <PasteDialog
          tabs={tabs}
          onCancel={() => setPasteOpen(false)}
          onCreate={async tab => {
            const result = await addTab(tab);
            if (result.ok && mounted.current) setPasteOpen(false);
            return result;
          }}
        />
      )}
    </section>
  );
}
