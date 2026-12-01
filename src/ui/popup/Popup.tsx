import { useCallback, useEffect, useRef, useState } from 'react';
import type { Scope } from '../../core/scope';
import type { TabCaptureState } from '../../shared/messages';
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../shared/settings';
import { formatDateTime } from '../lib/format';
import { sendMessage } from '../lib/runtime';
import { loadSettings, saveSettings, subscribeSettings, updateSettings } from '../lib/settings';
import { hasEmptyScopeHost, ScopeEditor } from '../settings/ScopeEditor';
import {
  addHostToScope,
  extractScopeRuleFromUrl,
  isHostInIncludeRules,
  type AddHostResult,
} from './scope-helper';

const CAPTURE_STATE_POLL_MS = 1500;

export function Popup() {
  const [activeTab, setActiveTab] = useState<chrome.tabs.Tab | null>(null);
  const [captureTabs, setCaptureTabs] = useState<TabCaptureState[]>([]);
  const [settings, setSettings] = useState<Settings>(() => mergeSettings(DEFAULT_SETTINGS));
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [scopeDraft, setScopeDraft] = useState<Scope>(() => mergeSettings(DEFAULT_SETTINGS).scope);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [scopeDirty, setScopeDirty] = useState(false);

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const pollingInFlightRef = useRef(false);
  const scopeDirtyRef = useRef(false);
  scopeDirtyRef.current = scopeDirty;

  const refreshCaptureState = useCallback(async (fromPoll = false) => {
    if (fromPoll && pollingInFlightRef.current) return;
    pollingInFlightRef.current = true;
    try {
      const res = await sendMessage('capture/state');
      if (!mountedRef.current) return;
      if (res.ok) {
        setCaptureTabs(res.tabs);
      } else if (!fromPoll) {
        setActionError(res.error);
      }
    } finally {
      pollingInFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;

    if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
      void chrome.tabs
        .query({ active: true, currentWindow: true })
        .then(tabs => {
          if (mountedRef.current) setActiveTab(tabs[0] ?? null);
        })
        .catch(() => {
          if (mountedRef.current) setActiveTab(null);
        });
    }

    void refreshCaptureState(false);
    void loadSettings().then(loaded => {
      if (!mountedRef.current) return;
      setSettings(loaded);
      setSettingsLoaded(true);
      if (!scopeDirtyRef.current) {
        setScopeDraft(loaded.scope);
      }
    });

    const unsubSettings = subscribeSettings(next => {
      if (!mountedRef.current) return;
      setSettings(next);
      setSettingsLoaded(true);
      // Preserve unsaved popup scope draft if settings changed externally.
      if (!scopeDirtyRef.current) {
        setScopeDraft(next.scope);
      }
    });

    // Poll capture/state instead of opening HISTORY_PORT so popup never processes high-volume exchange broadcasts.
    const pollTimer = setInterval(() => {
      void refreshCaptureState(true);
    }, CAPTURE_STATE_POLL_MS);

    return () => {
      mountedRef.current = false;
      clearInterval(pollTimer);
      unsubSettings();
    };
  }, [refreshCaptureState]);

  const tabId = activeTab?.id;
  const tabUrl = activeTab?.url ?? '';
  const tabState = tabId !== undefined ? captureTabs.find(t => t.tabId === tabId) : undefined;
  const mode = tabState?.mode ?? 'off';
  const isRecording = mode !== 'off';
  const activeRecordingCount = captureTabs.filter(t => t.mode !== 'off').length;

  const candidateRule = extractScopeRuleFromUrl(tabUrl);
  const alreadyInScope = settingsLoaded && candidateRule !== null && isHostInIncludeRules(settings.scope, tabUrl);

  const handleRecordDebugger = async () => {
    if (tabId === undefined || busy) return;
    setBusy(true);
    setActionError(null);
    setInfoNotice(null);
    try {
      const res = await sendMessage('capture/start', { tabId, mode: 'cdp' });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setActionError(res.error);
      } else {
        await refreshCaptureState(false);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRecordMetadataOnly = async () => {
    if (tabId === undefined || busy) return;
    setActionError(null);
    setInfoNotice(null);

    if (typeof chrome === 'undefined' || !chrome.permissions?.request) {
      setActionError('Chrome permissions API is unavailable.');
      return;
    }

    // Must request <all_urls> directly inside the click handler before any other async work.
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : 'Host permission request failed.');
      }
      return;
    }

    if (!granted) {
      if (mountedRef.current) {
        setActionError('Host permission (<all_urls>) was denied. Metadata-only recording requires it.');
      }
      return;
    }

    setBusy(true);
    try {
      const res = await sendMessage('capture/start', { tabId, mode: 'webRequest' });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setActionError(res.error);
      } else {
        await refreshCaptureState(false);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleStop = async () => {
    if (tabId === undefined || busy) return;
    setBusy(true);
    setActionError(null);
    setInfoNotice(null);
    try {
      const res = await sendMessage('capture/stop', { tabId });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setActionError(res.error);
      } else {
        await refreshCaptureState(false);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleAddHostToScope = async () => {
    if (!tabUrl || busy) return;
    setBusy(true);
    setActionError(null);
    setInfoNotice(null);
    try {
      // Read fresh settings from storage inside updateSettings so defaults or stale state never overwrite user settings.
      let outcome: AddHostResult | null = null;
      const { settings: saved, changed, warning } = await updateSettings(current => {
        outcome = addHostToScope(current.scope, tabUrl);
        return outcome.added ? { scope: outcome.scope } : null;
      });
      if (!mountedRef.current) return;
      setSettings(saved);
      setSettingsLoaded(true);
      if (!scopeDirtyRef.current) {
        setScopeDraft(saved.scope);
      }
      const resolved = outcome as AddHostResult | null;
      if (!changed || !resolved?.added) {
        setInfoNotice(resolved?.reason ?? 'Host is already in scope.');
      } else {
        setInfoNotice(
          warning
            ? `Added ${resolved.rule?.host ?? 'host'} to scope (${warning}).`
            : `Added ${resolved.rule?.host ?? 'host'} to scope.`,
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : 'Failed to save scope.');
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleSaveScopeDraft = async () => {
    if (busy) return;
    if (hasEmptyScopeHost(scopeDraft)) {
      setActionError('Each scope rule must include a host pattern (fill in or remove empty rules).');
      return;
    }
    setBusy(true);
    setActionError(null);
    setInfoNotice(null);
    try {
      // saveSettings reads fresh settings from storage and merges only { scope }.
      const { settings: saved, warning } = await saveSettings({ scope: scopeDraft });
      if (!mountedRef.current) return;
      setSettings(saved);
      setSettingsLoaded(true);
      setScopeDraft(saved.scope);
      setScopeDirty(false);
      setInfoNotice(warning ? `Scope saved (${warning}).` : 'Scope updated.');
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : 'Failed to save scope.');
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleOpenHistory = () => {
    if (typeof chrome !== 'undefined' && chrome.tabs?.create && chrome.runtime?.getURL) {
      void chrome.tabs.create({ url: chrome.runtime.getURL('/app.html') });
    }
  };

  const displayedError = actionError || tabState?.lastError || null;

  return (
    <div className="popup-root">
      <header className="popup-header">
        <div>
          <h1 className="popup-title">Chromium Repeater</h1>
          <div className="popup-subtitle">
            {activeRecordingCount > 0
              ? `${activeRecordingCount} tab${activeRecordingCount === 1 ? '' : 's'} recording`
              : 'Idle · Local storage only'}
          </div>
        </div>
        <button type="button" className="btn btn-primary btn-sm" onClick={handleOpenHistory}>
          Open History
        </button>
      </header>

      <section className="popup-card">
        <div className="popup-tab-meta">
          <span className="popup-label">Active tab</span>
          <span className={`badge ${isRecording ? 'badge-danger' : 'badge-muted'}`}>
            {mode === 'cdp'
              ? 'Recording (CDP)'
              : mode === 'webRequest'
                ? 'Recording (webRequest)'
                : 'Off'}
          </span>
        </div>
        <div className="popup-tab-url mono truncate" title={tabUrl || activeTab?.title || ''}>
          {candidateRule ? candidateRule.host : tabUrl || 'No active tab'}
        </div>
        {tabState?.since !== undefined && isRecording && (
          <div className="popup-meta-line mono">Since {formatDateTime(tabState.since)}</div>
        )}

        <div className="popup-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || tabId === undefined || mode === 'cdp'}
            onClick={() => void handleRecordDebugger()}
          >
            Record (debugger)
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy || tabId === undefined || mode === 'webRequest'}
            onClick={() => void handleRecordMetadataOnly()}
          >
            Record metadata only
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy || tabId === undefined || !isRecording}
            onClick={() => void handleStop()}
          >
            Stop
          </button>
        </div>

        <p className="popup-note">
          Debugger capture records full headers and bodies. Chrome shows a yellow &ldquo;started debugging this browser&rdquo; infobar while CDP capture is attached.
        </p>

        {tabState?.canceledByUser && (
          <div className="popup-banner popup-banner-warn" role="status">
            Debugging was canceled from the infobar; press Record to start again.
          </div>
        )}

        {displayedError && (
          <div className="popup-banner popup-banner-error" role="alert">
            {displayedError}
          </div>
        )}
      </section>

      <section className="popup-card">
        <div className="popup-scope-bar">
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || !candidateRule || alreadyInScope}
            onClick={() => void handleAddHostToScope()}
          >
            {candidateRule && alreadyInScope
              ? `${candidateRule.host} in scope`
              : candidateRule
                ? `Add ${candidateRule.host} to scope`
                : 'Add this host to scope'}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setScopeOpen(prev => !prev)}
          >
            {scopeOpen ? 'Hide scope' : `Edit scope (${settings.scope.include.length}/${settings.scope.exclude.length})`}
          </button>
        </div>

        {infoNotice && (
          <div className="popup-banner popup-banner-ok" role="status">
            {infoNotice}
          </div>
        )}

        {scopeOpen && (
          <div className="popup-scope-editor">
            <ScopeEditor
              scope={scopeDraft}
              compact
              onChange={next => {
                setScopeDraft(next);
                setScopeDirty(true);
              }}
            />
            {scopeDirty && (
              <div className="popup-scope-save">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => void handleSaveScopeDraft()}
                >
                  Save scope
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
