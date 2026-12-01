import { useMemo } from 'react';
import type { RepeaterRun } from '../../shared/model';
import { formatBytes, formatTime } from '../lib/format';
import { DiffView } from './DiffView';
import { compareRuns, runStatusLabel, truncationNote } from './model';

function describe(run: RepeaterRun): string {
  const { label } = runStatusLabel(run);
  return `${formatTime(run.createdAt)}, ${run.response ? `${run.response.status}` : label.toLowerCase()}`;
}

export function RunComparisonView({ left, right }: { left: RepeaterRun; right: RepeaterRun }) {
  const comparison = useMemo(() => compareRuns(left, right), [left, right]);
  return (
    <div className="repeater-compare">
      <header className="repeater-section-head">
        <h3>Response comparison</h3>
        <span className="muted">
          Older run ({describe(left)}) against newer run ({describe(right)})
        </span>
      </header>
      {comparison.missingResponse && (
        <div className="repeater-banner repeater-banner-warn">
          Nothing to compare: one of these runs has no response.
        </div>
      )}
      {comparison.verdict === 'identical' && (
        <div className="repeater-banner repeater-banner-info" role="status">
          Identical: the status line, the headers and every body byte match.
        </div>
      )}
      {comparison.verdict === 'different' && (
        <div className="repeater-banner repeater-banner-info" role="status">
          The responses differ.
        </div>
      )}
      {comparison.verdict === 'incomplete' && !comparison.missingResponse && (
        <div className="repeater-banner repeater-banner-warn" role="status">
          Identical in the compared part. {comparison.limits.join(' ')}
        </div>
      )}
      {comparison.verdict !== 'incomplete' && comparison.truncatedRuns.length > 0 && (
        <div className="repeater-banner repeater-banner-warn">{truncationNote(comparison.truncatedRuns)}</div>
      )}
      <section>
        <header className="repeater-section-head">
          <h3>Status line and headers</h3>
        </header>
        <DiffView ops={comparison.head.ops} truncated={comparison.head.truncated} coarse={comparison.head.coarse} />
      </section>
      <section>
        <header className="repeater-section-head">
          <h3>Body</h3>
        </header>
        {comparison.body.kind === 'none' && <p className="muted repeater-pad">Neither response has a body.</p>}
        {comparison.body.kind === 'unavailable' && (
          <p className="muted repeater-pad">
            The body of at least one of these runs is not available (for example a redirect, or a body that could not
            be read), so the bodies are not compared.
          </p>
        )}
        {comparison.body.kind === 'text' && (
          <DiffView
            ops={comparison.body.diff.ops}
            truncated={comparison.body.diff.truncated}
            coarse={comparison.body.diff.coarse}
          />
        )}
        {comparison.body.kind === 'binary' && (
          <div className="repeater-binary-diff">
            <p>
              Binary bodies are compared byte by byte: {formatBytes(comparison.body.summary.sizeA)} against{' '}
              {formatBytes(comparison.body.summary.sizeB)}.
            </p>
            <ul>
              <li>{comparison.body.summary.changedBytes} bytes changed</li>
              <li>{comparison.body.summary.insertedBytes} bytes added in the newer run</li>
              <li>{comparison.body.summary.deletedBytes} bytes missing from the newer run</li>
            </ul>
            {(comparison.body.summary.truncated || comparison.body.summary.coarse) && (
              <div className="repeater-banner repeater-banner-warn">
                {comparison.body.summary.coarse
                  ? 'The comparison was too large to align exactly; counts are approximate.'
                  : 'Only the first megabyte of each body was compared.'}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
