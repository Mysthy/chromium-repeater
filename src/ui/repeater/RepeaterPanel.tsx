import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { parseRequest } from '../../core/http/parse';
import { buildSqlmapCommand, buildSqlmapFileCommand, buildSqlmapRequestFile, type SqlmapSource } from '../../core/integrations/sqlmap';
import { findJwtsInRequest } from '../../core/jwt';
import { deleteRepeaterTab, listRepeaterTabs, putRepeaterTab } from '../../shared/db';
import type { RepeaterRun, RepeaterTab, RepeaterTarget } from '../../shared/model';
import { SendIcon } from '../components/Icons';
import { useI18n } from '../i18n';
import { localizeAnalysisExplanation, localizeLineEndings } from '../i18n/repeaterHelpers';
import { sendMessage } from '../lib/runtime';
import '../styles/repeater.css';
import { JwtPanel } from './JwtPanel';
import { LintPanel } from './LintPanel';
import { PasteDialog, type CreateResult } from './PasteDialog';
import { RenderView } from './RenderView';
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

type Detail = 'response' | 'render' | 'sent' | 'compare';

const message = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

function TargetFields({ target, onChange }: { target: RepeaterTarget; onChange: (target: RepeaterTarget) => void }) {
  const { t } = useI18n();
  const origin = targetOrigin(target);
  return (
    <div className="repeater-target" role="group" aria-label={t('repeater.target.aria')}>
      <label className="repeater-field">
        <span>{t('repeater.target.scheme')}</span>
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
        <span>{t('repeater.target.host')}</span>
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
        <span>{t('repeater.target.port')}</span>
        <input
          className="input mono"
          inputMode="numeric"
          placeholder={t('repeater.target.portPlaceholder')}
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
  const { t, locale } = useI18n();
  const [tabs, setTabs] = useState<RepeaterTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ state: 'saved' });
  const [actionError, setActionError] = useState<string | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [reqView, setReqView] = useState<'raw' | 'jwt'>('raw');
  const [editorRev, setEditorRev] = useState(0);
  const [phase, setPhase] = useState<SendPhase | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [denied, setDenied] = useState<string | null>(null);
  const [granted, setGranted] = useState<Record<string, boolean>>({});
  const [viewRunId, setViewRunId] = useState<string | null>(null);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [detail, setDetail] = useState<Detail>('response');
  const [sqlmapMsg, setSqlmapMsg] = useState<string | null>(null);

  const tabsRef = useRef<RepeaterTab[]>([]);
  const activeIdRef = useRef<string | null>(null);
  const mounted = useRef(true);
  const sqlmapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
    setReqView('raw');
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
      if (sqlmapTimerRef.current !== null) {
        clearTimeout(sqlmapTimerRef.current);
        sqlmapTimerRef.current = null;
      }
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
      if (mounted.current) setLoadError(message(err, t('repeater.err.loadTabs')));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [commit, saver, select, t]);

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
    const error = saver.errorFor(tab.id) ?? t('repeater.paste.saveFailed');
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
    if (!result.ok && mounted.current) setActionError(`${t('repeater.err.createTab')} ${result.error}`);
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
        setActionError(`${t('repeater.err.closeTab')} ${message(err, '')}`);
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

  const showSqlmap = useCallback((msg: string) => {
    if (sqlmapTimerRef.current !== null) clearTimeout(sqlmapTimerRef.current);
    setSqlmapMsg(msg);
    sqlmapTimerRef.current = setTimeout(() => {
      sqlmapTimerRef.current = null;
      if (mounted.current) setSqlmapMsg(curr => (curr === msg ? null : curr));
    }, 3600);
  }, []);

  // Build a sqlmap hand-off from the active tab's raw request + its target. Nothing is sent; this only
  // formats text for the user's own terminal, using the request's real header values.
  const copySqlmap = async (kind: 'cmd' | 'file') => {
    const tab = tabsRef.current.find(x => x.id === activeIdRef.current);
    if (!tab) return;
    const parsed = parseRequest(tab.raw);
    if (!parsed.ok) {
      showSqlmap(t('repeater.sqlmap.error'));
      return;
    }
    const req = parsed.value;
    const origin = targetOrigin(tab.target) ?? `${tab.target.scheme}://${formatHostPort(tab.target)}`;
    const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(req.target);
    const url = absolute ? req.target : origin + (req.target.startsWith('/') ? req.target : `/${req.target}`);
    const src: SqlmapSource = { method: req.method, url, headers: req.headers, body: req.body };
    try {
      if (kind === 'cmd') {
        const { command, bodyOmitted } = buildSqlmapCommand(src);
        await navigator.clipboard.writeText(command);
        showSqlmap(bodyOmitted ? t('repeater.sqlmap.copiedCmdNoBody') : t('repeater.sqlmap.copiedCmd'));
      } else {
        await navigator.clipboard.writeText(buildSqlmapRequestFile(src));
        showSqlmap(t('repeater.sqlmap.copiedFile', { cmd: buildSqlmapFileCommand(src) }));
      }
    } catch {
      showSqlmap(t('repeater.sqlmap.error'));
    }
  };

  /* ----------------------------------------------------------------- render */

  const sending = phase !== null;
  const sendDisabled = !activeTab || !analysis || analysis.blocking || sending;
  const hostAccess = pattern === null ? null : granted[pattern];
  const localizedEndings = localizeLineEndings(endings, t, locale);
  const localizedExplanation = analysis ? localizeAnalysisExplanation(analysis, locale) : '';
  const jwtCount = useMemo(() => findJwtsInRequest(deferredRaw).length, [deferredRaw]);

  return (
    <section className="repeater" aria-label={t('repeater.aria')}>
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
          <button type="button" className="btn btn-sm" onClick={() => void load(focusTabId)}>{t('repeater.tryAgain')}</button>
        </div>
      )}
      {saveStatus.state === 'error' && (
        <div className="repeater-banner repeater-banner-danger" role="alert">
          {t('repeater.saveErrPrefix', { error: saveStatus.error ?? '' })}{' '}
          <button type="button" className="btn btn-sm" onClick={() => void saver.flush()}>{t('repeater.trySaveAgain')}</button>
        </div>
      )}
      {actionError && (
        <div className="repeater-banner repeater-banner-danger" role="alert">{actionError}</div>
      )}

      {loading && <p className="muted repeater-pad" role="status">{t('repeater.loadingTabs')}</p>}

      {!loading && !loadError && tabs.length === 0 && (
        <div className="repeater-empty">
          <h2>{t('repeater.empty.title')}</h2>
          <p className="muted">
            {t('repeater.empty.desc')}
          </p>
          <div className="repeater-empty-actions">
            <button type="button" className="btn btn-primary" onClick={() => setPasteOpen(true)}>{t('repeater.pasteRaw')}</button>
            <button type="button" className="btn" onClick={() => void newTab()}>{t('repeater.newTab')}</button>
          </div>
        </div>
      )}

      {activeTab && analysis && (
        <div className="repeater-work">
          <div className="repeater-col repeater-col-request">
            <div className="repeater-toolbar">
              <TargetFields target={activeTab.target} onChange={target => updateTab(activeTab.id, { target })} />
              <div className="repeater-sqlmap" role="group" aria-label={t('repeater.sqlmap.aria')}>
                <button
                  type="button"
                  className="btn btn-sm"
                  title={t('repeater.sqlmap.cmdTitle')}
                  onClick={() => void copySqlmap('cmd')}
                >
                  {t('repeater.sqlmap.cmd')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  title={t('repeater.sqlmap.fileTitle')}
                  onClick={() => void copySqlmap('file')}
                >
                  {t('repeater.sqlmap.file')}
                </button>
              </div>
              <div className="repeater-send">
                <button
                  type="button"
                  className="btn btn-primary repeater-send-btn"
                  disabled={sendDisabled}
                  aria-describedby={analysis.blocking ? 'repeater-send-why' : undefined}
                  title={t('repeater.send.title')}
                  onClick={onSendClick}
                >
                  {phase === null && <SendIcon />}
                  <span>
                    {phase === 'asking'
                      ? t('repeater.send.waiting')
                      : phase === 'sending'
                        ? t('repeater.send.sending')
                        : t('repeater.send.label')}
                  </span>
                </button>
              </div>
            </div>
            <div className="repeater-hint muted">
              <span>
                {t('repeater.destination')}{' '}
                <span className="mono">{targetOrigin(activeTab.target) ?? `${activeTab.target.scheme}://${formatHostPort(activeTab.target)}`}</span>
              </span>
              <span>
                {hostAccess === true && t('repeater.hostAccess.granted')}
                {hostAccess === false && t('repeater.hostAccess.ask')}
              </span>
              <span
                className={`repeater-eol repeater-eol-${endings.kind}`}
                title={t('repeater.eol.title')}
              >
                {t('repeater.eol.label', { label: localizedEndings.label })}
                {endings.kind === 'mixed' && localizedEndings.detail ? ` (${localizedEndings.detail})` : ''}
              </span>
              <span className={`repeater-save repeater-save-${saveStatus.state}`} role="status">
                {saveStatus.state === 'saving'
                  ? t('repeater.save.saving')
                  : saveStatus.state === 'error'
                    ? t('repeater.save.notSaved')
                    : t('repeater.save.saved')}
              </span>
              {sqlmapMsg && <span className="repeater-sqlmap-msg" role="status">{sqlmapMsg}</span>}
            </div>
            {analysis.blocking && (
              <p id="repeater-send-why" className="repeater-why">{localizedExplanation}</p>
            )}
            {denied && (
              <div className="repeater-banner repeater-banner-warn" role="alert">
                {t('repeater.denied', { origin: denied })}
              </div>
            )}
            {sendError && (
              <div className="repeater-banner repeater-banner-danger" role="alert">
                {t('repeater.sendError', { error: sendError })}
              </div>
            )}
            <div className="repeater-req-bar">
              <div className="tab-strip" role="tablist" aria-label={t('repeater.req.aria')} onKeyDown={onTablistKeyDown}>
                {(['raw', 'jwt'] as const).map(key => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={reqView === key}
                    tabIndex={reqView === key ? 0 : -1}
                    className={`tab-btn ${reqView === key ? 'is-active' : ''}`}
                    onClick={() => setReqView(key)}
                  >
                    {key === 'jwt' && jwtCount > 0
                      ? t('repeater.req.jwtCount', { count: jwtCount })
                      : t(`repeater.req.${key}`)}
                  </button>
                ))}
              </div>
            </div>
            {reqView === 'raw' ? (
              <RequestEditor
                key={`${activeTab.id}:${editorRev}`}
                initialRaw={activeTab.raw}
                label={t('repeater.editorLabel', { title: activeTab.title })}
                onChange={raw => updateTab(activeTab.id, { raw })}
                onSubmit={submit}
              />
            ) : (
              <JwtPanel
                key={activeTab.id}
                raw={activeTab.raw}
                onApplyRaw={nextRaw => {
                  updateTab(activeTab.id, { raw: nextRaw });
                  setEditorRev(v => v + 1);
                }}
              />
            )}
            <LintPanel analysis={analysis} />
          </div>

          <div className="repeater-col repeater-col-result">
            <section className="repeater-runs-wrap" aria-label={t('repeater.runs.aria')}>
              <header className="repeater-section-head">
                <h3>{t('repeater.runs.title')}</h3>
                <span className="muted">
                  {compareIds.length === 2 ? t('repeater.runs.selectedTwo') : t('repeater.runs.tickTwo')}
                </span>
              </header>
              {runsError && <div className="repeater-banner repeater-banner-danger" role="alert">{runsError}</div>}
              {runsLoading && runs.length === 0 ? (
                <p className="muted repeater-pad" role="status">{t('repeater.runs.loading')}</p>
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

            <div className="tab-strip repeater-detail-tabs" role="tablist" aria-label={t('repeater.detail.aria')} onKeyDown={onTablistKeyDown}>
              {(['response', 'render', 'sent', 'compare'] as const).map(key => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={detail === key}
                  tabIndex={detail === key ? 0 : -1}
                  className={`tab-btn ${detail === key ? 'is-active' : ''}`}
                  onClick={() => setDetail(key)}
                >
                  {t(`repeater.detail.${key}`)}
                </button>
              ))}
            </div>

            <div className="repeater-detail">
              {detail === 'compare' ? (
                older && newer ? (
                  <RunComparisonView left={older} right={newer} />
                ) : (
                  <p className="muted repeater-pad">{t('repeater.detail.tickCompare')}</p>
                )
              ) : viewRun ? (
                detail === 'sent' ? (
                  <SentHeaders run={viewRun} />
                ) : detail === 'render' ? (
                  <RenderView key={viewRun.id} run={viewRun} onShowResponse={() => setDetail('response')} />
                ) : (
                  <ResponseView run={viewRun} />
                )
              ) : (
                <div className="repeater-empty repeater-empty-inline">
                  <h2>{t('repeater.detail.noResponseTitle')}</h2>
                  <p className="muted">{t('repeater.detail.noResponseDesc')}</p>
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
