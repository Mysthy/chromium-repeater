import { useMemo } from 'react';
import type { LineDiffOp } from '../../core/diff';
import { collapseDiff } from './model';

const MAX_RENDERED_ROWS = 3000;
const SIGN = { equal: ' ', insert: '+', delete: '-' } as const;

export interface DiffViewProps {
  ops: readonly LineDiffOp[];
  truncated: boolean;
  coarse: boolean;
  /** Unchanged lines kept around each change; use a large value to show everything. */
  context?: number;
  emptyText?: string;
}

/** Line diff rendered as text nodes only (never HTML), so response content cannot inject markup. */
export function DiffView({ ops, truncated, coarse, context = 3, emptyText = 'Nothing to compare.' }: DiffViewProps) {
  const rows = useMemo(() => collapseDiff(ops, context), [ops, context]);
  const changed = ops.some(op => op.type !== 'equal');
  const shown = rows.length > MAX_RENDERED_ROWS ? rows.slice(0, MAX_RENDERED_ROWS) : rows;
  return (
    <div className="rdiff">
      {truncated && (
        <div className="repeater-banner repeater-banner-warn">
          Very long input: only the first lines were compared.
        </div>
      )}
      {coarse && (
        <div className="repeater-banner repeater-banner-warn">
          The comparison was too large to align exactly. Some changed blocks are shown as a whole deletion and insertion.
        </div>
      )}
      {rows.length === 0 ? (
        <p className="muted repeater-pad">{emptyText}</p>
      ) : (
        <>
          {!changed && <p className="muted repeater-pad">No differences.</p>}
          <div className="rdiff-body mono" role="region" aria-label="Differences">
            {shown.map((row, index) =>
              row.kind === 'gap' ? (
                <div key={index} className="rdiff-row rdiff-gap">
                  {row.hidden} unchanged {row.hidden === 1 ? 'line' : 'lines'}
                </div>
              ) : (
                <div key={index} className={`rdiff-row rdiff-${row.kind}`}>
                  <span className="rdiff-no">{row.a ?? ''}</span>
                  <span className="rdiff-no">{row.b ?? ''}</span>
                  <span className="rdiff-sign" aria-label={row.kind}>{SIGN[row.kind]}</span>
                  <span className="rdiff-text">{row.text || ' '}</span>
                </div>
              ),
            )}
          </div>
          {rows.length > MAX_RENDERED_ROWS && (
            <p className="muted repeater-pad">
              Showing the first {MAX_RENDERED_ROWS} of {rows.length} rows.
            </p>
          )}
        </>
      )}
    </div>
  );
}
