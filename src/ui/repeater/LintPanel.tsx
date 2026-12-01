import type { Analysis, EditorIssue } from './model';

const SEVERITY_LABEL: Record<EditorIssue['severity'], string> = {
  error: 'Error',
  warning: 'Warning',
  info: 'Note',
};
const SEVERITY_CLASS: Record<EditorIssue['severity'], string> = {
  error: 'badge-danger',
  warning: 'badge-warn',
  info: 'badge-info',
};
const ORDER: EditorIssue['severity'][] = ['error', 'warning', 'info'];

export function LintPanel({ analysis }: { analysis: Analysis }) {
  const sorted = [...analysis.issues].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
  return (
    <section className="repeater-lint" aria-label="Request checks">
      <header className="repeater-section-head">
        <h3>Request checks</h3>
        <span className="muted">
          {analysis.blocking ? 'Blocking issues found' : sorted.length ? 'Nothing blocks sending' : 'No issues'}
        </span>
      </header>
      {analysis.blocking && (
        <div className="repeater-banner repeater-banner-danger" role="alert">
          {analysis.explanation}
        </div>
      )}
      {sorted.length === 0 ? (
        <p className="muted repeater-pad">The browser transport can send this request as typed.</p>
      ) : (
        <ul className="repeater-issues">
          {sorted.map((issue, index) => (
            <li key={`${issue.code}-${issue.header ?? ''}-${index}`}>
              <span className={`badge ${SEVERITY_CLASS[issue.severity]}`}>{SEVERITY_LABEL[issue.severity]}</span>
              <span>{issue.message}</span>
              <span className="mono muted repeater-issue-code">{issue.code}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
