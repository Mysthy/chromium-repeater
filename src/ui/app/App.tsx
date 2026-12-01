import { useCallback, useEffect, useRef, useState } from 'react';
import type { TabCaptureState } from '../../shared/messages';
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../shared/settings';
import { HistoryView } from '../history/HistoryView';
import { formatBytes } from '../lib/format';
import { sendMessage } from '../lib/runtime';
import { loadSettings, subscribeSettings } from '../lib/settings';
import { RepeaterPanel } from '../repeater/RepeaterPanel';
import { SettingsView } from '../settings/SettingsView';
import { onOpenRepeaterTab } from './events';

type AppView = 'history' | 'repeater' | 'settings';

interface StorageStatus {
  supported: boolean;
  persisted: boolean;
  usage?: number;
  quota?: number;
}

export function App() {
  const [view, setView] = useState<AppView>('history');
  const [focusTabId, setFocusTabId] = useState<string | undefined>(undefined);
  const [repeaterNote, setRepeaterNote] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings>(() => mergeSettings(DEFAULT_SETTINGS));
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [captureTabs, setCaptureTabs] = useState<TabCaptureState[]>([]);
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
    let active = true;
    void refreshStorageStatus(true);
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
    const unsubRepeater = onOpenRepeaterTab((repeaterTabId, note) => {
      setFocusTabId(repeaterTabId);
      setRepeaterNote(note ?? null);
      setView('repeater');
    });
    return () => {
      active = false;
      unsubSettings();
      unsubRepeater();
    };
  }, [refreshStorageStatus]);

  const handleStorageChanged = useCallback(() => {
    void refreshStorageStatus(false);
  }, [refreshStorageStatus]);

  const activeCaptureTabs = captureTabs.filter(t => t.mode !== 'off');
  const canceledTabs = captureTabs.filter(t => t.canceledByUser);

  const captureSummaryText = activeCaptureTabs.length === 0
    ? 'Capture: Idle'
    : `Recording: ${activeCaptureTabs.length} tab${activeCaptureTabs.length === 1 ? '' : 's'} (${
        activeCaptureTabs.map(t => (t.mode === 'cdp' ? `T${t.tabId}:CDP` : `T${t.tabId}:WR`)).join(', ')
      })`;

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="top-bar-left">
          <span className="brand-title">Chromium Repeater</span>
          <nav className="top-nav" aria-label="Main views">
            {(
              [
                ['history', 'History'],
                ['repeater', 'Repeater'],
                ['settings', 'Settings'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`nav-tab ${view === key ? 'is-active' : ''}`}
                aria-current={view === key ? 'page' : undefined}
                onClick={() => setView(key)}
              >
                {label}
              </button>
            ))}
          </nav>
        </div>

        <div className="top-bar-right">
          <div
            className={`status-pill ${activeCaptureTabs.length > 0 ? 'status-pill-live' : 'status-pill-idle'}`}
            title={
              canceledTabs.length > 0
                ? 'Debugging was canceled from the infobar on one or more tabs.'
                : captureSummaryText
            }
          >
            <span className="status-dot" />
            <span className="mono">{captureSummaryText}</span>
          </div>

          <button
            type="button"
            className={`status-pill storage-pill ${storage.persisted ? 'status-pill-ok' : 'status-pill-warn'}`}
            title="Click to refresh local IndexedDB storage usage estimate"
            onClick={() => void refreshStorageStatus(false)}
          >
            <span className="status-dot" />
            <span className="mono">
              {!storage.supported
                ? 'Storage: N/A'
                : `${storage.persisted ? 'Persisted' : 'Not persisted'} · ${formatBytes(storage.usage)} / ${formatBytes(storage.quota)}`}
            </span>
          </button>
        </div>
      </header>

      <main className="app-main">
        <div className={view === 'history' ? 'view-slot is-visible' : 'view-slot is-hidden'}>
          <HistoryView
            settings={settings}
            onCaptureStateChange={setCaptureTabs}
            onStorageChanged={handleStorageChanged}
          />
        </div>
        {view === 'repeater' && (
          <div className="view-slot is-visible">
            {repeaterNote && (
              <div className="warning-banner" role="status">
                <span>{repeaterNote}</span>
                <button type="button" className="btn btn-xs" onClick={() => setRepeaterNote(null)}>
                  Dismiss
                </button>
              </div>
            )}
            <RepeaterPanel focusTabId={focusTabId} />
          </div>
        )}
        {view === 'settings' && (
          <div className="view-slot is-visible view-scroll">
            <SettingsView settings={settings} settingsLoaded={settingsLoaded} onSaved={setSettings} />
          </div>
        )}
      </main>
    </div>
  );
}
