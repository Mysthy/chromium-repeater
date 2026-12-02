import { useEffect, useState } from 'react';
import { useI18n, type MessageKey } from '../i18n';
import { localizeBodyState, localizeHeaderProvenance } from '../i18n/historyHelpers';
import { formatDateTime } from '../lib/format';
import { DiffView } from '../repeater/DiffView';
import type { ResponseComparisonMessage } from './responseComparison';

interface Props {
  leftId: string;
  rightId: string;
  onClose: () => void;
}

export function HistoryComparison({ leftId, rightId, onClose }: Props) {
  const { t } = useI18n();
  const [result, setResult] = useState<ResponseComparisonMessage>();
  useEffect(() => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./responseComparison.worker.ts', import.meta.url), { type: 'module' });
    } catch (error) {
      console.error('[history-compare] worker initialization failed', error);
      setResult({ type: 'error', reason: 'init-failed' });
      return;
    }
    const stop = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };
    const timeout = window.setTimeout(() => {
      console.error('[history-compare] comparison timed out after 8000ms');
      stop();
      setResult({ type: 'error', reason: 'timeout' });
    }, 8000);
    worker.onmessage = (event: MessageEvent<ResponseComparisonMessage>) => {
      window.clearTimeout(timeout);
      stop();
      setResult(event.data);
    };
    worker.onerror = event => {
      console.error('[history-compare] worker error', event.message || event);
      window.clearTimeout(timeout);
      stop();
      setResult({ type: 'error', reason: 'worker-error' });
    };
    worker.postMessage([leftId, rightId]);
    return () => {
      window.clearTimeout(timeout);
      stop();
    };
  }, [leftId, rightId]);

  const comparison = result?.type === 'ready' ? result.result : undefined;
  return (
    <section className="history-compare" aria-label={t('history.compare.title')}>
      <header className="repeater-section-head">
        <h3>{t('history.compare.title')}</h3>
        <button type="button" className="btn btn-sm" onClick={onClose}>{t('common.close')}</button>
      </header>
      {!result && <p className="repeater-pad" role="status">{t('history.compare.loading')}</p>}
      {result?.type === 'missing' && <p className="repeater-pad" role="status">{t('history.compare.missing')}</p>}
      {result?.type === 'error' && <p className="repeater-pad" role="alert">{t('history.compare.error')}</p>}
      {comparison && (
        <>
          <div className="history-compare-sides">
            {([['left', comparison.left], ['right', comparison.right]] as const).map(([side, response]) => (
              <div key={side}>
                <strong>{t(`history.compare.${side}`)}</strong>
                <div>{response.host} · {formatDateTime(response.startedAt)} · {t('history.compare.tab', { id: response.tabId })}</div>
                <div>{t('history.compare.httpStatus', { status: response.status ?? '—' })}
                  {response.wireStatus !== undefined && response.wireStatus !== response.status && ` (${response.wireStatus})`}
                </div>
                <div>{localizeHeaderProvenance(response.headersSource ?? 'none', t)}</div>
                <div>{localizeBodyState(response.bodyInfo, t)}</div>
              </div>
            ))}
          </div>
          <ComparisonSection title="history.compare.status" verdict={comparison.status} />
          <ComparisonSection title="history.compare.headers" verdict={comparison.headers.verdict}>
            {!comparison.headers.sameSource &&
              <p className="muted repeater-pad">{t('history.compare.sourcesDiffer')}</p>}
            {comparison.headers.diff && comparison.headers.verdict === 'different' && (
              <>
                <p className="muted repeater-pad">{t('history.compare.headersMasked')}</p>
                <DiffView {...comparison.headers.diff} />
              </>
            )}
          </ComparisonSection>
          <ComparisonSection title="history.compare.body" verdict={comparison.body.verdict}>
            {comparison.body.truncated && <p className="muted repeater-pad">{t('history.compare.truncated')}</p>}
            {comparison.body.diff
              ? <DiffView {...comparison.body.diff} />
              : comparison.body.verdict === 'different' &&
                <p className="muted repeater-pad">{t('history.compare.bodySummary')}</p>}
          </ComparisonSection>
        </>
      )}
    </section>
  );
}

function ComparisonSection({ title, verdict, children }: {
  title: MessageKey;
  verdict: 'equal' | 'different' | 'incomplete';
  children?: React.ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section>
      <header className="repeater-section-head">
        <h4>{t(title)}</h4>
        <span className="badge badge-info">{t(`history.compare.${verdict}`)}</span>
      </header>
      {children}
    </section>
  );
}
