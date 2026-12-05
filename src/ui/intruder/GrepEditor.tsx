import { useI18n } from '../i18n';
import { newGrepExtract, newGrepMatch, type UiGrepExtract, type UiGrepMatch } from './model';

export interface GrepEditorProps {
  match: UiGrepMatch[];
  extract: UiGrepExtract[];
  onMatch: (rules: UiGrepMatch[]) => void;
  onExtract: (rules: UiGrepExtract[]) => void;
}

/** Grep-match (boolean result columns) and grep-extract (string result columns) rule lists. */
export function GrepEditor({ match, extract, onMatch, onExtract }: GrepEditorProps) {
  const { t } = useI18n();
  const patchMatch = (i: number, c: Partial<UiGrepMatch>) => onMatch(match.map((r, j) => (j === i ? { ...r, ...c } : r)));
  const patchExtract = (i: number, c: Partial<UiGrepExtract>) => onExtract(extract.map((r, j) => (j === i ? { ...r, ...c } : r)));

  return (
    <div className="intruder-grep">
      <div className="intruder-grep-group">
        <div className="intruder-rules-head">
          <span>{t('intruder.grep.match')}</span>
          <button type="button" className="btn btn-xs" onClick={() => onMatch([...match, newGrepMatch()])}>{t('common.add')}</button>
        </div>
        {match.map((rule, i) => (
          <div className="intruder-grep-row" key={rule.id}>
            <input className="input mono" placeholder={t('intruder.grep.pattern')} value={rule.pattern} onChange={e => patchMatch(i, { pattern: e.target.value })} />
            <label className="intruder-check"><input type="checkbox" checked={rule.isRegex} onChange={e => patchMatch(i, { isRegex: e.target.checked })} />{t('intruder.grep.regex')}</label>
            <label className="intruder-check"><input type="checkbox" checked={rule.caseSensitive} onChange={e => patchMatch(i, { caseSensitive: e.target.checked })} />{t('intruder.grep.case')}</label>
            <button type="button" className="btn btn-xs" onClick={() => onMatch(match.filter((_, j) => j !== i))} aria-label={t('common.remove')}>✕</button>
          </div>
        ))}
      </div>

      <div className="intruder-grep-group">
        <div className="intruder-rules-head">
          <span>{t('intruder.grep.extract')}</span>
          <button type="button" className="btn btn-xs" onClick={() => onExtract([...extract, newGrepExtract()])}>{t('common.add')}</button>
        </div>
        {extract.map((rule, i) => (
          <div className="intruder-grep-row" key={rule.id}>
            <select className="input" value={rule.mode} onChange={e => patchExtract(i, { mode: e.target.value as 'regex' | 'between' })}>
              <option value="between">{t('intruder.grep.between')}</option>
              <option value="regex">{t('intruder.grep.byRegex')}</option>
            </select>
            {rule.mode === 'regex' ? (
              <>
                <input className="input mono" placeholder={t('intruder.grep.pattern')} value={rule.pattern} onChange={e => patchExtract(i, { pattern: e.target.value })} />
                <input className="input mono input-xs" type="number" placeholder="group" value={rule.group} onChange={e => patchExtract(i, { group: e.target.value })} />
              </>
            ) : (
              <>
                <input className="input mono" placeholder={t('intruder.grep.start')} value={rule.start} onChange={e => patchExtract(i, { start: e.target.value })} />
                <input className="input mono" placeholder={t('intruder.grep.end')} value={rule.end} onChange={e => patchExtract(i, { end: e.target.value })} />
              </>
            )}
            <button type="button" className="btn btn-xs" onClick={() => onExtract(extract.filter((_, j) => j !== i))} aria-label={t('common.remove')}>✕</button>
          </div>
        ))}
      </div>
    </div>
  );
}
