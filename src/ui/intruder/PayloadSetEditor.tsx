import type { ProcessingRule } from '../../core/intruder/processing';
import { useI18n } from '../i18n';
import type { SetKind, UiPayloadSet } from './model';

type RuleKind = ProcessingRule['kind'];
const RULE_KINDS: RuleKind[] = ['prefix', 'suffix', 'match-replace', 'substring', 'reverse', 'case', 'encode', 'decode', 'skip-if'];
const ENCODINGS = ['url', 'url-all', 'html', 'base64', 'hex'] as const;

function defaultRule(kind: RuleKind): ProcessingRule {
  switch (kind) {
    case 'prefix': return { kind, text: '' };
    case 'suffix': return { kind, text: '' };
    case 'match-replace': return { kind, pattern: '', replacement: '' };
    case 'substring': return { kind, start: 0 };
    case 'reverse': return { kind };
    case 'case': return { kind, mode: 'lower' };
    case 'encode': return { kind, encoding: 'url' };
    case 'decode': return { kind, encoding: 'url' };
    case 'skip-if': return { kind, pattern: '' };
  }
}

/** One processing rule's inline fields; emits a replacement rule object. */
function RuleFields({ rule, onChange }: { rule: ProcessingRule; onChange: (r: ProcessingRule) => void }) {
  switch (rule.kind) {
    case 'prefix':
    case 'suffix':
      return <input className="input mono" placeholder="text" value={rule.text} onChange={e => onChange({ ...rule, text: e.target.value })} />;
    case 'skip-if':
      return <input className="input mono" placeholder="regex" value={rule.pattern} onChange={e => onChange({ ...rule, pattern: e.target.value })} />;
    case 'match-replace':
      return (
        <>
          <input className="input mono" placeholder="regex" value={rule.pattern} onChange={e => onChange({ ...rule, pattern: e.target.value })} />
          <input className="input mono" placeholder="replacement" value={rule.replacement} onChange={e => onChange({ ...rule, replacement: e.target.value })} />
        </>
      );
    case 'substring':
      return (
        <>
          <input className="input mono input-xs" type="number" value={rule.start} onChange={e => onChange({ ...rule, start: Number(e.target.value) || 0 })} />
          <input className="input mono input-xs" type="number" placeholder="end" value={rule.end ?? ''} onChange={e => onChange({ ...rule, end: e.target.value === '' ? undefined : Number(e.target.value) })} />
        </>
      );
    case 'case':
      return (
        <select className="input" value={rule.mode} onChange={e => onChange({ ...rule, mode: e.target.value as 'lower' | 'upper' })}>
          <option value="lower">lower</option>
          <option value="upper">upper</option>
        </select>
      );
    case 'encode':
    case 'decode': {
      const options = rule.kind === 'encode' ? ENCODINGS : (['url', 'base64', 'hex'] as const);
      return (
        <select className="input" value={rule.encoding} onChange={e => onChange({ ...rule, encoding: e.target.value } as ProcessingRule)}>
          {options.map(enc => <option key={enc} value={enc}>{enc}</option>)}
        </select>
      );
    }
    case 'reverse':
      return null;
  }
}

export interface PayloadSetEditorProps {
  index: number;
  set: UiPayloadSet;
  showIndex: boolean;
  onChange: (set: UiPayloadSet) => void;
}

export function PayloadSetEditor({ index, set, showIndex, onChange }: PayloadSetEditorProps) {
  const { t } = useI18n();
  const patch = (changes: Partial<UiPayloadSet>) => onChange({ ...set, ...changes });
  const setRule = (i: number, rule: ProcessingRule) => patch({ rules: set.rules.map((r, j) => (j === i ? rule : r)) });
  const moveRule = (i: number, dir: -1 | 1) => {
    const next = [...set.rules];
    const j = i + dir;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    patch({ rules: next });
  };

  return (
    <div className="intruder-set card">
      <div className="intruder-set-head">
        <strong>{showIndex ? t('intruder.set.numbered', { n: index + 1 }) : t('intruder.set.title')}</strong>
        <select className="input" aria-label={t('intruder.set.kind')} value={set.kind} onChange={e => patch({ kind: e.target.value as SetKind })}>
          <option value="text">{t('intruder.set.list')}</option>
          <option value="numbers">{t('intruder.set.numbers')}</option>
          <option value="null">{t('intruder.set.null')}</option>
          <option value="brute">{t('intruder.set.brute')}</option>
          {((index === 0 && !showIndex) || set.kind === 'recursive-grep') && (
            <option value="recursive-grep">{t('intruder.set.recursive')}</option>
          )}
        </select>
      </div>

      {set.kind === 'text' && (
        <textarea className="input mono intruder-payloads" rows={5} spellCheck={false}
          placeholder={t('intruder.set.listPlaceholder')} value={set.text} onChange={e => patch({ text: e.target.value })} />
      )}
      {set.kind === 'numbers' && (
        <div className="intruder-fields">
          <label>{t('intruder.set.from')}<input className="input mono" value={set.from} onChange={e => patch({ from: e.target.value })} /></label>
          <label>{t('intruder.set.to')}<input className="input mono" value={set.to} onChange={e => patch({ to: e.target.value })} /></label>
          <label>{t('intruder.set.step')}<input className="input mono" value={set.step} onChange={e => patch({ step: e.target.value })} /></label>
          <label>{t('intruder.set.format')}
            <select className="input" value={set.format} onChange={e => patch({ format: e.target.value as 'decimal' | 'hex' })}>
              <option value="decimal">decimal</option>
              <option value="hex">hex</option>
            </select>
          </label>
          <label>{t('intruder.set.minWidth')}<input className="input mono" value={set.minWidth} onChange={e => patch({ minWidth: e.target.value })} /></label>
        </div>
      )}
      {set.kind === 'null' && (
        <label className="intruder-field-wide">{t('intruder.set.count')}<input className="input mono" value={set.n} onChange={e => patch({ n: e.target.value })} /></label>
      )}
      {set.kind === 'brute' && (
        <div className="intruder-fields">
          <label className="intruder-field-grow">{t('intruder.set.charset')}<input className="input mono" value={set.charset} onChange={e => patch({ charset: e.target.value })} /></label>
          <label>{t('intruder.set.min')}<input className="input mono" value={set.min} onChange={e => patch({ min: e.target.value })} /></label>
          <label>{t('intruder.set.max')}<input className="input mono" value={set.max} onChange={e => patch({ max: e.target.value })} /></label>
        </div>
      )}
      {set.kind === 'recursive-grep' && (
        <div className="intruder-fields">
          <p className="intruder-field-wide muted">{t('intruder.set.recursiveHint')}</p>
          <label className="intruder-field-grow">{t('intruder.set.recursiveInitial')}<input className="input mono" value={set.recInitial} onChange={e => patch({ recInitial: e.target.value })} /></label>
          <label className="intruder-field-grow">{t('intruder.set.recursivePattern')}<input className="input mono" placeholder="token=([A-Za-z0-9]+)" value={set.recPattern} onChange={e => patch({ recPattern: e.target.value })} /></label>
          <label>{t('intruder.set.recursiveGroup')}<input className="input mono" value={set.recGroup} onChange={e => patch({ recGroup: e.target.value })} /></label>
          <label>{t('intruder.set.recursiveMax')}<input className="input mono" value={set.recMax} onChange={e => patch({ recMax: e.target.value })} /></label>
        </div>
      )}

      <div className="intruder-rules">
        <div className="intruder-rules-head">
          <span>{t('intruder.rules.title')}</span>
          <select className="input" value="" aria-label={t('intruder.rules.add')}
            onChange={e => { if (e.target.value) patch({ rules: [...set.rules, defaultRule(e.target.value as RuleKind)] }); }}>
            <option value="">{t('intruder.rules.add')}</option>
            {RULE_KINDS.map(k => <option key={k} value={k}>{k}</option>)}
          </select>
        </div>
        {set.rules.map((rule, i) => (
          <div className="intruder-rule" key={i}>
            <span className="intruder-rule-kind mono">{rule.kind}</span>
            <RuleFields rule={rule} onChange={r => setRule(i, r)} />
            <div className="intruder-rule-actions">
              <button type="button" className="btn btn-xs" onClick={() => moveRule(i, -1)} aria-label={t('intruder.rules.up')}>↑</button>
              <button type="button" className="btn btn-xs" onClick={() => moveRule(i, 1)} aria-label={t('intruder.rules.down')}>↓</button>
              <button type="button" className="btn btn-xs" onClick={() => patch({ rules: set.rules.filter((_, j) => j !== i) })} aria-label={t('common.remove')}>✕</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
