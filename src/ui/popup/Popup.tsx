import { useCallback, useEffect, useState } from 'react';
import type { Scope } from '../../core/scope';
import type { PortMessage, TabCaptureState } from '../../shared/messages';
import { DEFAULT_SETTINGS, type Settings } from '../../shared/settings';
import { formatDateTime } from '../lib/format';
import { connectHistoryPort, sendMessage } from '../lib/runtime';
import { loadSettings, saveSettings, subscribeSettings } from '../lib/settings';
import { ScopeEditor } from '../settings/ScopeEditor';
import { addHostToScope, extractScopeRuleFromUrl, isHostInIncludeRules } from './scope-helper';

export function Popup() {
  const [activeTab, setActiveTab] = useState<chrome.tabs.Tab | null>(null);
  const [captureTabs, setCaptureTabs] = useState<TabCaptureState[]>([]);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [scopeDraft, setScopeDraft] = useState<Scope>(DEFAULT_SETTINGS.scope);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [scopeDirty, setScopeDirty] = useState(false);

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

  const refreshCaptureState = useCallback(async () => {
    const res = await sendMessage('capture/state');
    if (res.ok) {
      setCaptureTabs(res.tabs);
    } else {
      setActionError(res.error);
    }
  }, []);

  useEffect(() => {
    if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
      void chrome.tabs
        .query({ active: true, currentWindow: true })
        .then(tabs => setActiveTab(tabs[0] ?? null))
        .catch(() => setActiveTab(null));
    }

    void refreshCaptureState();
    void loadSettings().then(loaded => {
      setSettings(loaded);
      setScopeDraft(loaded.scope);
    });

    const unsubSettings = subscribeSettings(next => {
      setSettings(next);
      setScopeDraft(next.scope);
      setScopeDirty(false);
    });

    const disconnect = connectHistoryPort({
      onMessage: (msg: PortMessage) => {
        if (msg.type === 'capture-state') {
          setCaptureTabs(msg.tabs);
        }
      },
    });

    return () => {
      unsubSettings();
      disconnect();
    };
  }, [refreshCaptureState]);

  const tabId = activeTab?.id;
  const tabUrl = activeTab?.url ?? '';
  const tabState = tabId !== undefined ? captureTabs.find(t => t.tabId === tabId) : undefined;
  const mode = tabState?.mode ?? 'off';
  const isRecording = mode !== 'off';
  const activeRecordingCount = captureTabs.filter(t => t.mode !== 'off').length;

  const candidateRule = extractScopeRuleFromUrl(tabUrl);
  const alreadyInScope = candidateRule !== null && isHostInIncludeRules(settings.scope, tabUrl);

  const handleRecordDebugger = async () => {
    if (tabId === undefined || busy) return;
    setBusy(true);
    setActionError(null);
    setInfoNotice(null);
    try {
      const res = await sendMessage('capture/start', { tabId, mode: 'cdp' });
      if (!res.ok) {
        setActionError(res.error);
      } else {
        await refreshCaptureState();
      }
    } finally {
      setBusy(false);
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
      setActionError(err instanceof Error ? err.message : 'Host permission request failed.');
      return;
    }

    if (!granted) {
      setActionError('Host permission (<all_urls>) was denied. Metadata-only recording requires it.');
      return;
    }

    setBusy(true);
    try {
      const res = await sendMessage('capture/start', { tabId, mode: 'webRequest' });
      if (!res.ok) {
        setActionError(res.error);
      } else {
        await refreshCaptureState();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    if (tabId === undefined || busy) return;
    setBusy(true);
    setActionError(null);
    setInfoNotice(null);
    try {
      const res = await sendMessage('capture/stop', { tabId });
      if (!res.ok) {
        setActionError(res.error);
      } else {
        await refreshCaptureState();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleAddHostToScope = async () => {
    if (!tabUrl || busy) return;
    setActionError(null);
    setInfoNotice(null);
    const result = addHostToScope(settings.scope, tabUrl);
    if (!result.added) {
      setInfoNotice(result.reason ?? 'Host is already in scope.');
      return;
    }
    setBusy(true);
    try {
      const { settings: saved, warning } = await saveSettings({ ...settings, scope: result.scope });
      setSettings(saved);
      setScopeDraft(saved.scope);
      setScopeDirty(false);
      setInfoNotice(
        warning
          ? `Added ${result.rule?.host ?? 'host'} to scope (${warning}).`
          : `Added ${result.rule?.host ?? 'host'} to scope.`,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to save scope.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveScopeDraft = async () => {
    setBusy(true);
    setActionError(null);
    setInfoNotice(null);
    try {
      const { settings: saved, warning } = await saveSettings({ ...settings, scope: scopeDraft });
      setSettings(saved);
      setScopeDraft(saved.scope);
      setScopeDirty(false);
      setInfoNotice(warning ? `Scope saved (${warning}).` : 'Scope updated.');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to save scope.');
    } finally {
      setBusy(false);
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
