import { useCallback, useEffect, useMemo, useState } from 'react';
import { utf8Decode } from '../../core/bytes';
import { scanExchange, compareSeverity, type Finding, type Severity } from '../../core/scanner/passive';
import { getBody, listAllExchanges } from '../../shared/db';
import { useI18n, type MessageKey } from '../i18n';
import '../styles/scanner.css';

const MAX_BODY_BYTES = 64 * 1024;
const TEXTY = /text\/|json|xml|javascript|html|\+xml/i;

interface Row {
  key: string;
  method: string;
  url: string;
  finding: Finding;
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
      const exchanges = await listAllExchanges();
      const found: Row[] = [];
      for (const ex of exchanges) {
        let responseBody: string | undefined;
        const body = ex.responseBody;
        const mime = ex.mimeType ?? body.mimeType ?? '';
        if (body.state === 'captured' && body.bodyId && TEXTY.test(mime)) {
          const record = await getBody(body.bodyId);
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
