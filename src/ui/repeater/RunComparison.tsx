import { useMemo } from 'react';
import type { RepeaterRun } from '../../shared/model';
import { useI18n } from '../i18n';
import { localizeComparisonLimits, localizeRunStatus, localizeTruncationNote } from '../i18n/repeaterHelpers';
import { formatBytes, formatTime } from '../lib/format';
import { DiffView } from './DiffView';
import { compareRuns, truncationNote } from './model';

export function RunComparisonView({ left, right }: { left: RepeaterRun; right: RepeaterRun }) {
  const { t, locale } = useI18n();
  const comparison = useMemo(() => compareRuns(left, right), [left, right]);

  const describe = (run: RepeaterRun): string => {
    const { label } = localizeRunStatus(run, t);
    return `${formatTime(run.createdAt)}, ${run.response ? `${run.response.status}` : label.toLowerCase()}`;
  };

  return (
    <div className="repeater-compare">
      <header className="repeater-section-head">
        <h3>{t('repeater.cmp.title')}</h3>
        <span className="muted">
          {t('repeater.cmp.runs', { left: describe(left), right: describe(right) })}
        </span>
      </header>
      {comparison.missingResponse && (
        <div className="repeater-banner repeater-banner-warn">
          {t('repeater.cmp.missing')}
        </div>
      )}
      {comparison.verdict === 'identical' && (
        <div className="repeater-banner repeater-banner-info" role="status">
          {t('repeater.cmp.identical')}
        </div>
      )}
      {comparison.verdict === 'different' && (
        <div className="repeater-banner repeater-banner-info" role="status">
          {t('repeater.cmp.different')}
        </div>
      )}
      {comparison.verdict === 'incomplete' && !comparison.missingResponse && (
        <div className="repeater-banner repeater-banner-warn" role="status">
          {t('repeater.cmp.incomplete', { limits: localizeComparisonLimits(comparison, locale) })}
        </div>
      )}
      {comparison.verdict !== 'incomplete' && comparison.truncatedRuns.length > 0 && (
        <div className="repeater-banner repeater-banner-warn">
          {localizeTruncationNote(comparison.truncatedRuns, locale, truncationNote(comparison.truncatedRuns))}
        </div>
      )}
      <section>
        <header className="repeater-section-head">
          <h3>{t('repeater.cmp.headTitle')}</h3>
        </header>
        <DiffView ops={comparison.head.ops} truncated={comparison.head.truncated} coarse={comparison.head.coarse} />
      </section>
      <section>
        <header className="repeater-section-head">
          <h3>{t('repeater.resp.body')}</h3>
        </header>
        {comparison.body.kind === 'none' && <p className="muted repeater-pad">{t('repeater.cmp.bodyNone')}</p>}
        {comparison.body.kind === 'unavailable' && (
          <p className="muted repeater-pad">
            {t('repeater.cmp.bodyUnavail')}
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
              {t('repeater.cmp.binarySizes', {
                sizeA: formatBytes(comparison.body.summary.sizeA),
                sizeB: formatBytes(comparison.body.summary.sizeB),
              })}
            </p>
            <ul>
              <li>{t('repeater.cmp.bytesChanged', { count: comparison.body.summary.changedBytes })}</li>
              <li>{t('repeater.cmp.bytesAdded', { count: comparison.body.summary.insertedBytes })}</li>
              <li>{t('repeater.cmp.bytesDeleted', { count: comparison.body.summary.deletedBytes })}</li>
            </ul>
            {(comparison.body.summary.truncated || comparison.body.summary.coarse) && (
              <div className="repeater-banner repeater-banner-warn">
                {t(comparison.body.summary.coarse ? 'repeater.cmp.binaryCoarse' : 'repeater.cmp.binaryCap')}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
