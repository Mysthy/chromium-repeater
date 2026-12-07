import { useEffect, useRef, useState } from 'react';
import type { MatchReplacePart, MatchReplacePhase, MatchReplaceRule } from '../../core/intercept/rules';
import { buildBundle, mergeMatchReplace, parseBundle, serializeBundle } from '../../core/rules/bundle';
import { useI18n, type MessageKey } from '../i18n';
import { downloadBlob } from '../lib/download';
import { unsafeRegexReason } from '../../core/regex-guard';
import { loadSettings, saveSettings, subscribeSettings } from '../lib/settings';

const PHASES: readonly MatchReplacePhase[] = ['request', 'response'];
const PARTS: readonly MatchReplacePart[] = ['method', 'url', 'header', 'body', 'status'];

function newId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `mr-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Match & Replace options for Intercept (§1B): a table of silent auto-rules persisted in Settings. Loads the
 * rules through the shared settings helpers and saves the whole list back, so it coexists with the main Settings
 * view (each save reads fresh storage and merges only its own field).
 */
export function MatchReplaceRules() {
  const { t } = useI18n();
  const [rules, setRules] = useState<MatchReplaceRule[]>([]);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const dirtyRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void loadSettings().then(s => { if (!dirtyRef.current) setRules(s.matchReplaceRules); });
    // Reflect external edits (e.g. another page) only while this editor has no unsaved changes.
    return subscribeSettings(s => { if (!dirtyRef.current) setRules(s.matchReplaceRules); });
  }, []);

  const mutate = (next: MatchReplaceRule[]) => { dirtyRef.current = true; setStatus(null); setRules(next); };
  const patch = (id: string, fields: Partial<MatchReplaceRule>) =>
    mutate(rules.map(r => (r.id === id ? { ...r, ...fields } : r)));
  const add = () => mutate([...rules, { id: newId(), enabled: true, phase: 'request', part: 'url', match: '', replace: '' }]);
  const remove = (id: string) => mutate(rules.filter(r => r.id !== id));

  // §12 — portable user-rules bundle: export the shown rules to a JSON file and import rules back (appended,
  // with ids de-duplicated by the core). Imported rules land unsaved, so the user still reviews and saves them.
  const exportRules = () => {
    const text = serializeBundle(buildBundle(rules, Date.now()));
    downloadBlob(new Blob([text], { type: 'application/json' }), 'chromium-repeater-rules.json');
    setStatus({ kind: 'ok', text: t('intercept.mr.exported', { count: rules.length }) });
  };
  const importRules = async (file: File) => {
    try {
      const parsed = parseBundle(await file.text());
      if (!parsed.ok) { setStatus({ kind: 'error', text: t('intercept.mr.importError', { error: parsed.error }) }); return; }
      // Imported rules always arrive switched off: someone else's url/body rules must be reviewed before they run.
      const incoming = parsed.bundle.matchReplace.map(r => ({ ...r, enabled: false }));
      mutate(mergeMatchReplace(rules, incoming, 'append'));
      setStatus({ kind: 'ok', text: t('intercept.mr.imported', { count: incoming.length }) });
    } catch (e) {
      setStatus({ kind: 'error', text: t('intercept.mr.importError', { error: e instanceof Error ? e.message : String(e) }) });
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      const { warning } = await saveSettings({ matchReplaceRules: rules });
      dirtyRef.current = false;
      setStatus(warning ? { kind: 'error', text: t('intercept.mr.saveError', { error: warning }) } : { kind: 'ok', text: t('intercept.mr.saved') });
    } catch (e) {
      setStatus({ kind: 'error', text: t('intercept.mr.saveError', { error: e instanceof Error ? e.message : String(e) }) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="intercept-block mr-block">
      <div className="mr-head">
        <h2 className="intercept-head">{t('intercept.mr.title')}</h2>
        <div className="mr-head-actions">
          <button type="button" className="btn btn-xs" onClick={add}>{t('intercept.mr.add')}</button>
          <button type="button" className="btn btn-xs" onClick={() => fileRef.current?.click()}>{t('intercept.mr.import')}</button>
          <button type="button" className="btn btn-xs" onClick={exportRules} disabled={rules.length === 0}>{t('intercept.mr.export')}</button>
          <button type="button" className="btn btn-xs btn-primary" onClick={() => void save()} disabled={saving}>{t('intercept.mr.save')}</button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={e => { const f = e.target.files?.[0]; if (f) void importRules(f); e.target.value = ''; }}
          />
        </div>
      </div>
      <p className="intercept-note">{t('intercept.mr.hint')}</p>
      {status && <p className={status.kind === 'error' ? 'intercept-error' : 'mr-ok'} role="status">{status.text}</p>}
      {rules.length === 0
        ? <p className="empty-note">{t('intercept.mr.empty')}</p>
        : (
          <table className="mr-table">
            <thead>
              <tr>
                <th>{t('intercept.mr.col.enabled')}</th>
                <th>{t('intercept.mr.col.phase')}</th>
                <th>{t('intercept.mr.col.part')}</th>
                <th>{t('intercept.mr.col.match')}</th>
                <th>{t('intercept.mr.col.replace')}</th>
                <th aria-label={t('intercept.mr.col.actions')} />
              </tr>
            </thead>
            <tbody>
              {rules.map(r => (
                <tr key={r.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={t('intercept.mr.enabledAria')}
                      checked={r.enabled}
                      onChange={e => patch(r.id, { enabled: e.target.checked })}
                    />
                  </td>
                  <td>
                    <select className="input" value={r.phase} onChange={e => patch(r.id, { phase: e.target.value as MatchReplacePhase })}>
                      {PHASES.map(p => <option key={p} value={p}>{t(`intercept.mr.phase.${p}` as MessageKey)}</option>)}
                    </select>
                  </td>
                  <td>
                    <select className="input" value={r.part} onChange={e => patch(r.id, { part: e.target.value as MatchReplacePart })}>
                      {PARTS.map(p => <option key={p} value={p}>{t(`intercept.mr.part.${p}` as MessageKey)}</option>)}
                    </select>
                  </td>
                  <td>
                    <input
                      className="input mono"
                      value={r.match}
                      placeholder={t('intercept.mr.matchPlaceholder')}
                      onChange={e => patch(r.id, { match: e.target.value })}
                    />
                    {r.match && unsafeRegexReason(r.match) && (
                      <p className="intercept-error" role="alert">{t('intercept.mr.unsafeRegex', { reason: unsafeRegexReason(r.match)! })}</p>
                    )}
                  </td>
                  <td>
                    <input
                      className="input mono"
                      value={r.replace}
                      placeholder={t('intercept.mr.replacePlaceholder')}
                      onChange={e => patch(r.id, { replace: e.target.value })}
                    />
                  </td>
                  <td>
                    <button type="button" className="btn btn-xs btn-danger" onClick={() => remove(r.id)}>{t('intercept.mr.remove')}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </section>
  );
}
