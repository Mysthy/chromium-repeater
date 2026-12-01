import { useCallback, useEffect, useState } from 'react';

export type ThemeMode = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'ui_theme';
const LOCAL_THEME_KEY = 'chromium-repeater-theme';

const localListeners = new Set<(theme: ThemeMode) => void>();

export function normalizeTheme(value: unknown): ThemeMode {
  return value === 'light' ? 'light' : 'dark';
}

export function getInitialTheme(): ThemeMode {
  try {
    if (typeof localStorage !== 'undefined') {
      return normalizeTheme(localStorage.getItem(LOCAL_THEME_KEY));
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return 'dark';
}

export function applyTheme(theme: ThemeMode): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.theme = theme;
  }
}

function mirrorLocalTheme(theme: ThemeMode): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_THEME_KEY, theme);
    }
  } catch {
    // Ignore storage write errors in restricted contexts.
  }
}

export async function loadTheme(): Promise<ThemeMode> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    try {
      const stored = await chrome.storage.local.get(THEME_STORAGE_KEY);
      const raw = stored?.[THEME_STORAGE_KEY];
      if (raw === 'dark' || raw === 'light') {
        mirrorLocalTheme(raw);
        return raw;
      }
    } catch {
      // Fall back to local cache.
    }
  }
  return getInitialTheme();
}

export async function saveTheme(theme: ThemeMode): Promise<ThemeMode> {
  const normalized = normalizeTheme(theme);
  mirrorLocalTheme(normalized);
  applyTheme(normalized);
  for (const listener of localListeners) listener(normalized);

  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    try {
      await chrome.storage.local.set({ [THEME_STORAGE_KEY]: normalized });
    } catch {
      // Keep local/DOM state updated even if extension storage fails.
    }
  }
  return normalized;
}

export function subscribeTheme(listener: (theme: ThemeMode) => void): () => void {
  localListeners.add(listener);

  let removeChromeListener: (() => void) | null = null;
  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    const onChromeChange = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ) => {
      if (areaName !== 'local' || !changes[THEME_STORAGE_KEY]) return;
      const next = normalizeTheme(changes[THEME_STORAGE_KEY].newValue);
      mirrorLocalTheme(next);
      applyTheme(next);
      listener(next);
    };
    chrome.storage.onChanged.addListener(onChromeChange);
    removeChromeListener = () => chrome.storage.onChanged.removeListener(onChromeChange);
  }

  let removeStorageListener: (() => void) | null = null;
  if (typeof window !== 'undefined' && window.addEventListener) {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== LOCAL_THEME_KEY) return;
      const next = normalizeTheme(event.newValue);
      applyTheme(next);
      listener(next);
    };
    window.addEventListener('storage', onStorage);
    removeStorageListener = () => window.removeEventListener('storage', onStorage);
  }

  return () => {
    localListeners.delete(listener);
    removeChromeListener?.();
    removeStorageListener?.();
  };
}

export function useTheme(): { theme: ThemeMode; toggleTheme: () => void } {
  const [theme, setTheme] = useState<ThemeMode>(() => getInitialTheme());

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    let active = true;
    void loadTheme().then(loaded => {
      if (active) setTheme(loaded);
    });
    const unsubscribe = subscribeTheme(next => {
      if (active) setTheme(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const toggleTheme = useCallback(() => {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    void saveTheme(next);
  }, [theme]);

  return { theme, toggleTheme };
}
