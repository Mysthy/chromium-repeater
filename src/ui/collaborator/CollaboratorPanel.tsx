import { useState } from 'react';
import type { OobKind } from '../../shared/collaborator';
import { useI18n } from '../i18n';
import { useCollaborator } from './useCollaborator';
import '../styles/collaborator.css';

function formatTime(ms: number): string {
  try { return new Date(ms).toLocaleString(); } catch { return String(ms); }
}

export function CollaboratorPanel() {
  const { t } = useI18n();
  const { state, error, clearError, generate, poll } = useCollaborator();
  const [copied, setCopied] = useState<string | null>(null);

  const onCopy = async (host: string) => {
    try {
      await navigator.clipboard?.writeText(host);
      setCopied(host);
      setTimeout(() => setCopied(prev => (prev === host ? null : prev)), 1500);
    } catch {
      // Clipboard unavailable; the host is visible for manual copy.
    }
  };

  return (
    <div className="collab">
      <header className="collab-head">
        <span className="collab-title">{t('collaborator.title')}</span>
        <p className="muted collab-sub">{t('collaborator.subtitle')}</p>
      </header>

      <div className="collab-banner" role="note">{t('collaborator.scaffoldBanner')}</div>

      <section className="collab-config" aria-label={t('collaborator.config')}>
        <div className="collab-config-row">
          <span className="muted collab-config-label">{t('collaborator.status')}</span>
          <span className={`collab-status ${state.configured ? 'is-configured' : 'is-offline'}`}>
            {state.configured ? t('collaborator.statusConfigured') : t('collaborator.statusOffline')}
          </span>
        </div>
        <div className="collab-config-row">
          <span className="muted collab-config-label">{t('collaborator.serverUrl')}</span>
          <span className="mono collab-config-value">{state.serverUrl || t('collaborator.serverUrlUnset')}</span>
        </div>
        <div className="collab-config-row">
          <span className="muted collab-config-label">{t('collaborator.baseDomain')}</span>
          <span className="mono collab-config-value">{state.baseDomain}</span>
        </div>
      </section>

      <div className="collab-actions">
        <button type="button" className="btn btn-sm btn-primary" onClick={() => void generate()}>
          {t('collaborator.generate')}
        </button>
        <button type="button" className="btn btn-sm" onClick={() => void poll()}>
          {t('collaborator.poll')}
        </button>
      </div>
      {error && <p className="collab-error" role="alert" onClick={clearError}>{error}</p>}

      <section className="collab-section">
        <h3 className="collab-section-title">{t('collaborator.payloads')}</h3>
        <p className="muted collab-hint">{t('collaborator.copyHint')}</p>
        {state.payloads.length === 0 ? (
          <p className="muted collab-empty">{t('collaborator.noPayloads')}</p>
        ) : (
          <ul className="collab-payloads">
            {state.payloads.map(p => (
              <li key={p.token} className="collab-payload">
                <span className="mono collab-payload-host">{p.host}</span>
                <button type="button" className="btn btn-xs" onClick={() => void onCopy(p.host)}>
                  {copied === p.host ? t('collaborator.copied') : t('collaborator.copy')}
                </button>
                <span className="muted collab-payload-time">{formatTime(p.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="collab-section">
        <h3 className="collab-section-title">{t('collaborator.interactions')}</h3>
        {state.interactions.length === 0 ? (
          <p className="muted collab-empty">{t('collaborator.noInteractions')}</p>
        ) : (
          <table className="collab-table">
            <thead>
              <tr>
                <th>{t('collaborator.interactionKind')}</th>
                <th>{t('collaborator.payloadHost')}</th>
                <th>{t('collaborator.interactionSource')}</th>
                <th>{t('collaborator.interactionTime')}</th>
              </tr>
            </thead>
            <tbody>
              {state.interactions.map(i => (
                <tr key={i.id}>
                  <td>{t(`collaborator.kind.${i.kind as OobKind}` as Parameters<typeof t>[0])}</td>
                  <td className="mono">{i.host}</td>
                  <td className="mono">{i.source ?? ''}</td>
                  <td className="muted">{formatTime(i.at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
