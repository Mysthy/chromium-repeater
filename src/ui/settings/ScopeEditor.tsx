import { useState, type KeyboardEvent } from 'react';
import { inScope, type Scope, type ScopeRule } from '../../core/scope';

export interface ScopeEditorProps {
  scope: Scope;
  onChange: (scope: Scope) => void;
  compact?: boolean;
}

type RuleListKey = 'include' | 'exclude';

const NEW_RULE: ScopeRule = {
  enabled: true,
  protocol: 'any',
  host: '',
};

export function hasEmptyScopeHost(scope: Scope): boolean {
  return scope.include.some(rule => rule.host.trim().length === 0)
    || scope.exclude.some(rule => rule.host.trim().length === 0);
}

export function ScopeEditor(props: ScopeEditorProps) {
  const { scope, onChange, compact = false } = props;
  const [testUrl, setTestUrl] = useState('');

  const updateRule = (listKey: RuleListKey, index: number, patch: Partial<ScopeRule>) => {
    const list = scope[listKey].slice();
    list[index] = { ...list[index], ...patch };
    onChange({ ...scope, [listKey]: list });
  };

  const addRule = (listKey: RuleListKey) => {
    onChange({
      ...scope,
      [listKey]: [...scope[listKey], { ...NEW_RULE }],
    });
  };

  const removeRule = (listKey: RuleListKey, index: number) => {
    const list = scope[listKey].filter((_, i) => i !== index);
    onChange({ ...scope, [listKey]: list });
  };

  const preventEnterSubmit = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
    }
  };

  const renderSection = (listKey: RuleListKey, title: string, hint: string) => {
    const rules = scope[listKey];
    return (
      <div className="scope-section">
        <div className="scope-section-head">
          <div>
            <h4 className="scope-section-title">{title}</h4>
            {!compact && <p className="scope-section-hint">{hint}</p>}
          </div>
          <button type="button" className="btn btn-sm" onClick={() => addRule(listKey)}>
            + Add {listKey}
          </button>
        </div>

        {rules.length === 0 ? (
          <div className="scope-empty muted">
            {listKey === 'include'
              ? 'No include rules (all hosts are in scope unless excluded).'
              : 'No exclude rules.'}
          </div>
        ) : (
          <div className="scope-rules-list">
            {rules.map((rule, index) => {
              const hostEmpty = rule.host.trim().length === 0;
              return (
                <div key={`${listKey}-${index}`} className="scope-rule-item">
                  <div className="scope-rule-row">
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      title="Enable or disable rule"
                      aria-label={`Enable ${listKey} rule ${index + 1}`}
                      onChange={e => updateRule(listKey, index, { enabled: e.target.checked })}
                    />
                    <select
                      className="input scope-proto"
                      value={rule.protocol}
                      aria-label="Protocol"
                      onChange={e =>
                        updateRule(listKey, index, {
                          protocol: e.target.value as ScopeRule['protocol'],
                        })
                      }
                    >
                      <option value="any">any</option>
                      <option value="https">https</option>
                      <option value="http">http</option>
                    </select>
                    <input
                      type="text"
                      className={`input scope-host mono ${hostEmpty ? 'input-invalid' : ''}`}
                      value={rule.host}
                      placeholder="example.com or *.example.com"
                      aria-label="Host glob"
                      aria-invalid={hostEmpty}
                      onKeyDown={preventEnterSubmit}
                      onChange={e => updateRule(listKey, index, { host: e.target.value })}
                    />
                    <input
                      type="number"
                      className="input scope-port mono"
                      value={rule.port ?? ''}
                      min={1}
                      max={65535}
                      placeholder="port"
                      aria-label="Port"
                      onKeyDown={preventEnterSubmit}
                      onChange={e => {
                        const raw = e.target.value.trim();
                        if (!raw) {
                          updateRule(listKey, index, { port: undefined });
                          return;
                        }
                        const parsed = Number(raw);
                        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
                          updateRule(listKey, index, { port: parsed });
                        }
                      }}
                    />
                    <input
                      type="text"
                      className="input scope-path mono"
                      value={rule.pathPrefix ?? ''}
                      placeholder="/path prefix"
                      aria-label="Path prefix"
                      onKeyDown={preventEnterSubmit}
                      onChange={e => {
                        const val = e.target.value;
                        updateRule(listKey, index, { pathPrefix: val ? val : undefined });
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-xs btn-danger-outline"
                      title="Remove rule"
                      onClick={() => removeRule(listKey, index)}
                    >
                      Remove
                    </button>
                  </div>
                  {hostEmpty && (
                    <div className="field-error" role="alert">
                      Host is required (rules with an empty host are not valid).
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const trimmedTestUrl = testUrl.trim();
  const testResult = trimmedTestUrl ? inScope(trimmedTestUrl, scope) : null;

  return (
    <div className={`scope-editor ${compact ? 'scope-editor-compact' : ''}`}>
      {renderSection(
        'include',
        'Include Rules',
        'Host globs (e.g. *.example.com matches subdomains only; * matches any host). If no include rules are enabled, everything is in scope.',
      )}
      {renderSection(
        'exclude',
        'Exclude Rules',
        'Exclude rules always take precedence over include rules.',
      )}

      {!compact && (
        <div className="scope-tester">
          <label className="scope-tester-label" htmlFor="scope-test-url">
            Test URL against scope:
          </label>
          <input
            id="scope-test-url"
            type="text"
            className="input mono"
            value={testUrl}
            onChange={e => setTestUrl(e.target.value)}
            onKeyDown={preventEnterSubmit}
            placeholder="https://api.example.com/v1/users"
          />
          {testResult !== null && (
            <span className={`badge ${testResult ? 'badge-ok' : 'badge-warn'}`}>
              {testResult ? 'In scope' : 'Out of scope'}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
