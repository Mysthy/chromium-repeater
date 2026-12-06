import { useCallback, useEffect, useState } from 'react';
import type { TabCaptureState } from '../../shared/messages';
import type { WebSocketMode } from '../../shared/websocket';
import { useI18n } from '../i18n';
import { sendMessage } from '../lib/runtime';

interface BrowserTabItem {
  id: number;
  hostLabel: string;
  url: string;
}

export interface LiveCaptureControlProps {
  captureTabs?: readonly TabCaptureState[];
  onCaptureStateChange?: (tabs: TabCaptureState[]) => void;
}

function tabHostLabel(url: string, title?: string): string {
  try {
    const host = new URL(url).host;
    return title ? `${host} — ${title.slice(0, 26)}` : host;
  } catch {
    return url.slice(0, 36);
  }
}

export function LiveCaptureControl({ captureTabs = [], onCaptureStateChange }: LiveCaptureControlProps) {
  const { t } = useI18n();
  const hasTabsApi = typeof chrome !== 'undefined' && Boolean(chrome.tabs?.query);
  const [tabs, setTabs] = useState<BrowserTabItem[]>([]);
  const [selectedTabId, setSelectedTabId] = useState<number | ''>('');
  const [busy, setBusy] = useState(false);
  const [webSocketMode, setWebSocketMode] = useState<WebSocketMode | ''>('');
  const [error, setError] = useState<string | null>(null);

  const refreshTabs = useCallback(async () => {
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) return;
    try {
      const queried = await chrome.tabs.query({});
      const webTabs: BrowserTabItem[] = [];
      for (const tab of queried) {
        if (tab.id !== undefined && tab.url && /^https?:/i.test(tab.url)) {
          webTabs.push({ id: tab.id, url: tab.url, hostLabel: tabHostLabel(tab.url, tab.title) });
        }
      }
      setTabs(webTabs);
      setSelectedTabId(prev => {
        if (typeof prev === 'number' && webTabs.some(item => item.id === prev)) return prev;
        const activeCapture = captureTabs.find(c => c.mode !== 'off' && webTabs.some(w => w.id === c.tabId));
        if (activeCapture) return activeCapture.tabId;
        return webTabs[0]?.id ?? '';
      });
    } catch {
      // Ignore transient chrome.tabs failures.
    }
  }, [captureTabs]);

  useEffect(() => {
    if (!hasTabsApi) return;
    void refreshTabs();
    const onTabEvent = () => {
      void refreshTabs();
    };
    chrome.tabs.onCreated?.addListener(onTabEvent);
    chrome.tabs.onRemoved?.addListener(onTabEvent);
    chrome.tabs.onUpdated?.addListener(onTabEvent);
    return () => {
      chrome.tabs.onCreated?.removeListener(onTabEvent);
      chrome.tabs.onRemoved?.removeListener(onTabEvent);
      chrome.tabs.onUpdated?.removeListener(onTabEvent);
    };
  }, [hasTabsApi, refreshTabs]);

  if (!hasTabsApi) return null;

  const selectedState = typeof selectedTabId === 'number'
    ? captureTabs.find(item => item.tabId === selectedTabId)
    : undefined;
  const isCapturing = Boolean(selectedState && selectedState.mode !== 'off');

  const toggleCapture = async () => {
    if (typeof selectedTabId !== 'number' || busy) return;
    setBusy(true);
    setError(null);
    try {
      let result;
      if (isCapturing) {
        result = await sendMessage('capture/stop', { tabId: selectedTabId });
      } else {
        result = await sendMessage('capture/start', {
          tabId: selectedTabId, mode: 'cdp', ...(webSocketMode ? { webSocketMode } : {}),
        });
      }
      if (!result.ok) setError(result.error);
      const stateRes = await sendMessage('capture/state');
      if (stateRes.ok) onCaptureStateChange?.(stateRes.tabs);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="live-capture-inline">
      <select
        className="input live-capture-select"
        aria-label={t('history.capture.selectTab')}
        value={selectedTabId}
        disabled={tabs.length === 0 || busy}
        onChange={e => {
          setSelectedTabId(e.target.value ? Number(e.target.value) : '');
          setWebSocketMode('');
        }}
      >
        {tabs.length === 0 ? (
          <option value="">{t('history.capture.noTabs')}</option>
        ) : (
          tabs.map(item => (
            <option key={item.id} value={item.id}>
              T{item.id} · {item.hostLabel}
            </option>
          ))
        )}
      </select>
      <select className="input" aria-label={t('ws.mode')} disabled={isCapturing || busy || selectedTabId === ''}
        value={isCapturing ? selectedState?.webSocketMode ?? '' : webSocketMode}
        onChange={e => setWebSocketMode(e.target.value as WebSocketMode | '')}>
        <option value="">{t('ws.mode.off')}</option>
        <option value="metadata">{t('ws.mode.metadata')}</option>
        <option value="payload">{t('ws.mode.payload')}</option>
      </select>
      <button
        type="button"
        className={`btn btn-sm ${isCapturing ? 'btn-danger' : 'btn-primary'}`}
        disabled={typeof selectedTabId !== 'number' || busy}
        onClick={() => void toggleCapture()}
      >
        {isCapturing ? t('history.capture.stop') : t('history.capture.start')}
      </button>
      {error && <span className="error-text" role="alert">{error}</span>}
    </div>
  );
}
