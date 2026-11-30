import { mergeSettings, SETTINGS_STORAGE_KEY, type Settings } from '../shared/settings';

type Listener = (settings: Settings) => void;

/** Holds the effective settings of the service worker. Never mutates the defaults. */
export class SettingsStore {
  private current: Settings = mergeSettings({});
  private readonly listeners = new Set<Listener>();
  /** Bumped by every apply(). A load whose read overlapped a newer apply() must not overwrite it. */
  private revision = 0;

  get(): Settings {
    return this.current;
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Read chrome.storage.local and apply. Corrupt or missing data falls back to defaults. If a storage.onChanged
   * value was applied while the read was in flight, that value is newer than what was read and wins.
   */
  async load(): Promise<Settings> {
    const before = this.revision;
    let raw: unknown;
    try {
      raw = (await chrome.storage.local.get(SETTINGS_STORAGE_KEY))[SETTINGS_STORAGE_KEY];
    } catch (error) {
      console.error('settings load failed', error);
    }
    if (this.revision !== before) return this.current;
    return this.apply(raw);
  }

  /** Apply a raw stored value (storage.onChanged newValue or a fresh read). */
  apply(raw: unknown): Settings {
    this.revision++;
    this.current = mergeSettings(typeof raw === 'object' && raw !== null ? (raw as Partial<Settings>) : {});
    for (const listener of [...this.listeners]) {
      try { listener(this.current); } catch (error) { console.error('settings listener failed', error); }
    }
    return this.current;
  }
}
