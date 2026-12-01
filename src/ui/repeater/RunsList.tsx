import type { RepeaterRun } from '../../shared/model';
import { formatBytes, formatDuration, formatTime } from '../lib/format';
import { StatusBadge } from './ResponseView';

export interface RunsListProps {
  runs: readonly RepeaterRun[];
  viewId: string | null;
  compareIds: readonly string[];
  onView: (id: string) => void;
  onToggleCompare: (id: string) => void;
}

function runSummary(run: RepeaterRun): string {
  if (run.response) return `${run.response.status}`;
  return '—';
}

export function RunsList({ runs, viewId, compareIds, onView, onToggleCompare }: RunsListProps) {
  if (runs.length === 0) {
    return (
      <p className="muted repeater-pad">
        No runs yet. Press Send to run this request once; it is never sent again automatically.
      </p>
    );
  }
  return (
    <ul className="repeater-runs" aria-label="Runs of this tab">
      {runs.map(run => {
        const selected = compareIds.includes(run.id);
        const size = run.response?.body?.length;
        return (
          <li key={run.id} className={`repeater-run ${viewId === run.id ? 'is-active' : ''}`}>
            <label className="repeater-run-check" title="Select two runs to compare their responses">
              <input
                type="checkbox"
                checked={selected}
                aria-label={`Compare run from ${formatTime(run.createdAt)}`}
                onChange={() => onToggleCompare(run.id)}
              />
            </label>
            <button type="button" className="repeater-run-main" onClick={() => onView(run.id)} aria-current={viewId === run.id}>
              <span className="mono muted">{formatTime(run.createdAt)}</span>
              <StatusBadge run={run} />
              <span className="mono repeater-run-code">{runSummary(run)}</span>
              <span className="mono truncate repeater-run-url" title={run.url}>{run.method} {run.url}</span>
              <span className="muted repeater-run-size">
                {size !== undefined ? formatBytes(size) : ''}
                {run.startedAt !== undefined && run.endedAt !== undefined ? ` ${formatDuration(run.startedAt, run.endedAt)}` : ''}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
