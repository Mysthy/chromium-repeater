import { useI18n } from '../i18n';
import { translateLintIssue } from '../i18n/repeaterHelpers';
import type { Analysis, EditorIssue } from './model';

const SEVERITY_CLASS: Record<EditorIssue['severity'], string> = {
  error: 'badge-danger',
  warning: 'badge-warn',
  info: 'badge-info',
};
const ORDER: EditorIssue['severity'][] = ['error', 'warning', 'info'];

export function LintPanel({ analysis }: { analysis: Analysis }) {
  const { t, locale } = useI18n();
  const sorted = [...analysis.issues].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
  return (
    <section className="repeater-lint" aria-label={t('repeater.lint.aria')}>
      <header className="repeater-section-head">
        <h3>{t('repeater.lint.title')}</h3>
        <span className="muted">
          {analysis.blocking
            ? t('repeater.lint.blocking')
            : sorted.length
              ? t('repeater.lint.nonBlocking')
              : t('repeater.lint.none')}
        </span>
      </header>
      {analysis.blocking && (
        <div className="repeater-banner repeater-banner-danger" role="alert">
          {analysis.explanation}
        </div>
      )}
      {sorted.length === 0 ? (
        <p className="muted repeater-pad">{t('repeater.lint.ok')}</p>
      ) : (
        <ul className="repeater-issues">
          {sorted.map((issue, index) => (
            <li key={`${issue.code}-${issue.header ?? ''}-${index}`}>
              <span className={`badge ${SEVERITY_CLASS[issue.severity]}`}>{t(`repeater.sev.${issue.severity}`)}</span>
              <span>{translateLintIssue(issue, locale)}</span>
              <span className="mono muted repeater-issue-code">{issue.code}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
