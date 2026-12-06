import { useMemo, useState } from 'react';
import { utf8Encode } from '../../core/bytes';
import { diffLines } from '../../core/diff';
import { DiffView } from '../repeater/DiffView';
import { useI18n, type MessageKey } from '../i18n';
import { byteDiffStats } from './model';
import '../styles/comparer.css';

type Mode = 'line' | 'byte';

// Buffers are arbitrary text, so unchanged stretches are kept in full rather than collapsed to a few lines.
const FULL_CONTEXT = 100_000;

export function ComparerPanel() {
  const { t } = useI18n();
  const [textA, setTextA] = useState('');
  const [textB, setTextB] = useState('');
  const [mode, setMode] = useState<Mode>('line');

  const bytesA = useMemo(() => utf8Encode(textA), [textA]);
  const bytesB = useMemo(() => utf8Encode(textB), [textB]);
  const lineDiff = useMemo(() => (mode === 'line' ? diffLines(textA, textB) : null), [mode, textA, textB]);
  const byteStats = useMemo(() => (mode === 'byte' ? byteDiffStats(bytesA, bytesB) : null), [mode, bytesA, bytesB]);

  const swap = () => { setTextA(textB); setTextB(textA); };
  const clear = () => { setTextA(''); setTextB(''); };
  const hasInput = textA.length > 0 || textB.length > 0;

  const buffer = (title: MessageKey, value: string, bytes: Uint8Array, onChange: (next: string) => void) => (
    <section className="comparer-panel">
      <header className="comparer-panel-head">
        <span className="comparer-panel-title">{t(title)}</span>
        <span className="comparer-bytes mono">{t('comparer.bytes', { count: bytes.length })}</span>
      </header>
      <textarea
        className="comparer-area mono"
        value={value}
        spellCheck={false}
        placeholder={t('comparer.placeholder')}
        onChange={e => onChange(e.target.value)}
        aria-label={t(title)}
      />
    </section>
  );

  return (
    <div className="comparer-layout">
      <div className="comparer-inputs">
        {buffer('comparer.inputA.title', textA, bytesA, setTextA)}
        {buffer('comparer.inputB.title', textB, bytesB, setTextB)}
      </div>

      <div className="comparer-toolbar">
        <button type="button" className="btn btn-sm" onClick={swap} aria-label={t('comparer.swapAria')} disabled={!hasInput}>
          {t('comparer.swap')}
        </button>
        <button type="button" className="btn btn-sm" onClick={clear} disabled={!hasInput}>
          {t('comparer.clear')}
        </button>
        <div className="comparer-view-toggle" role="group" aria-label={t('comparer.modeAria')}>
          {(['line', 'byte'] as const).map(m => (
            <button
              key={m}
              type="button"
              className={`comparer-view-btn ${mode === m ? 'is-active' : ''}`}
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
            >
              {t(`comparer.mode.${m}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>

      {!hasInput ? (
        <p className="empty-note comparer-empty">{t('comparer.empty')}</p>
      ) : mode === 'line' && lineDiff ? (
        <DiffView
          ops={lineDiff.ops}
          truncated={lineDiff.truncated}
          coarse={lineDiff.coarse}
          context={FULL_CONTEXT}
          emptyText={t('comparer.empty')}
        />
      ) : byteStats ? (
        <section className="comparer-bytes-result">
          {byteStats.identical && (
            <p className="comparer-note comparer-note-ok" role="status">{t('comparer.byte.identical')}</p>
          )}
          {byteStats.truncated && (
            <p className="comparer-note comparer-note-warn" role="status">{t('comparer.byte.truncated')}</p>
          )}
          {byteStats.coarse && (
            <p className="comparer-note comparer-note-warn" role="status">{t('comparer.byte.coarse')}</p>
          )}
          <dl className="comparer-stats">
            {([
              ['comparer.byte.sizeA', byteStats.sizeA, ''],
              ['comparer.byte.sizeB', byteStats.sizeB, ''],
              ['comparer.byte.equal', byteStats.equalBytes, 'equal'],
              ['comparer.byte.changed', byteStats.changedBytes, 'changed'],
              ['comparer.byte.inserted', byteStats.insertedBytes, 'inserted'],
              ['comparer.byte.deleted', byteStats.deletedBytes, 'deleted'],
            ] as const).map(([key, count, tone]) => (
              <div key={key} className={`comparer-stat ${tone ? `comparer-stat-${tone}` : ''}`}>
                <dt>{t(key)}</dt>
                <dd className="mono">{t('comparer.byte.unit', { count })}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
    </div>
  );
}
