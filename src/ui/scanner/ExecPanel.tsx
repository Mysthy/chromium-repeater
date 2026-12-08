import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildScanJobRequest } from '../../core/execserver/protocol';
import { deriveInjectionPoints, type ActiveBaseRequest, type InjectionPoint } from '../../core/scanner/active';
import type { ExecServerConfig } from '../../shared/settings';
import { consumePendingExecTarget, onOpenExecTarget, type OpenExecTargetDetail } from '../app/events';
import { useI18n, type MessageKey } from '../i18n';
import { loadSettings, saveSettings } from '../lib/settings';
import { useExecServer } from './useExecServer';

const pointKey = (p: Pick<InjectionPoint, 'location' | 'name'>): string => `${p.location}:${p.name}`;

/** A minimal GET base request from a typed URL; null when it is not an http(s) URL. */
function baseFromUrl(input: string): ActiveBaseRequest | null {
  let url: URL;
  try { url = new URL(input.trim()); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return { method: 'GET', url: url.toString(), headers: [{ name: 'Host', value: url.host }] };
}

function baseFromTarget(detail: OpenExecTargetDetail): ActiveBaseRequest {
  return {
    method: detail.method,
    url: detail.url,
    headers: detail.headers.map(h => ({ ...h })),
    ...(detail.body !== undefined ? { body: detail.body } : {}),
  };
}

/**
 * Execution-server panel (§12 / M3): connect to the loopback companion server, pick a tool it reports from `/health`,
 * aim it at a request (typed, or pushed from History/Repeater via "Run on server"), submit a job, and watch the
 * streamed stdout/stderr and findings. Authorized testing only — the server runs real tools against the chosen target.
 */
export function ExecPanel() {
  const { t } = useI18n();
  const { connection, tools, checkHealth, job, running, run, cancel, reset } = useExecServer();

  // ---- server connection settings (persisted) ----
  const [form, setForm] = useState<ExecServerConfig>({ url: '', token: '' });
  const [configured, setConfigured] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let active = true;
    void loadSettings().then(s => {
      if (!active) return;
      setForm(s.execServer);
      const isConfigured = !!s.execServer.url && !!s.execServer.token;
      setConfigured(isConfigured);
      if (isConfigured) void checkHealth();
    });
    return () => { active = false; };
  }, [checkHealth]);

  const saveConfig = useCallback(async () => {
    await saveSettings({ execServer: { url: form.url, token: form.token } });
    const isConfigured = !!form.url.trim() && !!form.token.trim();
    setConfigured(isConfigured);
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
    if (isConfigured) void checkHealth();
  }, [form, checkHealth]);

  const testConfig = useCallback(() => {
    void checkHealth({ url: form.url, token: form.token });
  }, [form, checkHealth]);

  // ---- target request + focus points ----
  const [urlInput, setUrlInput] = useState('');
  const [base, setBase] = useState<ActiveBaseRequest | null>(null);
  const [fromSelection, setFromSelection] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const applyUrl = useCallback((value: string) => {
    setUrlInput(value);
    setFromSelection(null);
    setBase(baseFromUrl(value));
  }, []);

  const applyTarget = useCallback((detail: OpenExecTargetDetail) => {
    setUrlInput(detail.url);
    setFromSelection(detail.method);
    setBase(baseFromTarget(detail));
  }, []);

  // Pick up a request pushed from the inspector before this (lazy) panel mounted, and any pushed while mounted.
  useEffect(() => {
    const pending = consumePendingExecTarget();
    if (pending) applyTarget(pending);
    return onOpenExecTarget(detail => applyTarget(detail));
  }, [applyTarget]);

  const points = useMemo(() => (base ? deriveInjectionPoints(base) : []), [base]);

  // Default every derived point to selected whenever the set of points changes.
  const pointsSig = points.map(pointKey).join('|');
  useEffect(() => {
    setSelected(new Set(points.map(pointKey)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pointsSig]);

  const togglePoint = (key: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  // ---- tool selection ----
  const [tool, setTool] = useState<string>('');
  useEffect(() => {
    if (tools.length === 0) { setTool(''); return; }
    setTool(prev => (prev && tools.some(x => x.id === prev) ? prev : tools[0]!.id));
  }, [tools]);

  const [runError, setRunError] = useState<string | null>(null);

  const startRun = useCallback(async () => {
    if (!base) { setRunError(t('scanner.exec.badUrl')); return; }
    if (!tool) return;
    setRunError(null);
    const focus = points.filter(p => selected.has(pointKey(p)));
    const request = buildScanJobRequest({ tool, base, focus });
    await run(request);
  }, [base, tool, points, selected, run, t]);

  const connStatusText = (): string => {
    switch (connection.status) {
      case 'checking': return t('scanner.exec.conn.checking');
      case 'ok':
        return t('scanner.exec.conn.ok', { version: connection.health?.version ?? '?', tools: connection.health?.tools.length ?? 0 });
      case 'error': return t('scanner.exec.conn.error', { error: connection.error ?? '' });
      default: return t('scanner.exec.conn.idle');
    }
  };

  const logEndRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { logEndRef.current?.scrollIntoView({ block: 'end' }); }, [job?.log.length]);

  const canRun = configured && connection.status === 'ok' && !!tool && !!base && !running;

  return (
    <section className="scanner-exec" aria-label={t('scanner.exec.title')}>
      <div className="scanner-active-head">
        <span className="scanner-title">{t('scanner.exec.title')}</span>
        <span className={`exec-conn exec-conn-${connection.status}`} role="status">
          <span className="status-dot" />{connStatusText()}
        </span>
      </div>
      <p className="scanner-note">{t('scanner.exec.authNote')}</p>

      {/* Server connection settings */}
      <details className="exec-config" open={!configured}>
        <summary className="scanner-active-label">{t('scanner.exec.config')}</summary>
        <div className="exec-config-grid">
          <label className="scanner-active-field">
            <span className="scanner-active-label">{t('scanner.exec.urlLabel')}</span>
            <input
              type="url" className="input mono" value={form.url}
              placeholder={t('scanner.exec.urlPlaceholder')}
              onChange={e => setForm(f => ({ ...f, url: e.target.value }))}
            />
          </label>
          <label className="scanner-active-field">
            <span className="scanner-active-label">{t('scanner.exec.tokenLabel')}</span>
            <input
              type="password" className="input mono" value={form.token}
              placeholder={t('scanner.exec.tokenPlaceholder')}
              autoComplete="off"
              onChange={e => setForm(f => ({ ...f, token: e.target.value }))}
            />
          </label>
          <div className="exec-config-actions">
            <button type="button" className="btn btn-sm btn-primary" onClick={() => void saveConfig()}>
              {saved ? t('scanner.exec.saved') : t('scanner.exec.save')}
            </button>
            <button
              type="button" className="btn btn-sm" onClick={testConfig}
              disabled={!form.url.trim() || !form.token.trim() || connection.status === 'checking'}
            >
              {t('scanner.exec.test')}
            </button>
          </div>
        </div>
      </details>

      {!configured && <p className="scanner-note">{t('scanner.exec.notConfigured')}</p>}

      {/* Target request + focus */}
      <label className="scanner-active-field">
        <span className="scanner-active-label">{t('scanner.exec.requestLabel')}</span>
        <input
          type="url" className="input mono" value={urlInput}
          placeholder={t('scanner.exec.requestPlaceholder')}
          onChange={e => applyUrl(e.target.value)}
          disabled={running}
        />
      </label>
      {fromSelection && <p className="scanner-note">{t('scanner.exec.requestFromSelection', { method: fromSelection })}</p>}

      <div className="exec-focus">
        <span className="scanner-active-label">{t('scanner.exec.focusLabel')}</span>
        {points.length === 0
          ? <span className="scanner-note">{t('scanner.exec.focusEmpty')}</span>
          : (
            <div className="exec-focus-list">
              {points.map(p => {
                const key = pointKey(p);
                return (
                  <label key={key} className="exec-focus-item mono">
                    <input type="checkbox" checked={selected.has(key)} onChange={() => togglePoint(key)} disabled={running} />
                    <span className="exec-focus-loc">{p.location}</span> {p.name}
                  </label>
                );
              })}
            </div>
          )}
      </div>

      {/* Tool + run */}
      <div className="scanner-active-form">
        <label className="scanner-active-field exec-tool">
          <span className="scanner-active-label">{t('scanner.exec.toolLabel')}</span>
          <select
            className="input" value={tool} disabled={tools.length === 0 || running}
            onChange={e => setTool(e.target.value)}
          >
            {tools.length === 0 && <option value="">{t('scanner.exec.noTools')}</option>}
            {tools.map(x => (
              <option key={x.id} value={x.id}>{x.title}{x.version ? ` (${x.version})` : ''}</option>
            ))}
          </select>
        </label>
        {running
          ? <button type="button" className="btn btn-sm" onClick={() => void cancel()}>{t('scanner.exec.cancel')}</button>
          : <button type="button" className="btn btn-sm btn-primary" onClick={() => void startRun()} disabled={!canRun}>{t('scanner.exec.run')}</button>}
      </div>

      {runError && <p className="scanner-error" role="alert">{runError}</p>}

      {/* Job output + findings */}
      {job && (
        <div className="exec-job">
          <div className="exec-job-head">
            <span className={`scanner-sev exec-state exec-state-${job.state}`}>
              {t(`scanner.exec.state.${job.state}` as MessageKey)}
            </span>
            {running && <span className="scanner-note">{t('scanner.exec.runningNote')}</span>}
            {job.closed && !running && (
              <button type="button" className="btn btn-xs" onClick={reset}>{t('scanner.exec.clear')}</button>
            )}
          </div>
          {job.error && <p className="scanner-error" role="alert">{t('scanner.exec.error', { error: job.error })}</p>}

          {job.findings.length > 0 && (
            <>
              <div className="scanner-active-findings-head">{t('scanner.exec.findingsHead')}</div>
              <ul className="scanner-list">
                {job.findings.map((f, i) => (
                  <li key={`${f.marker}:${i}`} className="scanner-item scanner-item-active">
                    <span className={`scanner-sev scanner-sev-${f.severity}`}>{t(`scanner.sev.${f.severity}` as MessageKey)}</span>
                    <div className="scanner-item-main">
                      <span className="scanner-item-title">{f.title}</span>
                      <span className="scanner-item-url mono truncate" title={f.url}>
                        <span className="scanner-item-method">{f.method}</span> {f.url}
                      </span>
                      {f.evidence && <span className="scanner-item-evidence mono">{f.evidence}</span>}
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}

          <div className="scanner-active-findings-head">{t('scanner.exec.logHead')}</div>
          {job.log.length === 0
            ? <p className="scanner-note scanner-pad">{t('scanner.exec.emptyLog')}</p>
            : (
              <pre className="exec-log mono" aria-label={t('scanner.exec.logHead')}>
                {job.log.map((l, i) => (
                  <div key={i} className={l.stream === 'stderr' ? 'exec-log-err' : undefined}>{l.line}</div>
                ))}
                <div ref={logEndRef} />
              </pre>
            )}
        </div>
      )}
    </section>
  );
}
