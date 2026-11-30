import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  mergeSettings,
  type Settings,
} from '../../shared/settings';
import { sendMessage } from './runtime';

export async function loadSettings(): Promise<Settings> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return mergeSettings(DEFAULT_SETTINGS);
  }
  try {
    const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    const raw = stored?.[SETTINGS_STORAGE_KEY] as Partial<Settings> | undefined;
    return mergeSettings(raw ?? null);
  } catch {
    return mergeSettings(DEFAULT_SETTINGS);
  }
}

export async function saveSettings(partial: Partial<Settings>): Promise<{
  settings: Settings;
  warning?: string;
}> {
  const merged = mergeSettings(partial);
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return { settings: merged, warning: 'Chrome storage is unavailable.' };
  }
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: merged });
  const res = await sendMessage('settings/changed');
  return res.ok ? { settings: merged } : { settings: merged, warning: res.error };
}

export function subscribeSettings(onChange: (settings: Settings) => void): () => void {
  if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) {
    return () => {};
  }
  const listener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    if (areaName !== 'local') return;
    const change = changes[SETTINGS_STORAGE_KEY];
    if (!change) return;
    onChange(mergeSettings((change.newValue as Partial<Settings> | undefined) ?? null));
  };
  chrome.storage.onChanged.addListener(listener);
  return () => {
    chrome.storage.onChanged.removeListener(listener);
  };
}
