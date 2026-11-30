import type { Recording } from '../../shared/model';
import { formatDateTime, formatDuration } from '../lib/format';

export interface RecordingsPanelProps {
  recordings: readonly Recording[];
  loading: boolean;
  onRefresh: () => void;
  onClose: () => void;
}

export function RecordingsPanel(props: RecordingsPanelProps) {
  const { recordings, loading, onRefresh, onClose } = props;
  const sorted = [...recordings].sort((a, b) => b.startedAt - a.startedAt);

  return (
    <section className="recordings-panel" aria-label="Capture recordings">
      <div className="recordings-panel-head">
        <div className="recordings-panel-title">
          <strong>Recordings</strong>
          <span className="muted">
            Intervals when capture was active ({sorted.length})
          </span>
        </div>
        <div className="recordings-panel-actions">
          <button type="button" className="btn btn-sm" onClick={onRefresh} disabled={loading}>
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      {sorted.length === 0 ? (
        <div className="recordings-empty">No recording sessions recorded yet.</div>
      ) : (
        <div className="recordings-table-wrap">
          <table className="recordings-table mono">
            <thead>
              <tr>
                <th>Tab</th>
                <th>Source</th>
                <th>Started</th>
                <th>Ended</th>
                <th>Duration</th>
                <th>End Reason</th>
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
                  <td>{rec.endedAt !== undefined ? formatDateTime(rec.endedAt) : 'Active'}</td>
                  <td>{formatDuration(rec.startedAt, rec.endedAt)}</td>
                  <td>{rec.endReason ?? (rec.endedAt === undefined ? 'recording' : '—')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
