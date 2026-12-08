import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { utf8Decode } from '../../core/bytes';
import { scanExchange, compareSeverity, type Finding, type Severity } from '../../core/scanner/passive';
import type { ActiveFinding } from '../../core/scanner/active';
import type { RepeaterTarget } from '../../shared/model';
import { getBodies, listAllExchanges } from '../../shared/db';
import { inScope } from '../../core/scope';
import { loadSettings } from '../lib/settings';
import { connectHistoryPort, sendMessage } from '../lib/runtime';
import { useI18n, type MessageKey } from '../i18n';
import { ExecPanel } from './ExecPanel';
import '../styles/scanner.css';

const MAX_BODY_BYTES = 64 * 1024;
const TEXTY = /text\/|json|xml|javascript|html|\+xml/i;

interface Row {
  key: string;
  method: string;
  url: string;
  finding: Finding;
}

interface ActiveProgress {
  status: 'running' | 'completed' | 'stopped' | 'failed';
  done: number;
  total: number;
  sent: number;
  skipped: number;
  errors: number;
}

/** Turns a user-typed URL into a minimal GET base request + target; null when it is not a usable http(s) URL. */
function buildBaseRequest(input: string): { target: RepeaterTarget; raw: string } | null {
  let url: URL;
  try { url = new URL(input.trim()); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const scheme = url.protocol === 'https:' ? 'https' : 'http';
  const target: RepeaterTarget = { scheme, host: url.hostname, ...(url.port ? { port: Number(url.port) } : {}) };
  const raw = `GET ${url.pathname + url.search} HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`;
  return { target, raw };
}

export function IssuesView() {
  const { t } = useI18n();
  const [rows, setRows] = useState<Row[]>([]);
  const [scanned, setScanned] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scan = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [all, settings] = await Promise.all([listAllExchanges(), loadSettings()]);
      // Passive findings are reported for in-scope traffic only (an empty scope includes everything).
      const exchanges = all.filter(ex => { try { return inScope(ex.url, settings.scope); } catch { return false; } });
      const mimeOf = (ex: (typeof exchanges)[number]) => ex.mimeType ?? ex.responseBody.mimeType ?? '';
      const bodyIds = exchanges.flatMap(ex => (ex.responseBody.state === 'captured' && ex.responseBody.bodyId
        && TEXTY.test(mimeOf(ex)) ? [ex.responseBody.bodyId] : []));
      const bodies = await getBodies(bodyIds);
      const found: Row[] = [];
      for (const ex of exchanges) {
        let responseBody: string | undefined;
        const body = ex.responseBody;
        const mime = mimeOf(ex);
        if (body.state === 'captured' && body.bodyId && TEXTY.test(mime)) {
          const record = bodies.get(body.bodyId);
          if (record) responseBody = utf8Decode(record.data.subarray(0, MAX_BODY_BYTES));
        }
        const findings = scanExchange({
          method: ex.method, url: ex.url, host: ex.host, status: ex.status, mimeType: mime,
          requestHeaders: ex.requestHeaders, responseHeaders: ex.responseHeaders ?? [], responseBody,
        });
        for (const [i, finding] of findings.entries()) {
          found.push({ key: `${ex.id}:${i}`, method: ex.method, url: ex.url, finding });
        }
      }
      found.sort((a, b) => compareSeverity(a.finding.severity, b.finding.severity));
      setRows(found);
      setScanned(exchanges.length);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void scan(); }, [scan]);

  // ---- Active scan (§10B): opt-in, streamed over the history port -----------
  const [activeUrl, setActiveUrl] = useState('');
  const [scanId, setScanId] = useState<string | null>(null);
  const [progress, setProgress] = useState<ActiveProgress | null>(null);
  const [activeFindings, setActiveFindings] = useState<ActiveFinding[]>([]);
  const [activeError, setActiveError] = useState<string | null>(null);
  const scanIdRef = useRef<string | null>(null);
  scanIdRef.current = scanId;

  useEffect(() => connectHistoryPort({
    onMessage: message => {
      if (message.type === 'active-scan-progress' && message.scanId === scanIdRef.current) {
        const { status, done, total, sent, skipped, errors } = message;
        setProgress({ status, done, total, sent, skipped, errors });
      } else if (message.type === 'active-scan-finding' && message.scanId === scanIdRef.current) {
        setActiveFindings(prev => [...prev, message.finding]);
      }
    },
    // A reconnect means the service worker restarted: a scan that was running died with it.
    onReconnect: () => setProgress(p => (p && p.status === 'running' ? { ...p, status: 'stopped' } : p)),
  }), []);

  const scanning = progress?.status === 'running';

  const startActive = useCallback(async () => {
    const built = buildBaseRequest(activeUrl);
    if (!built || !new URL(activeUrl.trim()).search) {
      setActiveError(t('scanner.active.badUrl'));
      return;
    }
    setActiveError(null);
    setActiveFindings([]);
    setProgress(null);
    const res = await sendMessage('scanner/active-start', { scan: { target: built.target, raw: built.raw } });
    if (res.ok) setScanId(res.scanId);
    else setActiveError(t('scanner.active.error', { error: res.error }));
  }, [activeUrl, t]);

  const stopActive = useCallback(() => {
    if (scanId) void sendMessage('scanner/active-stop', { scanId });
  }, [scanId]);

  const counts = useMemo(() => {
    const c: Record<Severity, number> = { high: 0, medium: 0, low: 0, info: 0 };
    for (const r of rows) c[r.finding.severity]++;
    return c;
  }, [rows]);

  const label = (f: Finding): string => {
    const rule = t(`scanner.rule.${f.ruleId}` as MessageKey);
    return f.marker ? `${rule}: ${t(`scanner.marker.${f.marker}` as MessageKey)}` : rule;
  };

  return (
    <div className="scanner-layout">
      <header className="scanner-head">
        <span className="scanner-title">{t('scanner.title')}</span>
        {scanned !== null && !error && (
          <span className="scanner-note mono">{t('scanner.scannedNote', { count: scanned, findings: rows.length })}</span>
        )}
        <span className="scanner-spacer" />
        {rows.length > 0 && (
          <span className="scanner-summary mono">
            {t('scanner.summary', { high: counts.high, medium: counts.medium, low: counts.low, info: counts.info })}
          </span>
        )}
        <button type="button" className="btn btn-sm btn-primary" onClick={() => void scan()} disabled={loading}>
          {loading ? t('scanner.scanning') : t('scanner.scan')}
        </button>
      </header>

      <section className="scanner-active" aria-label={t('scanner.active.title')}>
        <div className="scanner-active-head">
          <span className="scanner-title">{t('scanner.active.title')}</span>
          <span className="scanner-note">{t('scanner.active.hint')}</span>
        </div>
        <div className="scanner-active-form">
          <label className="scanner-active-field">
            <span className="scanner-active-label">{t('scanner.active.urlLabel')}</span>
            <input
              type="url"
              className="input mono"
              value={activeUrl}
              placeholder={t('scanner.active.urlPlaceholder')}
              onChange={e => setActiveUrl(e.target.value)}
              disabled={scanning}
            />
          </label>
          {scanning
            ? <button type="button" className="btn btn-sm" onClick={stopActive}>{t('scanner.active.stop')}</button>
            : (
              <button type="button" className="btn btn-sm btn-primary" onClick={() => void startActive()} disabled={!activeUrl.trim()}>
                {t('scanner.active.start')}
              </button>
            )}
        </div>
        {activeError && <p className="scanner-error" role="alert">{activeError}</p>}
        {progress && (
          <p className="scanner-note mono" role="status">
            {progress.status === 'running'
              ? t('scanner.active.running', { done: progress.done, total: progress.total })
              : progress.status === 'stopped'
                ? t('scanner.active.stopped', { sent: progress.sent, findings: activeFindings.length })
                : t('scanner.active.done', {
                    sent: progress.sent, skipped: progress.skipped, errors: progress.errors, findings: activeFindings.length,
                  })}
          </p>
        )}
        {progress && progress.status !== 'running' && activeFindings.length === 0 && !activeError && (
          <p className="empty-note scanner-pad">{t('scanner.active.noFindings')}</p>
        )}
        {activeFindings.length > 0 && (
          <>
            <div className="scanner-active-findings-head">{t('scanner.active.findingsHead')}</div>
            <ul className="scanner-list">
              {activeFindings.map((f, i) => (
                <li key={`${f.ruleId}:${i}`} className="scanner-item scanner-item-active">
                  <span className={`scanner-sev scanner-sev-${f.severity}`}>{t(`scanner.sev.${f.severity}` as MessageKey)}</span>
                  <div className="scanner-item-main">
                    <span className="scanner-item-title">{label(f)}</span>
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
      </section>

      <ExecPanel />

      <div className="scanner-body">
        {error
          ? <p className="scanner-error" role="alert">{t('scanner.loadError', { error })}</p>
          : loading
            ? <p className="muted scanner-pad" role="status">{t('scanner.scanning')}</p>
            : scanned === 0
              ? <p className="empty-note scanner-pad">{t('scanner.empty')}</p>
              : rows.length === 0
                ? <p className="empty-note scanner-pad">{t('scanner.noFindings')}</p>
                : (
                  <ul className="scanner-list">
                    {rows.map(r => (
                      <li key={r.key} className="scanner-item">
                        <span className={`scanner-sev scanner-sev-${r.finding.severity}`}>{t(`scanner.sev.${r.finding.severity}` as MessageKey)}</span>
                        <div className="scanner-item-main">
                          <span className="scanner-item-title">{label(r.finding)}</span>
                          <span className="scanner-item-url mono truncate" title={r.url}>
                            <span className="scanner-item-method">{r.method}</span> {r.url}
                          </span>
                          {r.finding.evidence && <span className="scanner-item-evidence mono">{r.finding.evidence}</span>}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
      </div>
    </div>
  );
}
