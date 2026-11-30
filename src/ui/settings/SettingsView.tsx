import { useEffect, useState, type FormEvent } from 'react';
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../shared/settings';
import { formatBytes } from '../lib/format';
import { saveSettings } from '../lib/settings';
import { ScopeEditor } from './ScopeEditor';

const MIB = 1024 * 1024;

export interface SettingsViewProps {
  settings: Settings;
  onSaved: (settings: Settings) => void;
}

function bytesToMiBString(bytes: number): string {
  const mib = bytes / MIB;
  return Number.isInteger(mib) ? String(mib) : mib.toFixed(2);
}

function parsePositiveMiB(raw: string, fallbackBytes: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackBytes;
  return Math.max(1, Math.round(parsed * MIB));
}

function parsePositiveInt(raw: string, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.trunc(parsed);
}

export function SettingsView(props: SettingsViewProps) {
  const { settings, onSaved } = props;

  const [draft, setDraft] = useState<Settings>(() => mergeSettings(settings));
  const [mimeText, setMimeText] = useState(() => settings.bodyMimeAllowlist.join('\n'));
  const [maxBodyMiB, setMaxBodyMiB] = useState(() => bytesToMiBString(settings.maxBodyBytes));
  const [bodyBudgetMiB, setBodyBudgetMiB] = useState(() => bytesToMiBString(settings.bodyBudgetBytes));
  const [maxBodyStoreMiB, setMaxBodyStoreMiB] = useState(() => bytesToMiBString(settings.maxBodyStoreBytes));
  const [cdpResourceMiB, setCdpResourceMiB] = useState(() => bytesToMiBString(settings.cdpMaxResourceBufferSize));
  const [cdpTotalMiB, setCdpTotalMiB] = useState(() => bytesToMiBString(settings.cdpMaxTotalBufferSize));
  const [searchPerBodyMiB, setSearchPerBodyMiB] = useState(() => bytesToMiBString(settings.searchMaxBytesPerBody));
  const [searchTotalMiB, setSearchTotalMiB] = useState(() => bytesToMiBString(settings.searchMaxTotalBytes));

  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);

  const syncFromSettings = (next: Settings) => {
    setDraft(mergeSettings(next));
    setMimeText(next.bodyMimeAllowlist.join('\n'));
    setMaxBodyMiB(bytesToMiBString(next.maxBodyBytes));
    setBodyBudgetMiB(bytesToMiBString(next.bodyBudgetBytes));
    setMaxBodyStoreMiB(bytesToMiBString(next.maxBodyStoreBytes));
    setCdpResourceMiB(bytesToMiBString(next.cdpMaxResourceBufferSize));
    setCdpTotalMiB(bytesToMiBString(next.cdpMaxTotalBufferSize));
    setSearchPerBodyMiB(bytesToMiBString(next.searchMaxBytesPerBody));
    setSearchTotalMiB(bytesToMiBString(next.searchMaxTotalBytes));
    setDirty(false);
  };

  useEffect(() => {
    if (!dirty) {
      syncFromSettings(settings);
    }
  }, [settings, dirty]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSaving(true);
    setStatusMessage(null);
    try {
      const mimeList = mimeText
        .split(/[\n,]/)
        .map(s => s.trim())
        .filter(Boolean);

      const nextPartial: Partial<Settings> = {
        ...draft,
        bodyMimeAllowlist: mimeList,
        maxBodyBytes: parsePositiveMiB(maxBodyMiB, draft.maxBodyBytes),
        bodyBudgetBytes: parsePositiveMiB(bodyBudgetMiB, draft.bodyBudgetBytes),
        maxBodyStoreBytes: parsePositiveMiB(maxBodyStoreMiB, draft.maxBodyStoreBytes),
        cdpMaxResourceBufferSize: parsePositiveMiB(cdpResourceMiB, draft.cdpMaxResourceBufferSize),
        cdpMaxTotalBufferSize: parsePositiveMiB(cdpTotalMiB, draft.cdpMaxTotalBufferSize),
        searchMaxBytesPerBody: parsePositiveMiB(searchPerBodyMiB, draft.searchMaxBytesPerBody),
        searchMaxTotalBytes: parsePositiveMiB(searchTotalMiB, draft.searchMaxTotalBytes),
      };

      const { settings: saved, warning } = await saveSettings(nextPartial);
      syncFromSettings(saved);
      onSaved(saved);
      setStatusMessage(
        warning
          ? { kind: 'warn', text: `Settings saved locally, but service worker notify returned: ${warning}` }
          : { kind: 'ok', text: 'Settings saved and applied.' },
      );
    } catch (err) {
      setStatusMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to save settings.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = () => {
    syncFromSettings(DEFAULT_SETTINGS);
    setDirty(true);
    setStatusMessage({ kind: 'warn', text: 'Loaded default values. Click Save settings to apply.' });
  };

  return (
    <form className="settings-view" onSubmit={handleSubmit}>
      <div className="settings-header">
        <div>
          <h2>Settings</h2>
          <p className="muted">All settings are stored locally in chrome.storage.local. No external network calls.</p>
        </div>
        <div className="settings-header-actions">
          <button type="button" className="btn" onClick={handleResetDefaults} disabled={saving}>
            Reset defaults
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? 'Saving...' : 'Save settings'}
          </button>
        </div>
      </div>

      {statusMessage && (
        <div
          className={
            statusMessage.kind === 'error'
              ? 'error-banner'
              : statusMessage.kind === 'warn'
                ? 'warning-banner'
                : 'success-banner'
          }
          role="status"
        >
          {statusMessage.text}
        </div>
      )}

      <section className="settings-card">
        <h3>Target Scope</h3>
        <ScopeEditor
          scope={draft.scope}
          onChange={scope => {
            setDraft(prev => ({ ...prev, scope }));
            setDirty(true);
          }}
        />
      </section>

      <section className="settings-card">
        <h3>Body Capture Limits</h3>
        <div className="settings-grid">
          <label className="settings-field settings-field-check">
            <input
              type="checkbox"
              checked={draft.bodiesOnlyInScope}
              onChange={e => {
                setDraft(prev => ({ ...prev, bodiesOnlyInScope: e.target.checked }));
                setDirty(true);
              }}
            />
            <span>Capture bodies only for in-scope URLs</span>
          </label>

          <label className="settings-field">
            <span>Max body size (MiB) — {formatBytes(parsePositiveMiB(maxBodyMiB, draft.maxBodyBytes))}</span>
            <input
              type="number"
              step="0.5"
              min="0.1"
              className="input mono"
              value={maxBodyMiB}
              onChange={e => {
                setMaxBodyMiB(e.target.value);
                setDirty(true);
              }}
            />
          </label>

          <label className="settings-field">
            <span>Body transfer memory budget (MiB) — {formatBytes(parsePositiveMiB(bodyBudgetMiB, draft.bodyBudgetBytes))}</span>
            <input
              type="number"
              step="1"
              min="1"
              className="input mono"
              value={bodyBudgetMiB}
              onChange={e => {
                setBodyBudgetMiB(e.target.value);
                setDirty(true);
              }}
            />
          </label>

          <label className="settings-field">
            <span>Max concurrent body reads</span>
            <input
              type="number"
              min="1"
              max="32"
              className="input mono"
              value={draft.maxConcurrentBodyReads}
              onChange={e => {
                setDraft(prev => ({
                  ...prev,
                  maxConcurrentBodyReads: parsePositiveInt(e.target.value, prev.maxConcurrentBodyReads),
                }));
                setDirty(true);
              }}
            />
          </label>
        </div>

        <label className="settings-field settings-field-full">
          <span>Body MIME allowlist (one glob per line, e.g. text/*, application/json)</span>
          <textarea
            className="input mono mime-textarea"
            rows={5}
            value={mimeText}
            onChange={e => {
              setMimeText(e.target.value);
              setDirty(true);
            }}
          />
        </label>
      </section>

      <section className="settings-card">
        <h3>Storage &amp; Retention</h3>
        <div className="settings-grid">
          <label className="settings-field">
            <span>Max exchanges stored</span>
            <input
              type="number"
              min="100"
              step="500"
              className="input mono"
              value={draft.maxExchanges}
              onChange={e => {
                setDraft(prev => ({
                  ...prev,
                  maxExchanges: parsePositiveInt(e.target.value, prev.maxExchanges),
                }));
                setDirty(true);
              }}
            />
          </label>

          <label className="settings-field">
            <span>Max body store size (MiB) — {formatBytes(parsePositiveMiB(maxBodyStoreMiB, draft.maxBodyStoreBytes))}</span>
            <input
              type="number"
              min="1"
              step="16"
              className="input mono"
              value={maxBodyStoreMiB}
              onChange={e => {
                setMaxBodyStoreMiB(e.target.value);
                setDirty(true);
              }}
            />
          </label>

          <label className="settings-field">
            <span>Metadata retention (days)</span>
            <input
              type="number"
              min="1"
              className="input mono"
              value={draft.metadataRetentionDays}
              onChange={e => {
                setDraft(prev => ({
                  ...prev,
                  metadataRetentionDays: parsePositiveInt(e.target.value, prev.metadataRetentionDays),
                }));
                setDirty(true);
              }}
            />
          </label>

          <label className="settings-field">
            <span>CDP per-resource buffer (MiB) — {formatBytes(parsePositiveMiB(cdpResourceMiB, draft.cdpMaxResourceBufferSize))}</span>
            <input
              type="number"
              min="1"
              className="input mono"
              value={cdpResourceMiB}
              onChange={e => {
                setCdpResourceMiB(e.target.value);
                setDirty(true);
              }}
            />
          </label>

          <label className="settings-field">
            <span>CDP total buffer (MiB) — {formatBytes(parsePositiveMiB(cdpTotalMiB, draft.cdpMaxTotalBufferSize))}</span>
            <input
              type="number"
              min="1"
              className="input mono"
              value={cdpTotalMiB}
              onChange={e => {
                setCdpTotalMiB(e.target.value);
                setDirty(true);
              }}
            />
          </label>
        </div>
      </section>

      <section className="settings-card">
        <h3>Search &amp; Export</h3>
        <div className="settings-grid">
          <label className="settings-field">
            <span>Search max bytes per body (MiB) — {formatBytes(parsePositiveMiB(searchPerBodyMiB, draft.searchMaxBytesPerBody))}</span>
            <input
              type="number"
              step="0.25"
              min="0.1"
              className="input mono"
              value={searchPerBodyMiB}
              onChange={e => {
                setSearchPerBodyMiB(e.target.value);
                setDirty(true);
              }}
            />
          </label>

          <label className="settings-field">
            <span>Search max total bytes (MiB) — {formatBytes(parsePositiveMiB(searchTotalMiB, draft.searchMaxTotalBytes))}</span>
            <input
              type="number"
              step="1"
              min="1"
              className="input mono"
              value={searchTotalMiB}
              onChange={e => {
                setSearchTotalMiB(e.target.value);
                setDirty(true);
              }}
            />
          </label>

          <label className="settings-field settings-field-check">
            <input
              type="checkbox"
              checked={draft.redactExportsByDefault}
              onChange={e => {
                setDraft(prev => ({ ...prev, redactExportsByDefault: e.target.checked }));
                setDirty(true);
              }}
            />
            <span>Redact secrets in HAR/JSON exports by default</span>
          </label>
        </div>
      </section>
    </form>
  );
}
