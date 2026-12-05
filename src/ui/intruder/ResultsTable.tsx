import { useState } from 'react';
import type { IntruderAttack, IntruderResult } from '../../shared/model';
import { formatHeaderBlock } from '../repeater/model';
import { useI18n } from '../i18n';
import { RESULT_RENDER_CAP } from './useIntruder';

const statusTone = (status: IntruderResult['status']): string =>
  status === 'completed' ? 'ok' : status === 'skipped' ? 'muted' : 'danger';

export interface ResultsTableProps {
  attack: IntruderAttack | null;
  results: IntruderResult[];
}

/** The result grid for one attack, with per-grep-rule columns and a preview of the selected row's response. */
export function ResultsTable({ attack, results }: ResultsTableProps) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  if (!attack) return <div className="empty-note">{t('intruder.results.none')}</div>;

  const shown = results.slice(0, RESULT_RENDER_CAP);
  const selected = results.find(r => r.id === selectedId) ?? null;
  const matchCols = attack.grepMatch;
  const extractCols = attack.grepExtract;

  return (
    <div className="intruder-results">
      <div className="intruder-results-scroll">
        <table className="intruder-table">
          <thead>
            <tr>
              <th>#</th>
              <th>{t('intruder.col.payload')}</th>
              <th>{t('intruder.col.status')}</th>
              <th>{t('intruder.col.code')}</th>
              <th>{t('intruder.col.length')}</th>
              <th>{t('intruder.col.time')}</th>
              {matchCols.map(c => <th key={c.id} title={c.pattern} className="intruder-col-grep">{c.pattern}</th>)}
              {extractCols.map(c => <th key={c.id} className="intruder-col-grep">{t('intruder.col.extract')}</th>)}
            </tr>
          </thead>
          <tbody>
            {shown.map(r => (
              <tr key={r.id} className={r.id === selectedId ? 'is-selected' : ''} onClick={() => setSelectedId(r.id)}>
                <td className="mono">{r.index}</td>
                <td className="mono intruder-cell-payload" title={r.payloads.join(' | ')}>{r.payloads.join(' | ')}</td>
                <td><span className={'badge badge-' + statusTone(r.status)}>{r.status}</span></td>
                <td className="mono">{r.httpStatus ?? ''}</td>
                <td className="mono">{r.length ?? ''}</td>
                <td className="mono">{r.timeMs ?? ''}</td>
                {matchCols.map(c => <td key={c.id} className="mono">{r.grepMatch?.[c.id] ? '✓' : ''}</td>)}
                {extractCols.map(c => <td key={c.id} className="mono intruder-cell-payload" title={r.grepExtract?.[c.id] ?? ''}>{r.grepExtract?.[c.id] ?? ''}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        {results.length > RESULT_RENDER_CAP && (
          <p className="empty-note">{t('intruder.results.capped', { shown: RESULT_RENDER_CAP, total: results.length })}</p>
        )}
      </div>

      {selected && (
        <div className="intruder-preview">
          <div className="intruder-preview-head mono">
            #{selected.index} · {selected.status}
            {selected.httpStatus !== undefined ? ' · ' + selected.httpStatus + ' ' + (selected.statusText ?? '') : ''}
          </div>
          {selected.error && <p className="intruder-error">{selected.error}</p>}
          {selected.preview && (
            <pre className="intruder-preview-body mono">
              {formatHeaderBlock(selected.preview.headers)}
              {'\n\n'}
              {selected.preview.bodyText}
              {selected.preview.bodyTruncated ? '\n\n' + t('intruder.preview.truncated') : ''}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
