import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TabCaptureState } from '../../shared/messages';
import type { InterceptedRequest } from '../../shared/model';
import { useI18n } from '../i18n';
import { connectHistoryPort, sendMessage } from '../lib/runtime';
import { RequestEditor } from '../repeater/RequestEditor';
import '../styles/intercept.css';
import { MatchReplaceRules } from './MatchReplaceRules';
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
  // Response pauses carry only the head until opened; the body is fetched lazily and the full raw cached here.
  const [respRaw, setRespRaw] = useState<{ id: string; raw: string; ok: boolean; error?: string } | null>(null);
  const [loadingBody, setLoadingBody] = useState(false);

  const enabledOf = useMemo(() => new Map(tabs.map(s => [s.tabId, s.enabled])), [tabs]);
  const selected = pending.find(r => r.id === selectedId) ?? null;

  // Keep the selection valid as the queue changes; default to the oldest paused request.
  useEffect(() => {
    if (pending.length === 0) { if (selectedId !== null) setSelectedId(null); return; }
    if (!pending.some(r => r.id === selectedId)) setSelectedId(pending[0].id);
  }, [pending, selectedId]);

  // Fetch the body of a selected response pause so the editor can show the full message.
  useEffect(() => {
    const sel = pending.find(r => r.id === selectedId) ?? null;
    if (!sel || sel.phase !== 'response' || respRaw?.id === sel.id) return;
    let cancelled = false;
    setLoadingBody(true);
    void interceptControl.responseBody(sel.tabId, sel.id)
      .then(res => {
        if (cancelled) return;
        setRespRaw(res.ok ? { id: sel.id, raw: res.raw, ok: true } : { id: sel.id, raw: sel.raw, ok: false, error: res.error });
        setLoadingBody(false);
      })
      .catch(e => { if (!cancelled) { setRespRaw({ id: sel.id, raw: sel.raw, ok: false, error: String(e) }); setLoadingBody(false); } });
    return () => { cancelled = true; };
  }, [selectedId, pending, respRaw]);

  const armedTabs = useMemo(
    () => [...new Set([...cdpTabs, ...tabs.filter(s => s.enabled).map(s => s.tabId)])].sort((a, b) => a - b),
    [cdpTabs, tabs],
  );

  const run = useCallback((p: Promise<{ ok: boolean; error?: string }>) => {
    void p.then(res => setError(res.ok ? null : res.error ?? 'error')).catch(e => setError(String(e)));
  }, []);

  const forward = (r: InterceptedRequest) => {
    const base = r.phase === 'response' && respRaw?.id === r.id ? respRaw.raw : r.raw;
    const edited = editedRef.current.get(r.id);
    const changed = edited !== undefined && edited !== base;
    if (r.phase === 'response' && changed && !(respRaw?.id === r.id && respRaw.ok)) {
      // Without the full body an edited response would be fulfilled with an empty one.
      setError(t('intercept.bodyNotEditable'));
      return;
    }
    run(interceptControl.forward(r.tabId, r.id, changed ? edited : undefined));
    editedRef.current.delete(r.id);
  };
  const drop = (r: InterceptedRequest) => { run(interceptControl.drop(r.tabId, r.id)); editedRef.current.delete(r.id); };

  const isResponse = selected?.phase === 'response';
  const bodyLoaded = isResponse && respRaw?.id === selected?.id;
  const editorRaw = bodyLoaded ? respRaw!.raw : selected?.raw ?? '';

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
                      <span className={`badge ${r.phase === 'response' ? 'badge-info' : 'badge-muted'}`}>
                        {r.phase === 'response' ? t('intercept.phase.response') : t('intercept.phase.request')}
                      </span>
                      {r.phase === 'response'
                        ? <span className="intercept-item-method mono">{r.status ?? ''}</span>
                        : <span className="intercept-item-method mono">{r.method}</span>}
                      <span className="intercept-item-url mono truncate">{r.url}</span>
                      {editedRef.current.has(r.id) && <span className="badge badge-muted">{t('intercept.edited')}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
        </section>

        <MatchReplaceRules />
      </aside>

      <main className="intercept-main">
        {selected ? (
          <>
            <div className="intercept-main-head">
              <span className="mono truncate">
                {isResponse
                  ? t('intercept.editor.responseLabel', { status: selected.status ?? '', url: selected.url })
                  : t('intercept.editor.label', { method: selected.method, url: selected.url })}
              </span>
              <div className="intercept-actions">
                <button type="button" className="btn btn-primary" disabled={isResponse && !bodyLoaded} onClick={() => forward(selected)}>{t('intercept.forward')}</button>
                <button type="button" className="btn btn-danger" onClick={() => drop(selected)}>{t('intercept.drop')}</button>
              </div>
            </div>
            {isResponse && loadingBody && !bodyLoaded && <p className="intercept-note">{t('intercept.loadingBody')}</p>}
            {isResponse && bodyLoaded && !respRaw!.ok && <p className="intercept-note">{respRaw!.error ?? t('intercept.bodyNotEditable')}</p>}
            <RequestEditor
              key={`${selected.id}:${bodyLoaded ? 'body' : 'head'}`}
              initialRaw={editorRaw}
              label={isResponse ? t('intercept.editor.responseAria') : t('intercept.editor.aria')}
              onChange={raw => { editedRef.current.set(selected.id, raw); force(n => n + 1); }}
              onSubmit={() => { if (!isResponse || bodyLoaded) forward(selected); }}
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
