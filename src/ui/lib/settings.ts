import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  mergeSettings,
  type Settings,
} from '../../shared/settings';
import { sendMessage } from './runtime';

function mergePartialOntoSettings(base: Settings, partial: Partial<Settings>): Settings {
  const combined: Partial<Settings> = { ...base };
  for (const [key, value] of Object.entries(partial) as Array<[keyof Settings, Settings[keyof Settings] | undefined]>) {
    if (value !== undefined) {
      (combined as Record<string, unknown>)[key] = value;
    }
  }
  return mergeSettings(combined);
}

async function readStoredSettingsStrict(): Promise<Settings> {
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  const raw = stored?.[SETTINGS_STORAGE_KEY] as Partial<Settings> | undefined;
  return mergeSettings(raw ?? null);
}

export async function loadSettings(): Promise<Settings> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return mergeSettings(DEFAULT_SETTINGS);
  }
  try {
    return await readStoredSettingsStrict();
  } catch {
    return mergeSettings(DEFAULT_SETTINGS);
  }
}

export async function updateSettings(
  updater: (current: Settings) => Partial<Settings> | null | undefined,
): Promise<{
  settings: Settings;
  changed: boolean;
  warning?: string;
}> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    const base = mergeSettings(DEFAULT_SETTINGS);
    const patch = updater(base);
    const merged = patch ? mergePartialOntoSettings(base, patch) : base;
    return { settings: merged, changed: false, warning: 'Chrome storage is unavailable.' };
  }

  // Always read fresh settings from storage before saving so defaults or stale state never overwrite user settings.
  const current = await readStoredSettingsStrict();
  const patch = updater(current);
  if (!patch) {
    return { settings: current, changed: false };
  }
  const merged = mergePartialOntoSettings(current, patch);
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: merged });
  const res = await sendMessage('settings/changed');
  return res.ok
    ? { settings: merged, changed: true }
    : { settings: merged, changed: true, warning: res.error };
}

export async function saveSettings(partial: Partial<Settings>): Promise<{
  settings: Settings;
  warning?: string;
}> {
  const { settings, warning } = await updateSettings(() => partial);
  return warning ? { settings, warning } : { settings };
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
