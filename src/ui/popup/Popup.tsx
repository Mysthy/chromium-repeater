import { useCallback, useEffect, useRef, useState } from 'react';
import type { Scope } from '../../core/scope';
import type { TabCaptureState } from '../../shared/messages';
import { DEFAULT_SETTINGS, mergeSettings, type LanguageSetting, type Settings } from '../../shared/settings';
import { BrandMark, ExternalIcon } from '../components/Icons';
import { ThemeToggle } from '../components/ThemeToggle';
import { I18nProvider, LanguageToggle, useI18n } from '../i18n';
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

interface PopupContentProps {
  settings: Settings;
  settingsLoaded: boolean;
  onSettingsChange: (next: Settings) => void;
  scopeDraft: Scope;
  scopeDirty: boolean;
  onScopeDraftChange: (next: Scope, dirty: boolean) => void;
}

function PopupContent({
  settings,
  settingsLoaded,
  onSettingsChange,
  scopeDraft,
  scopeDirty,
  onScopeDraftChange,
}: PopupContentProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<chrome.tabs.Tab | null>(null);
  const [captureTabs, setCaptureTabs] = useState<TabCaptureState[]>([]);
  const [scopeOpen, setScopeOpen] = useState(false);

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const pollingInFlightRef = useRef(false);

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

    // Poll capture/state instead of opening HISTORY_PORT so popup never processes high-volume exchange broadcasts.
    const pollTimer = setInterval(() => {
      void refreshCaptureState(true);
    }, CAPTURE_STATE_POLL_MS);

    return () => {
      mountedRef.current = false;
      clearInterval(pollTimer);
    };
  }, [refreshCaptureState]);

  const tabId = activeTab?.id;
  const tabUrl = activeTab?.url ?? '';
  const tabState = tabId !== undefined ? captureTabs.find(tab => tab.tabId === tabId) : undefined;
  const mode = tabState?.mode ?? 'off';
  const isRecording = mode !== 'off';
  const activeRecordingCount = captureTabs.filter(tab => tab.mode !== 'off').length;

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
      setActionError(t('popup.err.permissionsUnavailable'));
      return;
    }

    // Must request <all_urls> directly inside the click handler before any other async work.
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : t('popup.err.permissionFailed'));
      }
      return;
    }

    if (!granted) {
      if (mountedRef.current) {
        setActionError(t('popup.err.permissionDenied'));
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
      let outcome: AddHostResult | null = null;
      const { settings: saved, changed, warning } = await updateSettings(current => {
        outcome = addHostToScope(current.scope, tabUrl);
        return outcome.added ? { scope: outcome.scope } : null;
      });
      if (!mountedRef.current) return;
      onSettingsChange(saved);
      if (!scopeDirty) {
        onScopeDraftChange(saved.scope, false);
      }
      const resolved = outcome as AddHostResult | null;
      if (!changed || !resolved?.added) {
        setInfoNotice(resolved?.reason ?? t('popup.scope.alreadyInScope'));
      } else {
        const host = resolved.rule?.host ?? 'host';
        setInfoNotice(
          warning
            ? t('popup.scope.addedWarn', { host, warning })
            : t('popup.scope.added', { host }),
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : t('popup.err.saveScope'));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleSaveScopeDraft = async () => {
    if (busy) return;
    if (hasEmptyScopeHost(scopeDraft)) {
      setActionError(t('popup.err.emptyScopeHost'));
      return;
    }
    setBusy(true);
    setActionError(null);
    setInfoNotice(null);
    try {
      const { settings: saved, warning } = await saveSettings({ scope: scopeDraft });
      if (!mountedRef.current) return;
      onSettingsChange(saved);
      onScopeDraftChange(saved.scope, false);
      setInfoNotice(warning ? t('popup.scope.savedWarn', { warning }) : t('popup.scope.updated'));
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : t('popup.err.saveScope'));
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
        <div className="popup-brand">
          <BrandMark />
          <div>
            <h1 className="popup-title">Chromium Repeater</h1>
            <div className="popup-subtitle">
              {activeRecordingCount > 0
                ? t('popup.subtitle.recording', {
                    count: activeRecordingCount,
                    tabsLabel: activeRecordingCount === 1 ? t('app.capture.tabSingular') : t('app.capture.tabPlural'),
                  })
                : t('popup.subtitle.idle')}
            </div>
          </div>
        </div>
        <div className="popup-header-actions">
          <ThemeToggle />
          <LanguageToggle />
          <button type="button" className="btn btn-primary btn-sm" onClick={handleOpenHistory}>
            <span>{t('popup.openHistory')}</span>
            <ExternalIcon />
          </button>
        </div>
      </header>

      <section className="popup-card">
        <div className="popup-tab-meta">
          <span className="popup-label">{t('popup.activeTab')}</span>
          <span className={`badge ${isRecording ? 'badge-danger' : 'badge-muted'}`}>
            {mode === 'cdp'
              ? t('popup.mode.cdp')
              : mode === 'webRequest'
                ? t('popup.mode.webRequest')
                : t('popup.mode.off')}
          </span>
        </div>
        <div className="popup-tab-url mono truncate" title={tabUrl || activeTab?.title || ''}>
          {candidateRule ? candidateRule.host : tabUrl || t('popup.noActiveTab')}
        </div>
        {tabState?.since !== undefined && isRecording && (
          <div className="popup-meta-line mono">{t('popup.since', { time: formatDateTime(tabState.since) })}</div>
        )}

        <div className="popup-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || tabId === undefined || mode === 'cdp'}
            onClick={() => void handleRecordDebugger()}
          >
            {t('popup.recordDebugger')}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy || tabId === undefined || mode === 'webRequest'}
            onClick={() => void handleRecordMetadataOnly()}
          >
            {t('popup.recordMeta')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy || tabId === undefined || !isRecording}
            onClick={() => void handleStop()}
          >
            {t('popup.stop')}
          </button>
        </div>

        <p className="popup-note">{t('popup.debuggerNote')}</p>

        {tabState?.canceledByUser && (
          <div className="popup-banner popup-banner-warn" role="status">
            {t('popup.canceledByUser')}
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
              ? t('popup.scope.hostInScope', { host: candidateRule.host })
              : candidateRule
                ? t('popup.scope.addHost', { host: candidateRule.host })
                : t('popup.scope.addThisHost')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setScopeOpen(prev => !prev)}
          >
            {scopeOpen
              ? t('popup.scope.hide')
              : t('popup.scope.edit', {
                  include: settings.scope.include.length,
                  exclude: settings.scope.exclude.length,
                })}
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
              onChange={next => onScopeDraftChange(next, true)}
            />
            {scopeDirty && (
              <div className="popup-scope-save">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => void handleSaveScopeDraft()}
                >
                  {t('popup.scope.save')}
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

export function Popup() {
  const [settings, setSettings] = useState<Settings>(() => mergeSettings(DEFAULT_SETTINGS));
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [scopeDraft, setScopeDraft] = useState<Scope>(() => mergeSettings(DEFAULT_SETTINGS).scope);
  const [scopeDirty, setScopeDirty] = useState(false);
  const scopeDirtyRef = useRef(false);
  scopeDirtyRef.current = scopeDirty;

  useEffect(() => {
    let active = true;
    void loadSettings().then(loaded => {
      if (!active) return;
      setSettings(loaded);
      setSettingsLoaded(true);
      if (!scopeDirtyRef.current) {
        setScopeDraft(loaded.scope);
      }
    });
    const unsubSettings = subscribeSettings(next => {
      if (!active) return;
      setSettings(next);
      setSettingsLoaded(true);
      if (!scopeDirtyRef.current) {
        setScopeDraft(next.scope);
      }
    });
    return () => {
      active = false;
      unsubSettings();
    };
  }, []);

  const handleChangeLanguage = useCallback((language: LanguageSetting) => {
    setSettings(prev => ({ ...prev, language }));
    void saveSettings({ language }).then(({ settings: saved }) => setSettings(saved));
  }, []);

  return (
    <I18nProvider language={settings.language} onChangeLanguage={handleChangeLanguage}>
      <PopupContent
        settings={settings}
        settingsLoaded={settingsLoaded}
        onSettingsChange={saved => {
          setSettings(saved);
          setSettingsLoaded(true);
        }}
        scopeDraft={scopeDraft}
        scopeDirty={scopeDirty}
        onScopeDraftChange={(next, dirty) => {
          setScopeDraft(next);
          setScopeDirty(dirty);
        }}
      />
    </I18nProvider>
  );
}
