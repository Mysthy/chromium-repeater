import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TabCaptureState } from '../../shared/messages';
import type { InterceptedRequest } from '../../shared/model';
import { useI18n } from '../i18n';
import { connectHistoryPort, sendMessage } from '../lib/runtime';
import { RequestEditor } from '../repeater/RequestEditor';
import '../styles/intercept.css';
import { interceptControl, useIntercept } from './useIntercept';

/** CDP-captured tabs, tracked here so the panel can arm intercept without leaving the view. */
function useCdpTabs(): number[] {
  const [tabs, setTabs] = useState<number[]>([]);
  const reload = useCallback(() => {
    void sendMessage('capture/state').then(res => {
      if (res.ok) setTabs(res.tabs.filter(t => t.mode === 'cdp').map((t: TabCaptureState) => t.tabId).sort((a, b) => a - b));
    }).catch(() => undefined);
  }, []);
  useEffect(() => {
    reload();
    return connectHistoryPort({ onMessage: m => { if (m.type === 'capture-state') reload(); }, onConnect: reload });
  }, [reload]);
  return tabs;
}

export function InterceptPanel() {
  const { t } = useI18n();
  const { tabs, pending } = useIntercept();
  const cdpTabs = useCdpTabs();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const editedRef = useRef(new Map<string, string>());
  const [, force] = useState(0);

  const enabledOf = useMemo(() => new Map(tabs.map(s => [s.tabId, s.enabled])), [tabs]);
  const selected = pending.find(r => r.id === selectedId) ?? null;

  // Keep the selection valid as the queue changes; default to the oldest paused request.
  useEffect(() => {
    if (pending.length === 0) { if (selectedId !== null) setSelectedId(null); return; }
    if (!pending.some(r => r.id === selectedId)) setSelectedId(pending[0].id);
  }, [pending, selectedId]);

  const armedTabs = useMemo(
    () => [...new Set([...cdpTabs, ...tabs.filter(s => s.enabled).map(s => s.tabId)])].sort((a, b) => a - b),
    [cdpTabs, tabs],
  );

  const run = useCallback((p: Promise<{ ok: boolean; error?: string }>) => {
    void p.then(res => setError(res.ok ? null : res.error ?? 'error')).catch(e => setError(String(e)));
  }, []);

  const forward = (r: InterceptedRequest) => {
    const edited = editedRef.current.get(r.id);
    const changed = edited !== undefined && edited !== r.raw;
    run(interceptControl.forward(r.tabId, r.id, changed ? edited : undefined));
    editedRef.current.delete(r.id);
  };
  const drop = (r: InterceptedRequest) => { run(interceptControl.drop(r.tabId, r.id)); editedRef.current.delete(r.id); };

  return (
    <div className="intercept-layout">
      <aside className="intercept-side">
        <section className="intercept-block">
          <h2 className="intercept-head">{t('intercept.tabs.title')}</h2>
          {armedTabs.length === 0
            ? <p className="empty-note">{t('intercept.tabs.empty')}</p>
            : armedTabs.map(tabId => {
                const on = enabledOf.get(tabId) === true;
                return (
                  <div key={tabId} className="intercept-tab-row">
                    <span className="mono">{t('intercept.tab', { tabId })}</span>
                    <span className={`badge ${on ? 'badge-danger' : 'badge-muted'}`}>{on ? t('intercept.armed') : t('intercept.off')}</span>
                    {on && <button type="button" className="btn btn-xs" onClick={() => run(interceptControl.forwardAll(tabId))}>{t('intercept.forwardAll')}</button>}
                    <button
                      type="button"
                      className={`btn btn-xs ${on ? 'btn-danger' : 'btn-primary'}`}
                      onClick={() => run(on ? interceptControl.disable(tabId) : interceptControl.enable(tabId))}
                    >
                      {on ? t('intercept.disarm') : t('intercept.arm')}
                    </button>
                  </div>
                );
              })}
          <p className="intercept-note">{t('intercept.note')}</p>
        </section>

        <section className="intercept-block intercept-queue">
          <h2 className="intercept-head">{t('intercept.queue.title', { count: pending.length })}</h2>
          {pending.length === 0
            ? <p className="empty-note">{t('intercept.queue.empty')}</p>
            : (
              <ul className="intercept-list">
                {pending.map(r => (
                  <li key={r.id}>
                    <button
                      type="button"
                      className={`intercept-item ${r.id === selectedId ? 'is-selected' : ''}`}
                      onClick={() => setSelectedId(r.id)}
                    >
                      <span className="intercept-item-method mono">{r.method}</span>
                      <span className="intercept-item-url mono truncate">{r.url}</span>
                      {editedRef.current.has(r.id) && <span className="badge badge-muted">{t('intercept.edited')}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
        </section>
      </aside>

      <main className="intercept-main">
        {selected ? (
          <>
            <div className="intercept-main-head">
              <span className="mono truncate">{t('intercept.editor.label', { method: selected.method, url: selected.url })}</span>
              <div className="intercept-actions">
                <button type="button" className="btn btn-primary" onClick={() => forward(selected)}>{t('intercept.forward')}</button>
                <button type="button" className="btn btn-danger" onClick={() => drop(selected)}>{t('intercept.drop')}</button>
              </div>
            </div>
            <RequestEditor
              key={selected.id}
              initialRaw={selected.raw}
              label={t('intercept.editor.aria')}
              onChange={raw => { editedRef.current.set(selected.id, raw); force(n => n + 1); }}
              onSubmit={() => forward(selected)}
            />
            {error && <p className="intercept-error" role="alert">{error}</p>}
          </>
        ) : (
          <p className="empty-note intercept-select-hint">{t('intercept.selectHint')}</p>
        )}
      </main>
    </div>
  );
}
