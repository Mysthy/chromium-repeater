import { useCallback, useEffect, useMemo, useState } from 'react';
import { analyzeTokens, type SequencerReport } from '../../core/sequencer/analysis';
import type { GrepExtractRule } from '../../core/intruder/extract';
import { getIntruderAttack, listIntruderAttacks, listIntruderResults } from '../../shared/db';
import type { IntruderAttack } from '../../shared/model';
import { useI18n, type MessageKey } from '../i18n';
import '../styles/sequencer.css';

type Source = 'paste' | 'intruder';

function columnLabel(rule: GrepExtractRule, index: number, t: ReturnType<typeof useI18n>['t']): string {
  return rule.mode === 'regex'
    ? t('sequencer.column.regex', { n: index + 1, pattern: rule.pattern })
    : t('sequencer.column.between', { n: index + 1, start: rule.start, end: rule.end });
}

export function SequencerPanel() {
  const { t } = useI18n();
  const [source, setSource] = useState<Source>('paste');
  const [pasteText, setPasteText] = useState('');
  const [attacks, setAttacks] = useState<IntruderAttack[]>([]);
  const [attackId, setAttackId] = useState<string>('');
  const [extractId, setExtractId] = useState<string>('');
  const [intruderTokens, setIntruderTokens] = useState<string[]>([]);
  const [report, setReport] = useState<SequencerReport | null>(null);

  useEffect(() => {
    if (source !== 'intruder') return;
    void listIntruderAttacks().then(list => {
      const withExtract = list.filter(a => a.grepExtract.length > 0).sort((a, b) => b.createdAt - a.createdAt);
      setAttacks(withExtract);
    }).catch(() => setAttacks([]));
  }, [source]);

  const selectedAttack = useMemo(() => attacks.find(a => a.id === attackId) ?? null, [attacks, attackId]);

  // When the chosen attack + column change, pull that column's extracted values from its results.
  useEffect(() => {
    if (!attackId || !extractId) { setIntruderTokens([]); return; }
    let active = true;
    void Promise.all([getIntruderAttack(attackId), listIntruderResults(attackId)]).then(([attack, results]) => {
      if (!active || !attack) return;
      const tokens = results
        .map(r => r.grepExtract?.[extractId])
        .filter((v): v is string => typeof v === 'string' && v.length > 0);
      setIntruderTokens(tokens);
    }).catch(() => { if (active) setIntruderTokens([]); });
    return () => { active = false; };
  }, [attackId, extractId]);

  const tokens = useMemo(
    () => (source === 'paste' ? pasteText.split('\n') : intruderTokens),
    [source, pasteText, intruderTokens],
  );
  const tokenCount = useMemo(() => tokens.filter(x => x.trim().length > 0).length, [tokens]);

  const analyze = useCallback(() => setReport(analyzeTokens(tokens)), [tokens]);

  const fmt = (n: number, d = 2): string => n.toFixed(d);

  return (
    <div className="seq-layout">
      <section className="seq-input">
        <header className="seq-head">
          <span className="seq-title">{t('sequencer.title')}</span>
          <div className="seq-source-toggle" role="group">
            {(['paste', 'intruder'] as const).map(s => (
              <button
                key={s}
                type="button"
                className={`seq-source-btn ${source === s ? 'is-active' : ''}`}
                aria-pressed={source === s}
                onClick={() => setSource(s)}
              >
                {t(`sequencer.source.${s}` as MessageKey)}
              </button>
            ))}
          </div>
          <span className="seq-spacer" />
          <span className="seq-count mono">{t('sequencer.tokensLoaded', { count: tokenCount })}</span>
          <button type="button" className="btn btn-sm btn-primary" onClick={analyze} disabled={tokenCount < 2}>
            {t('sequencer.analyze')}
          </button>
        </header>

        {source === 'paste' ? (
          <>
            <textarea
              className="seq-area mono"
              value={pasteText}
              spellCheck={false}
              placeholder={t('sequencer.paste.placeholder')}
              onChange={e => setPasteText(e.target.value)}
            />
            <p className="seq-hint">{t('sequencer.paste.hint')}</p>
          </>
        ) : (
          <div className="seq-intruder-pickers">
            {attacks.length === 0
              ? <p className="empty-note">{t('sequencer.intruder.noAttacks')}</p>
              : (
                <>
                  <label className="seq-field">
                    <span>{t('sequencer.intruder.attack')}</span>
                    <select className="input" value={attackId} onChange={e => { setAttackId(e.target.value); setExtractId(''); }}>
                      <option value="">—</option>
                      {attacks.map(a => <option key={a.id} value={a.id}>{a.title || a.id}</option>)}
                    </select>
                  </label>
                  {selectedAttack && (
                    <label className="seq-field">
                      <span>{t('sequencer.intruder.column')}</span>
                      <select className="input" value={extractId} onChange={e => setExtractId(e.target.value)}>
                        <option value="">—</option>
                        {selectedAttack.grepExtract.map((rule, i) => (
                          <option key={rule.id} value={rule.id}>{columnLabel(rule, i, t)}</option>
                        ))}
                      </select>
                    </label>
                  )}
                </>
              )}
          </div>
        )}
      </section>

      {report && (
        report.total < 2
          ? <p className="empty-note seq-pad">{t('sequencer.empty')}</p>
          : (
            <section className="seq-report">
              <div className={`seq-verdict seq-verdict-${report.quality}`}>
                <span className="seq-verdict-badge">{t(`sequencer.quality.${report.quality}` as MessageKey)}</span>
                <span className="seq-effective">
                  {report.effectiveEntropyBits !== null
                    ? t('sequencer.effective', { bits: fmt(report.effectiveEntropyBits, 1) })
                    : t('sequencer.effectiveNA')}
                </span>
              </div>

              <div className="seq-stats">
                <div className="seq-stat"><span>{t('sequencer.stat.total')}</span><b className="mono">{report.total}</b></div>
                <div className="seq-stat"><span>{t('sequencer.stat.unique')}</span><b className="mono">{report.unique}</b></div>
                <div className="seq-stat"><span>{t('sequencer.stat.duplicates')}</span><b className="mono">{report.duplicates}</b></div>
                <div className="seq-stat"><span>{t('sequencer.stat.length')}</span><b className="mono">{report.minLength}–{report.maxLength}</b></div>
                <div className="seq-stat"><span>{t('sequencer.stat.alphabet')}</span><b className="mono">{report.alphabetSize}</b></div>
                <div className="seq-stat"><span>{t('sequencer.stat.charEntropy')}</span><b className="mono">{fmt(report.charEntropyBits)}</b></div>
              </div>

              <div className="seq-stats">
                <div className="seq-stat"><span>{t('sequencer.bits.ones')}</span><b className="mono">{fmt(report.bits.onesRatio, 3)}</b></div>
                <div className="seq-stat"><span>{t('sequencer.bits.runs')}</span><b className="mono">{report.bits.observedRuns} / {fmt(report.bits.expectedRuns, 0)}</b></div>
              </div>

              {report.positionEntropyBits && (
                <div className="seq-positions">
                  <span className="seq-sub">{t('sequencer.position.title')}</span>
                  <div className="seq-bars">
                    {report.positionEntropyBits.map((bits, i) => {
                      const max = Math.log2(Math.max(2, report.alphabetSize));
                      const pct = Math.min(100, (bits / max) * 100);
                      return (
                        <div key={i} className="seq-bar" title={`#${i + 1}: ${fmt(bits)} bits`}>
                          <div className="seq-bar-fill" style={{ height: `${pct}%` }} />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          )
      )}
    </div>
  );
}
