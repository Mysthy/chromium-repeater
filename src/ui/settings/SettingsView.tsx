import { useEffect, useRef, useState, type FormEvent } from 'react';
import { DEFAULT_SETTINGS, mergeSettings, type LanguageSetting, type Settings } from '../../shared/settings';
import { useI18n } from '../i18n';
import { formatBytes } from '../lib/format';
import { saveSettings } from '../lib/settings';
import { hasEmptyScopeHost, ScopeEditor } from './ScopeEditor';

const MIB = 1024 * 1024;

const ALL_SETTINGS_KEYS: readonly (keyof Settings)[] = [
  'language',
  'scope',
  'bodiesOnlyInScope',
  'bodyMimeAllowlist',
  'maxBodyBytes',
  'bodyBudgetBytes',
  'maxConcurrentBodyReads',
  'maxExchanges',
  'maxBodyStoreBytes',
  'metadataRetentionDays',
  'cdpMaxResourceBufferSize',
  'cdpMaxTotalBufferSize',
  'searchMaxBytesPerBody',
  'searchMaxTotalBytes',
  'redactExportsByDefault',
  'collaborator',
  'rawTransportEnabled',
];

export interface SettingsViewProps {
  settings: Settings;
  settingsLoaded?: boolean;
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
  const { settings, settingsLoaded = true, onSaved } = props;
  const { t, locale } = useI18n();

  const [draft, setDraft] = useState<Settings>(() => mergeSettings(settings));
  const [mimeText, setMimeText] = useState(() => settings.bodyMimeAllowlist.join('\n'));
  const [maxBodyMiB, setMaxBodyMiB] = useState(() => bytesToMiBString(settings.maxBodyBytes));
  const [bodyBudgetMiB, setBodyBudgetMiB] = useState(() => bytesToMiBString(settings.bodyBudgetBytes));
  const [maxBodyStoreMiB, setMaxBodyStoreMiB] = useState(() => bytesToMiBString(settings.maxBodyStoreBytes));
  const [cdpResourceMiB, setCdpResourceMiB] = useState(() => bytesToMiBString(settings.cdpMaxResourceBufferSize));
  const [cdpTotalMiB, setCdpTotalMiB] = useState(() => bytesToMiBString(settings.cdpMaxTotalBufferSize));
  const [searchPerBodyMiB, setSearchPerBodyMiB] = useState(() => bytesToMiBString(settings.searchMaxBytesPerBody));
  const [searchTotalMiB, setSearchTotalMiB] = useState(() => bytesToMiBString(settings.searchMaxTotalBytes));

  const [dirtyFields, setDirtyFields] = useState<Set<keyof Settings>>(() => new Set());
  const dirtyFieldsRef = useRef<Set<keyof Settings>>(dirtyFields);
  dirtyFieldsRef.current = dirtyFields;
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);

  const markDirty = (key: keyof Settings) => {
    setDirtyFields(prev => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const syncFromSettings = (next: Settings, clearDirty = true) => {
    setDraft(mergeSettings(next));
    setMimeText(next.bodyMimeAllowlist.join('\n'));
    setMaxBodyMiB(bytesToMiBString(next.maxBodyBytes));
    setBodyBudgetMiB(bytesToMiBString(next.bodyBudgetBytes));
    setMaxBodyStoreMiB(bytesToMiBString(next.maxBodyStoreBytes));
    setCdpResourceMiB(bytesToMiBString(next.cdpMaxResourceBufferSize));
    setCdpTotalMiB(bytesToMiBString(next.cdpMaxTotalBufferSize));
    setSearchPerBodyMiB(bytesToMiBString(next.searchMaxBytesPerBody));
    setSearchTotalMiB(bytesToMiBString(next.searchMaxTotalBytes));
    if (clearDirty) {
      setDirtyFields(new Set());
    }
  };

  useEffect(() => {
    const dirty = dirtyFieldsRef.current;
    if (dirty.size === 0) {
      syncFromSettings(settings, false);
      return;
    }
    // Preserve unsaved edits for dirty fields while syncing non-dirty fields from external updates.
    setDraft(prev => {
      const merged = mergeSettings(settings);
      const next = { ...merged };
      for (const key of dirty) {
        (next as Record<string, unknown>)[key] = prev[key];
      }
      return next;
    });
    if (!dirty.has('bodyMimeAllowlist')) setMimeText(settings.bodyMimeAllowlist.join('\n'));
    if (!dirty.has('maxBodyBytes')) setMaxBodyMiB(bytesToMiBString(settings.maxBodyBytes));
    if (!dirty.has('bodyBudgetBytes')) setBodyBudgetMiB(bytesToMiBString(settings.bodyBudgetBytes));
    if (!dirty.has('maxBodyStoreBytes')) setMaxBodyStoreMiB(bytesToMiBString(settings.maxBodyStoreBytes));
    if (!dirty.has('cdpMaxResourceBufferSize')) setCdpResourceMiB(bytesToMiBString(settings.cdpMaxResourceBufferSize));
    if (!dirty.has('cdpMaxTotalBufferSize')) setCdpTotalMiB(bytesToMiBString(settings.cdpMaxTotalBufferSize));
    if (!dirty.has('searchMaxBytesPerBody')) setSearchPerBodyMiB(bytesToMiBString(settings.searchMaxBytesPerBody));
    if (!dirty.has('searchMaxTotalBytes')) setSearchTotalMiB(bytesToMiBString(settings.searchMaxTotalBytes));
  }, [settings]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!settingsLoaded || saving) return;

    if (dirtyFields.has('scope') && hasEmptyScopeHost(draft.scope)) {
      setStatusMessage({
        kind: 'error',
        text: t('settings.err.emptyHost'),
      });
      return;
    }

    setSaving(true);
    setStatusMessage(null);
    try {
      const mimeList = mimeText
        .split(/[\n,]/)
        .map(s => s.trim())
        .filter(Boolean);

      const resolvedDraft: Settings = {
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

      // Merge only edited fields onto fresh settings from storage so concurrent changes (e.g. popup scope edits) are preserved.
      const nextPartial: Partial<Settings> = {};
      for (const key of dirtyFields) {
        (nextPartial as Record<string, unknown>)[key] = resolvedDraft[key];
      }

      const { settings: saved, warning } = await saveSettings(nextPartial);
      syncFromSettings(saved, true);
      onSaved(saved);
      setStatusMessage(
        warning
          ? { kind: 'warn', text: t('settings.savedWarn', { warning }) }
          : { kind: 'ok', text: t('settings.saved') },
      );
    } catch (err) {
      setStatusMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : t('settings.err.save'),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = () => {
    syncFromSettings(mergeSettings(DEFAULT_SETTINGS), false);
    setDirtyFields(new Set(ALL_SETTINGS_KEYS));
    setStatusMessage({ kind: 'warn', text: t('settings.defaultsLoaded') });
  };

  return (
    <form className="settings-view" onSubmit={handleSubmit}>
      <div className="settings-header">
        <div>
          <h2>{t('settings.title')}</h2>
          <p className="muted">{t('settings.subtitle')}</p>
        </div>
        <div className="settings-header-actions">
          <button type="button" className="btn" onClick={handleResetDefaults} disabled={saving || !settingsLoaded}>
            {t('settings.resetDefaults')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving || !settingsLoaded}>
            {!settingsLoaded ? t('settings.loading') : saving ? t('settings.saving') : t('settings.save')}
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
        <h3>{t('settings.lang.title')}</h3>
        <div className="settings-grid">
          <label className="settings-field">
            <span>{t('settings.lang.label')}</span>
            <select
              className="input"
              value={draft.language}
              onChange={e => {
                const next = e.target.value as LanguageSetting;
                setDraft(prev => ({ ...prev, language: next }));
                markDirty('language');
              }}
            >
              <option value="auto">{t('settings.lang.auto', { resolved: locale.toUpperCase() })}</option>
              <option value="en">{t('settings.lang.en')}</option>
              <option value="ru">{t('settings.lang.ru')}</option>
            </select>
          </label>
        </div>
        <p className="muted settings-hint">{t('settings.lang.hint')}</p>
      </section>

      <section className="settings-card">
        <h3>{t('settings.scope.title')}</h3>
        <ScopeEditor
          scope={draft.scope}
          onChange={scope => {
            setDraft(prev => ({ ...prev, scope }));
            markDirty('scope');
          }}
        />
      </section>

      <section className="settings-card">
        <h3>{t('settings.bodies.title')}</h3>
        <div className="settings-grid">
          <label className="settings-field settings-field-check">
            <input
              type="checkbox"
              checked={draft.bodiesOnlyInScope}
              onChange={e => {
                setDraft(prev => ({ ...prev, bodiesOnlyInScope: e.target.checked }));
                markDirty('bodiesOnlyInScope');
              }}
            />
            <span>{t('settings.bodies.onlyInScope')}</span>
          </label>

          <label className="settings-field">
            <span>{t('settings.bodies.maxSize', { size: formatBytes(parsePositiveMiB(maxBodyMiB, draft.maxBodyBytes)) })}</span>
            <input
              type="number"
              step="any"
              min="0.1"
              className="input mono"
              value={maxBodyMiB}
              onChange={e => {
                setMaxBodyMiB(e.target.value);
                markDirty('maxBodyBytes');
              }}
            />
          </label>

          <label className="settings-field">
            <span>{t('settings.bodies.budget', { size: formatBytes(parsePositiveMiB(bodyBudgetMiB, draft.bodyBudgetBytes)) })}</span>
            <input
              type="number"
              step="1"
              min="1"
              className="input mono"
              value={bodyBudgetMiB}
              onChange={e => {
                setBodyBudgetMiB(e.target.value);
                markDirty('bodyBudgetBytes');
              }}
            />
          </label>

          <label className="settings-field">
            <span>{t('settings.bodies.concurrent')}</span>
            <input
              type="number"
              min="1"
              max="8"
              className="input mono"
              value={draft.maxConcurrentBodyReads}
              onChange={e => {
                setDraft(prev => ({
                  ...prev,
                  maxConcurrentBodyReads: parsePositiveInt(e.target.value, prev.maxConcurrentBodyReads),
                }));
                markDirty('maxConcurrentBodyReads');
              }}
            />
          </label>
        </div>

        <label className="settings-field settings-field-full">
          <span>{t('settings.bodies.mimeAllowlist')}</span>
          <textarea
            className="input mono mime-textarea"
            rows={5}
            value={mimeText}
            onChange={e => {
              setMimeText(e.target.value);
              markDirty('bodyMimeAllowlist');
            }}
          />
        </label>
      </section>

      <section className="settings-card">
        <h3>{t('settings.storage.title')}</h3>
        <div className="settings-grid">
          <label className="settings-field">
            <span>{t('settings.storage.maxExchanges')}</span>
            <input
              type="number"
              min="100"
              step="1"
              className="input mono"
              value={draft.maxExchanges}
              onChange={e => {
                setDraft(prev => ({
                  ...prev,
                  maxExchanges: parsePositiveInt(e.target.value, prev.maxExchanges),
                }));
                markDirty('maxExchanges');
              }}
            />
          </label>

          <label className="settings-field">
            <span>{t('settings.storage.maxBodyStore', { size: formatBytes(parsePositiveMiB(maxBodyStoreMiB, draft.maxBodyStoreBytes)) })}</span>
            <input
              type="number"
              min="1"
              step="any"
              className="input mono"
              value={maxBodyStoreMiB}
              onChange={e => {
                setMaxBodyStoreMiB(e.target.value);
                markDirty('maxBodyStoreBytes');
              }}
            />
          </label>

          <label className="settings-field">
            <span>{t('settings.storage.retentionDays')}</span>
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
                markDirty('metadataRetentionDays');
              }}
            />
          </label>

          <label className="settings-field">
            <span>{t('settings.storage.cdpResource', { size: formatBytes(parsePositiveMiB(cdpResourceMiB, draft.cdpMaxResourceBufferSize)) })}</span>
            <input
              type="number"
              min="1"
              className="input mono"
              value={cdpResourceMiB}
              onChange={e => {
                setCdpResourceMiB(e.target.value);
                markDirty('cdpMaxResourceBufferSize');
              }}
            />
          </label>

          <label className="settings-field">
            <span>{t('settings.storage.cdpTotal', { size: formatBytes(parsePositiveMiB(cdpTotalMiB, draft.cdpMaxTotalBufferSize)) })}</span>
            <input
              type="number"
              min="1"
              className="input mono"
              value={cdpTotalMiB}
              onChange={e => {
                setCdpTotalMiB(e.target.value);
                markDirty('cdpMaxTotalBufferSize');
              }}
            />
          </label>
        </div>
      </section>

      <section className="settings-card">
        <h3>{t('settings.searchExport.title')}</h3>
        <div className="settings-grid">
          <label className="settings-field">
            <span>{t('settings.searchExport.perBody', { size: formatBytes(parsePositiveMiB(searchPerBodyMiB, draft.searchMaxBytesPerBody)) })}</span>
            <input
              type="number"
              step="any"
              min="0.1"
              className="input mono"
              value={searchPerBodyMiB}
              onChange={e => {
                setSearchPerBodyMiB(e.target.value);
                markDirty('searchMaxBytesPerBody');
              }}
            />
          </label>

          <label className="settings-field">
            <span>{t('settings.searchExport.total', { size: formatBytes(parsePositiveMiB(searchTotalMiB, draft.searchMaxTotalBytes)) })}</span>
            <input
              type="number"
              step="1"
              min="1"
              className="input mono"
              value={searchTotalMiB}
              onChange={e => {
                setSearchTotalMiB(e.target.value);
                markDirty('searchMaxTotalBytes');
              }}
            />
          </label>

          <label className="settings-field settings-field-check">
            <input
              type="checkbox"
              checked={draft.redactExportsByDefault}
              onChange={e => {
                setDraft(prev => ({ ...prev, redactExportsByDefault: e.target.checked }));
                markDirty('redactExportsByDefault');
              }}
            />
            <span>{t('settings.searchExport.redactDefault')}</span>
          </label>
        </div>
      </section>

      <section className="settings-card">
        <h3>{t('settings.collab.title')}</h3>
        <p className="muted settings-hint">{t('settings.collab.hint')}</p>
        <div className="settings-grid">
          <label className="settings-field">
            <span>{t('settings.collab.serverUrl')}</span>
            <input
              type="text"
              inputMode="url"
              className="input mono"
              placeholder={t('settings.collab.serverUrlPlaceholder')}
              value={draft.collaborator.serverUrl ?? ''}
              onChange={e => {
                const serverUrl = e.target.value;
                setDraft(prev => ({ ...prev, collaborator: { ...prev.collaborator, serverUrl } }));
                markDirty('collaborator');
              }}
            />
          </label>

          <label className="settings-field">
            <span>{t('settings.collab.baseDomain')}</span>
            <input
              type="text"
              className="input mono"
              placeholder={t('settings.collab.baseDomainPlaceholder')}
              value={draft.collaborator.baseDomain ?? ''}
              onChange={e => {
                const baseDomain = e.target.value;
                setDraft(prev => ({ ...prev, collaborator: { ...prev.collaborator, baseDomain } }));
                markDirty('collaborator');
              }}
            />
          </label>
        </div>
      </section>

      <section className="settings-card">
        <h3>{t('settings.experimental.title')}</h3>
        <div className="settings-grid">
          <label className="settings-field settings-field-check">
            <input
              type="checkbox"
              checked={draft.rawTransportEnabled}
              onChange={e => {
                setDraft(prev => ({ ...prev, rawTransportEnabled: e.target.checked }));
                markDirty('rawTransportEnabled');
              }}
            />
            <span>{t('settings.rawtransport.enable')}</span>
          </label>
        </div>
        <p className="muted settings-hint">{t('settings.rawtransport.hint')}</p>
      </section>
    </form>
  );
}
