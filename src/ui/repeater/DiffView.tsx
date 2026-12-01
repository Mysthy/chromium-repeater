import { useMemo } from 'react';
import type { LineDiffOp } from '../../core/diff';
import { useI18n } from '../i18n';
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
export function DiffView({ ops, truncated, coarse, context = 3, emptyText }: DiffViewProps) {
  const { t } = useI18n();
  const rows = useMemo(() => collapseDiff(ops, context), [ops, context]);
  const changed = ops.some(op => op.type !== 'equal');
  const shown = rows.length > MAX_RENDERED_ROWS ? rows.slice(0, MAX_RENDERED_ROWS) : rows;
  return (
    <div className="rdiff">
      {truncated && (
        <div className="repeater-banner repeater-banner-warn">
          {t('repeater.diff.truncated')}
        </div>
      )}
      {coarse && (
        <div className="repeater-banner repeater-banner-warn">
          {t('repeater.diff.coarse')}
        </div>
      )}
      {rows.length === 0 ? (
        <p className="muted repeater-pad">{emptyText ?? t('repeater.diff.empty')}</p>
      ) : (
        <>
          {!changed && <p className="muted repeater-pad">{t('repeater.diff.equal')}</p>}
          <div className="rdiff-body mono" role="region" aria-label={t('repeater.diff.aria')}>
            {shown.map((row, index) =>
              row.kind === 'gap' ? (
                <div key={index} className="rdiff-row rdiff-gap">
                  {t('repeater.diff.unchanged', {
                    count: row.hidden ?? 0,
                    unit: t(row.hidden === 1 ? 'repeater.diff.lineOne' : 'repeater.diff.lineMany'),
                  })}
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
              {t('repeater.diff.capped', { shown: MAX_RENDERED_ROWS, total: rows.length })}
            </p>
          )}
        </>
      )}
    </div>
  );
}
