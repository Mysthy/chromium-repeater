import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { WsFrameKind } from '../../core/wsrepeater/frame';
import { useI18n } from '../i18n';
import { formatBytes } from '../lib/format';
import { useWsRepeater } from './useWsRepeater';
import '../styles/wsrepeater.css';

export function WsRepeaterPanel() {
  const { t } = useI18n();
  const { sessions, error, clearError, open, send, close } = useWsRepeater();
  const [url, setUrl] = useState('wss://');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [kind, setKind] = useState<WsFrameKind>('text');
  const [draft, setDraft] = useState('');

  const active = useMemo(
    () => sessions.find(s => s.id === activeId) ?? sessions[sessions.length - 1] ?? null,
    [sessions, activeId],
  );
  useEffect(() => {
    if ((!activeId || !sessions.some(s => s.id === activeId)) && sessions.length) {
      setActiveId(sessions[sessions.length - 1].id);
    }
  }, [sessions, activeId]);

  const onConnect = async (event: FormEvent) => {
    event.preventDefault();
    const id = await open(url.trim());
    if (id) setActiveId(id);
  };
  const onSend = async (event: FormEvent) => {
    event.preventDefault();
    if (!active) return;
    if (await send(active.id, kind, draft)) setDraft('');
  };

  return (
    <div className="wsrep">
      <header className="wsrep-head">
        <span className="wsrep-title">{t('wsrepeater.title')}</span>
        <p className="muted wsrep-sub">{t('wsrepeater.subtitle')}</p>
      </header>

      <form className="wsrep-connect" onSubmit={onConnect}>
        <input
          className="input mono wsrep-url" value={url} spellCheck={false}
          aria-label={t('wsrepeater.url')} placeholder="wss://host.example/socket"
          onChange={e => { clearError(); setUrl(e.target.value); }}
        />
        <button type="submit" className="btn btn-sm btn-primary" disabled={!url.trim()}>{t('wsrepeater.connect')}</button>
      </form>
      {error && <p className="wsrep-error" role="alert">{error}</p>}

      <div className="wsrep-body">
        <ul className="wsrep-sessions" aria-label={t('wsrepeater.sessions')}>
          {sessions.length === 0 && <li className="muted wsrep-empty">{t('wsrepeater.noSessions')}</li>}
          {sessions.map(s => (
            <li key={s.id}>
              <button
                type="button"
                className={`wsrep-session ${active?.id === s.id ? 'is-active' : ''}`}
                onClick={() => setActiveId(s.id)}
              >
                <span className={`wsrep-dot wsrep-${s.status}`} aria-hidden="true" />
                <span className="mono wsrep-session-url">{s.url}</span>
                <span className="muted wsrep-session-status">{t(`wsrepeater.status.${s.status}` as Parameters<typeof t>[0])}</span>
              </button>
            </li>
          ))}
        </ul>

        <section className="wsrep-detail">
          {active ? (
            <>
              <div className="wsrep-detail-head">
                <span className={`wsrep-dot wsrep-${active.status}`} aria-hidden="true" />
                <span className="mono wsrep-detail-url">{active.url}</span>
                <span className="muted">{t(`wsrepeater.status.${active.status}` as Parameters<typeof t>[0])}</span>
                {(active.status === 'open' || active.status === 'connecting') && (
                  <button type="button" className="btn btn-xs btn-danger" onClick={() => void close(active.id)}>
                    {t('wsrepeater.disconnect')}
                  </button>
                )}
              </div>

              <ol className="wsrep-log" aria-label={t('wsrepeater.frames')}>
                {active.frames.length === 0 && <li className="muted wsrep-empty">{t('wsrepeater.noFrames')}</li>}
                {active.frames.map(f => (
                  <li key={f.seq} className={`wsrep-frame wsrep-${f.direction}`}>
                    <span className="wsrep-arrow" aria-hidden="true">{f.direction === 'sent' ? '▲' : '▼'}</span>
                    <span className="wsrep-badge">{t(`wsrepeater.kind.${f.kind}` as Parameters<typeof t>[0])}</span>
                    <span className="mono wsrep-frame-text">{f.preview}</span>
                    <span className="muted wsrep-frame-size">{formatBytes(f.size)}</span>
                  </li>
                ))}
              </ol>

              <form className="wsrep-compose" onSubmit={onSend}>
                <div className="wsrep-kind" role="group" aria-label={t('wsrepeater.frameKind')}>
                  {(['text', 'binary'] as const).map(k => (
                    <button
                      key={k} type="button"
                      className={`btn btn-xs ${kind === k ? 'btn-primary' : ''}`}
                      aria-pressed={kind === k}
                      onClick={() => setKind(k)}
                    >
                      {t(`wsrepeater.kind.${k}` as Parameters<typeof t>[0])}
                    </button>
                  ))}
                </div>
                <textarea
                  className="input mono wsrep-draft" rows={3} spellCheck={false}
                  aria-label={t('wsrepeater.payload')}
                  placeholder={kind === 'binary' ? t('wsrepeater.hexPlaceholder') : t('wsrepeater.textPlaceholder')}
                  value={draft} onChange={e => setDraft(e.target.value)}
                />
                <button type="submit" className="btn btn-sm btn-primary" disabled={active.status !== 'open'}>
                  {t('wsrepeater.send')}
                </button>
              </form>
            </>
          ) : (
            <p className="muted wsrep-placeholder">{t('wsrepeater.selectHint')}</p>
          )}
        </section>
      </div>
    </div>
  );
}
