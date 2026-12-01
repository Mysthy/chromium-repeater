import type { Recording } from '../../shared/model';
import { useI18n } from '../i18n';
import { formatDateTime, formatDuration } from '../lib/format';

export interface RecordingsPanelProps {
  recordings: readonly Recording[];
  loading: boolean;
  onRefresh: () => void;
  onClose: () => void;
}

export function RecordingsPanel(props: RecordingsPanelProps) {
  const { recordings, loading, onRefresh, onClose } = props;
  const { t } = useI18n();
  const sorted = [...recordings].sort((a, b) => b.startedAt - a.startedAt);

  return (
    <section className="recordings-panel" aria-label={t('recordings.aria')}>
      <div className="recordings-panel-head">
        <div className="recordings-panel-title">
          <strong>{t('recordings.title')}</strong>
          <span className="muted">
            {t('recordings.subtitle', { count: sorted.length })}
          </span>
        </div>
        <div className="recordings-panel-actions">
          <button type="button" className="btn btn-sm" onClick={onRefresh} disabled={loading}>
            {loading ? t('common.refreshing') : t('common.refresh')}
          </button>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      </div>

      {sorted.length === 0 ? (
        <div className="recordings-empty">{t('recordings.empty')}</div>
      ) : (
        <div className="recordings-table-wrap">
          <table className="recordings-table mono">
            <thead>
              <tr>
                <th>{t('recordings.col.tab')}</th>
                <th>{t('recordings.col.source')}</th>
                <th>{t('recordings.col.started')}</th>
                <th>{t('recordings.col.ended')}</th>
                <th>{t('recordings.col.duration')}</th>
                <th>{t('recordings.col.endReason')}</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map(rec => (
                <tr key={rec.id}>
                  <td>{rec.tabId}</td>
                  <td>
                    <span className={`badge ${rec.source === 'cdp' ? 'badge-info' : 'badge-muted'}`}>
                      {rec.source === 'cdp' ? 'CDP' : 'webRequest'}
                    </span>
                  </td>
                  <td>{formatDateTime(rec.startedAt)}</td>
                  <td>{rec.endedAt !== undefined ? formatDateTime(rec.endedAt) : t('recordings.active')}</td>
                  <td>{formatDuration(rec.startedAt, rec.endedAt)}</td>
                  <td>{rec.endReason ?? (rec.endedAt === undefined ? t('recordings.recording') : '—')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
