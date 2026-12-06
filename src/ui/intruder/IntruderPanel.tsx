import { useMemo, useRef, useState } from 'react';
import type { AttackType } from '../../core/intruder/attack';
import type { RepeaterTarget } from '../../shared/model';
import { useI18n } from '../i18n';
import { parsePortInput } from '../repeater/model';
import { sendMessage } from '../lib/runtime';
import '../styles/intruder.css';
import { GrepEditor } from './GrepEditor';
import { PayloadSetEditor } from './PayloadSetEditor';
import { ResultsTable } from './ResultsTable';
import {
  autoMark, blankSet, buildStartRequest, clearMarks, estimateSize, initialState, markersValid, markSelection,
  MAX_CONCURRENCY, MIN_CONCURRENCY, neededSets, positionCount, type IntruderState,
} from './model';
import { intruderControl, useIntruder } from './useIntruder';

const ATTACK_TYPES: AttackType[] = ['sniper', 'battering-ram', 'pitchfork', 'cluster-bomb'];
const msg = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

export function IntruderPanel() {
  const { t } = useI18n();
  const { attacks, selectedId, results, select } = useIntruder();
  const [state, setState] = useState<IntruderState>(() => initialState());
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const rawRef = useRef<HTMLTextAreaElement>(null);

  const patch = (changes: Partial<IntruderState>) => setState(prev => ({ ...prev, ...changes }));
  const setTarget = (changes: Partial<RepeaterTarget>) => patch({ target: { ...state.target, ...changes } });

  const needed = neededSets(state.type, state.markedRaw);
  const positions = positionCount(state.markedRaw);
  const size = useMemo(() => estimateSize(state), [state]);
  const selectedAttack = attacks.find(a => a.id === selectedId) ?? null;

  const setSetAt = (i: number, next: IntruderState['sets'][number]) => {
    const sets = [...state.sets];
    while (sets.length <= i) sets.push(blankSet());
    sets[i] = next;
    patch({ sets });
  };

  const markFromSelection = () => {
    const el = rawRef.current;
    if (!el) return;
    patch({ markedRaw: markSelection(state.markedRaw, el.selectionStart, el.selectionEnd) });
  };

  const start = async () => {
    setError(null);
    if (!markersValid(state.markedRaw)) { setError(t('intruder.err.markers')); return; }
    if (!state.target.host.trim()) { setError(t('intruder.err.host')); return; }
    setStarting(true);
    try {
      const res = await sendMessage('intruder/start', { attack: buildStartRequest(state) });
      if (res.ok) select(res.attackId);
      else setError(res.error);
    } catch (err) {
      setError(msg(err, t('intruder.err.start')));
    } finally {
      setStarting(false);
    }
  };

  const running = selectedAttack?.status === 'running';
  const paused = selectedAttack?.status === 'paused';

  return (
    <div className="intruder-layout">
      <section className="intruder-config view-scroll" aria-label={t('intruder.config.aria')}>
        <label className="intruder-field-wide">{t('intruder.title')}
          <input className="input" value={state.title} onChange={e => patch({ title: e.target.value })} />
        </label>

        <div className="intruder-target" role="group" aria-label={t('repeater.target.aria')}>
          <label>{t('repeater.target.scheme')}
            <select className="input" value={state.target.scheme} onChange={e => setTarget({ scheme: e.target.value as 'http' | 'https' })}>
              <option value="https">https</option>
              <option value="http">http</option>
            </select>
          </label>
          <label className="intruder-field-grow">{t('repeater.target.host')}
            <input className="input mono" value={state.target.host} spellCheck={false} autoComplete="off" onChange={e => setTarget({ host: e.target.value.trim() })} />
          </label>
          <label>{t('repeater.target.port')}
            <input className="input mono input-xs" value={state.target.port ?? ''} placeholder={t('repeater.target.portPlaceholder')}
              onChange={e => { const p = parsePortInput(e.target.value); if (p !== 'invalid') setTarget({ port: p }); }} />
          </label>
        </div>

        <div className="intruder-positions-head">
          <span>{t('intruder.positions', { count: positions })}</span>
          <div className="intruder-mark-actions">
            <button type="button" className="btn btn-xs" onClick={() => patch({ markedRaw: autoMark(state.markedRaw) })}>{t('intruder.auto')}</button>
            <button type="button" className="btn btn-xs" onClick={markFromSelection}>{t('intruder.mark')}</button>
            <button type="button" className="btn btn-xs" onClick={() => patch({ markedRaw: clearMarks(state.markedRaw) })}>{t('intruder.clear')}</button>
          </div>
        </div>
        <textarea ref={rawRef} className="input mono intruder-request" rows={8} spellCheck={false}
          value={state.markedRaw} onChange={e => patch({ markedRaw: e.target.value })} aria-label={t('intruder.request.aria')} />
        <p className="intruder-hint">{t('intruder.markHint', { marker: '§' })}</p>

        <label className="intruder-field-wide">{t('intruder.attackType')}
          <select className="input" value={state.type} onChange={e => patch({ type: e.target.value as AttackType })}>
            {ATTACK_TYPES.map(type => <option key={type} value={type}>{t(('intruder.type.' + type) as 'intruder.type.sniper')}</option>)}
          </select>
        </label>

        {Array.from({ length: needed }, (_, i) => (
          <PayloadSetEditor key={state.sets[i]?.id ?? i} index={i} showIndex={needed > 1}
            set={state.sets[i] ?? blankSet()} onChange={s => setSetAt(i, s)} />
        ))}

        <GrepEditor match={state.grepMatch} extract={state.grepExtract}
          onMatch={grepMatch => patch({ grepMatch })} onExtract={grepExtract => patch({ grepExtract })} />

        <label className="intruder-field-wide">{t('intruder.throttle')}
          <input className="input mono input-xs" value={state.throttleMs} onChange={e => patch({ throttleMs: e.target.value })} />
        </label>

        <label className="intruder-field-wide">{t('intruder.concurrency')}
          <input className="input mono input-xs" type="number" min={MIN_CONCURRENCY} max={MAX_CONCURRENCY} step={1}
            value={state.concurrency} onChange={e => patch({ concurrency: e.target.value })} />
        </label>

        <div className="intruder-start-row">
          <button type="button" className="btn btn-primary" onClick={() => void start()} disabled={starting || !size || size.count === 0}>
            {t('intruder.start')}
          </button>
          <span className="intruder-estimate mono">
            {size ? t('intruder.estimate', { count: size.count.toLocaleString() }) + (size.capped ? ' ' + t('intruder.capped') : '') : t('intruder.err.markers')}
          </span>
        </div>
        {error && <p className="intruder-error" role="alert">{error}</p>}
      </section>

      <section className="intruder-runs" aria-label={t('intruder.runs.aria')}>
        <div className="intruder-attacks">
          <select className="input" value={selectedId ?? ''} onChange={e => select(e.target.value || null)} aria-label={t('intruder.runs.select')}>
            <option value="">{t('intruder.runs.pick')}</option>
            {attacks.map(a => <option key={a.id} value={a.id}>{a.title} · {a.done}/{a.total} · {a.status}</option>)}
          </select>
          {selectedAttack && (
            <div className="intruder-controls">
              {running && <button type="button" className="btn btn-xs" onClick={() => void intruderControl.pause(selectedAttack.id)}>{t('intruder.pause')}</button>}
              {paused && <button type="button" className="btn btn-xs" onClick={() => void intruderControl.resume(selectedAttack.id)}>{t('intruder.resume')}</button>}
              {(running || paused) && <button type="button" className="btn btn-xs" onClick={() => void intruderControl.stop(selectedAttack.id)}>{t('intruder.stop')}</button>}
              {!running && !paused && <button type="button" className="btn btn-xs" onClick={() => { void intruderControl.remove(selectedAttack.id); select(null); }}>{t('common.delete')}</button>}
            </div>
          )}
        </div>
        {selectedAttack && (
          <div className="intruder-progress">
            <progress max={selectedAttack.total || 1} value={selectedAttack.done} />
            <span className="mono">{t('intruder.progress', {
              done: selectedAttack.done, total: selectedAttack.total, sent: selectedAttack.sent,
              skipped: selectedAttack.skipped, errors: selectedAttack.errors,
            })}</span>
            {selectedAttack.error && <span className="intruder-error">{selectedAttack.error}</span>}
          </div>
        )}
        <ResultsTable attack={selectedAttack} results={results} />
      </section>
    </div>
  );
}
