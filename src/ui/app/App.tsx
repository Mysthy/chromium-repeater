import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { TabCaptureState } from '../../shared/messages';
import { DEFAULT_SETTINGS, mergeSettings, type LanguageSetting, type Settings } from '../../shared/settings';
import { BrandMark, CollaboratorIcon, ComparerIcon, DecoderIcon, HistoryIcon, InterceptIcon, IntruderIcon, RawTransportIcon, RepeaterIcon, ScannerIcon, SequencerIcon, SettingsIcon, TargetIcon, WsRepeaterIcon } from '../components/Icons';
import { ThemeToggle } from '../components/ThemeToggle';
import { HistoryView } from '../history/HistoryView';
import { I18nProvider, LanguageToggle, useI18n } from '../i18n';
import { formatBytes } from '../lib/format';
import { sendMessage } from '../lib/runtime';
import { loadSettings, saveSettings, subscribeSettings } from '../lib/settings';
import { onOpenExecTarget, onOpenRepeaterTab } from './events';

// History is the start view; Repeater and Settings load on first open to keep the initial chunk small.
// Intercept pulls in the CodeMirror RequestEditor: keep both tool panels out of the startup chunk.
const InterceptPanel = lazy(() => import('../intercept/InterceptPanel').then(m => ({ default: m.InterceptPanel })));
const IntruderPanel = lazy(() => import('../intruder/IntruderPanel').then(m => ({ default: m.IntruderPanel })));
const RepeaterPanel = lazy(() => import('../repeater/RepeaterPanel').then(module => ({ default: module.RepeaterPanel })));
const SettingsView = lazy(() => import('../settings/SettingsView').then(module => ({ default: module.SettingsView })));
const DecoderPanel = lazy(() => import('../decoder/DecoderPanel').then(module => ({ default: module.DecoderPanel })));
const ComparerPanel = lazy(() => import('../comparer/ComparerPanel').then(m => ({ default: m.ComparerPanel })));
const SiteMapView = lazy(() => import('../target/SiteMapView').then(module => ({ default: module.SiteMapView })));
const IssuesView = lazy(() => import('../scanner/IssuesView').then(module => ({ default: module.IssuesView })));
const SequencerPanel = lazy(() => import('../sequencer/SequencerPanel').then(module => ({ default: module.SequencerPanel })));
const WsRepeaterPanel = lazy(() => import('../wsrepeater/WsRepeaterPanel').then(module => ({ default: module.WsRepeaterPanel })));
const CollaboratorPanel = lazy(() => import('../collaborator/CollaboratorPanel').then(module => ({ default: module.CollaboratorPanel })));
const RawTransportPanel = lazy(() => import('../rawtransport/RawTransportPanel').then(module => ({ default: module.RawTransportPanel })));

type AppView = 'history' | 'target' | 'repeater' | 'intruder' | 'sequencer' | 'intercept' | 'scanner' | 'decoder' | 'comparer' | 'wsrepeater' | 'collaborator' | 'rawtransport' | 'settings';

interface StorageStatus {
  supported: boolean;
  persisted: boolean;
  usage?: number;
  quota?: number;
}

interface AppShellProps {
  settings: Settings;
  settingsLoaded: boolean;
  onSettingsChange: (next: Settings) => void;
  captureTabs: TabCaptureState[];
  onCaptureTabsChange: (tabs: TabCaptureState[]) => void;
}

function AppShell({
  settings,
  settingsLoaded,
  onSettingsChange,
  captureTabs,
  onCaptureTabsChange,
}: AppShellProps) {
  const { t } = useI18n();
  const [view, setView] = useState<AppView>('history');
  const [focusTabId, setFocusTabId] = useState<string | undefined>(undefined);
  const [repeaterNote, setRepeaterNote] = useState<string | null>(null);
  const [storage, setStorage] = useState<StorageStatus>({
    supported: typeof navigator !== 'undefined' && Boolean(navigator.storage),
    persisted: false,
  });

  const persistRequestedRef = useRef(false);

  const refreshStorageStatus = useCallback(async (requestPersist: boolean) => {
    if (typeof navigator === 'undefined' || !navigator.storage) {
      setStorage({ supported: false, persisted: false });
      return;
    }
    try {
      if (requestPersist && !persistRequestedRef.current && navigator.storage.persist) {
        persistRequestedRef.current = true;
        await navigator.storage.persist().catch(() => false);
      }
      const [persisted, estimate] = await Promise.all([
        navigator.storage.persisted ? navigator.storage.persisted().catch(() => false) : Promise.resolve(false),
        navigator.storage.estimate ? navigator.storage.estimate().catch(() => ({})) : Promise.resolve({}),
      ]);
      const est = estimate as StorageEstimate;
      setStorage({
        supported: true,
        persisted,
        usage: est.usage,
        quota: est.quota,
      });
    } catch {
      setStorage(prev => ({ ...prev, supported: true }));
    }
  }, []);

  useEffect(() => {
    void refreshStorageStatus(true);
    const unsubRepeater = onOpenRepeaterTab((repeaterTabId, note) => {
      setFocusTabId(repeaterTabId);
      setRepeaterNote(note ?? null);
      setView('repeater');
    });
    // A "Run on server" from the inspector pushes a request into the Scanner's exec panel; surface that view.
    const unsubExec = onOpenExecTarget(() => setView('scanner'));
    return () => {
      unsubRepeater();
      unsubExec();
    };
  }, [refreshStorageStatus]);

  const handleStorageChanged = useCallback(() => {
    void refreshStorageStatus(false);
  }, [refreshStorageStatus]);

  const activeCaptureTabs = captureTabs.filter(tab => tab.mode !== 'off');
  const canceledTabs = captureTabs.filter(tab => tab.canceledByUser);

  const captureSummaryText = activeCaptureTabs.length === 0
    ? t('app.capture.idle')
    : t('app.capture.recording', {
        count: activeCaptureTabs.length,
        tabsLabel: activeCaptureTabs.length === 1 ? t('app.capture.tabSingular') : t('app.capture.tabPlural'),
        details: activeCaptureTabs.map(tab => (tab.mode === 'cdp' ? `T${tab.tabId}:CDP` : `T${tab.tabId}:WR`)).join(', '),
      });

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="top-bar-left">
          <div className="brand-lockup">
            <BrandMark />
            <span className="brand-title">Chromium Repeater</span>
          </div>
          <nav className="top-nav" aria-label={t('app.nav.aria')}>
            {(
              [
                ['history', t('app.nav.history'), HistoryIcon],
                ['target', t('app.nav.target'), TargetIcon],
                ['repeater', t('app.nav.repeater'), RepeaterIcon],
                ['intruder', t('app.nav.intruder'), IntruderIcon],
                ['sequencer', t('app.nav.sequencer'), SequencerIcon],
                ['intercept', t('app.nav.intercept'), InterceptIcon],
                ['scanner', t('app.nav.scanner'), ScannerIcon],
                ['decoder', t('app.nav.decoder'), DecoderIcon],
                ['comparer', t('app.nav.comparer'), ComparerIcon],
                ['wsrepeater', t('app.nav.wsrepeater'), WsRepeaterIcon],
                ['collaborator', t('app.nav.collaborator'), CollaboratorIcon],
                ['rawtransport', t('app.nav.rawtransport'), RawTransportIcon],
                ['settings', t('app.nav.settings'), SettingsIcon],
              ] as const
            ).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                className={`nav-tab ${view === key ? 'is-active' : ''}`}
                aria-current={view === key ? 'page' : undefined}
                onClick={() => setView(key)}
              >
                <Icon />
                <span>{label}</span>
              </button>
            ))}
          </nav>
        </div>

        <div className="top-bar-right">
          <div
            className={`status-pill ${activeCaptureTabs.length > 0 ? 'status-pill-live' : 'status-pill-idle'}`}
            title={canceledTabs.length > 0 ? t('app.capture.canceledTooltip') : captureSummaryText}
          >
            <span className="status-dot" />
            <span className="mono">{captureSummaryText}</span>
          </div>

          <button
            type="button"
            className={`status-pill storage-pill ${storage.persisted ? 'status-pill-ok' : 'status-pill-warn'}`}
            title={t('app.storage.tooltip')}
            onClick={() => void refreshStorageStatus(false)}
          >
            <span className="status-dot" />
            <span className="mono">
              {!storage.supported
                ? t('app.storage.na')
                : t('app.storage.summary', {
                    status: storage.persisted ? t('app.storage.persisted') : t('app.storage.notPersisted'),
                    usage: formatBytes(storage.usage),
                    quota: formatBytes(storage.quota),
                  })}
            </span>
          </button>

          <ThemeToggle />
          <LanguageToggle />
        </div>
      </header>

      <main className="app-main">
        <div className={view === 'history' ? 'view-slot is-visible' : 'view-slot is-hidden'}>
          <HistoryView
            settings={settings}
            captureTabs={captureTabs}
            onCaptureStateChange={onCaptureTabsChange}
            onStorageChanged={handleStorageChanged}
          />
        </div>
        {view === 'target' && (
          <div className="view-slot is-visible">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <SiteMapView />
            </Suspense>
          </div>
        )}
        {view === 'repeater' && (
          <div className="view-slot is-visible">
            {repeaterNote && (
              <div className="warning-banner" role="status">
                <span>{repeaterNote}</span>
                <button type="button" className="btn btn-xs" onClick={() => setRepeaterNote(null)}>
                  {t('common.dismiss')}
                </button>
              </div>
            )}
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <RepeaterPanel focusTabId={focusTabId} />
            </Suspense>
          </div>
        )}
        {view === 'intruder' && (
          <div className="view-slot is-visible">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <IntruderPanel />
            </Suspense>
          </div>
        )}
        {view === 'intercept' && (
          <div className="view-slot is-visible">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <InterceptPanel />
            </Suspense>
          </div>
        )}
        {view === 'sequencer' && (
          <div className="view-slot is-visible">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <SequencerPanel />
            </Suspense>
          </div>
        )}
        {view === 'scanner' && (
          <div className="view-slot is-visible">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <IssuesView />
            </Suspense>
          </div>
        )}
        {view === 'decoder' && (
          <div className="view-slot is-visible">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <DecoderPanel />
            </Suspense>
          </div>
        )}
        {view === 'comparer' && (
          <div className="view-slot is-visible">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <ComparerPanel />
            </Suspense>
          </div>
        )}
        {view === 'wsrepeater' && (
          <div className="view-slot is-visible">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <WsRepeaterPanel />
            </Suspense>
          </div>
        )}
        {view === 'collaborator' && (
          <div className="view-slot is-visible">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <CollaboratorPanel />
            </Suspense>
          </div>
        )}
        {view === 'rawtransport' && (
          <div className="view-slot is-visible view-scroll">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <RawTransportPanel />
            </Suspense>
          </div>
        )}
        {view === 'settings' && (
          <div className="view-slot is-visible view-scroll">
            <Suspense fallback={<p role="status" className="muted repeater-pad">{t('common.loading')}</p>}>
              <SettingsView settings={settings} settingsLoaded={settingsLoaded} onSaved={onSettingsChange} />
            </Suspense>
          </div>
        )}
      </main>
    </div>
  );
}

export function App() {
  const [settings, setSettings] = useState<Settings>(() => mergeSettings(DEFAULT_SETTINGS));
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [captureTabs, setCaptureTabs] = useState<TabCaptureState[]>([]);

  useEffect(() => {
    let active = true;
    void loadSettings().then(loaded => {
      if (!active) return;
      setSettings(loaded);
      setSettingsLoaded(true);
    });
    void sendMessage('capture/state').then(res => {
      if (active && res.ok) setCaptureTabs(res.tabs);
    });
    const unsubSettings = subscribeSettings(next => {
      setSettings(next);
      setSettingsLoaded(true);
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
      <AppShell
        settings={settings}
        settingsLoaded={settingsLoaded}
        onSettingsChange={setSettings}
        captureTabs={captureTabs}
        onCaptureTabsChange={setCaptureTabs}
      />
    </I18nProvider>
  );
}
