import { useMemo, useState } from 'react';
import { isProbablyText, utf8Decode } from '../../core/bytes';
import { diffLines } from '../../core/diff';
import { getHeader } from '../../core/http/headers';
import type { RepeaterRun } from '../../shared/model';
import { useI18n } from '../i18n';
import { localizeResponseNotes, localizeRunStatus, translateLintIssue } from '../i18n/repeaterHelpers';
import { formatBytes, formatDateTime, formatDuration } from '../lib/format';
import { detectPrettyFormat, prettyPrintBody } from '../history/pretty';
import { DiffView } from './DiffView';
import {
  DISPLAY_CAP,
  HEX_WINDOW_BYTES,
  PRETTY_BUDGET,
  capBytes,
  defaultBodyMode,
  formatHeaderBlock,
  hexdumpWindow,
  nextDisplayLimit,
  prettyAllowed,
  runStatusLabel,
  statusLine,
  typedHeaderBlock,
  type BodyMode,
} from './model';
import { onTablistKeyDown } from './tablist';

const TONE_CLASS = {
  ok: 'badge-ok',
  warn: 'badge-warn',
  danger: 'badge-danger',
  info: 'badge-info',
  muted: 'badge-muted',
} as const;

export function StatusBadge({ run }: { run: Pick<RepeaterRun, 'status' | 'blockReason' | 'error'> }) {
  const { t } = useI18n();
  const { tone } = runStatusLabel(run);
  const { label } = localizeRunStatus(run, t);
  return <span className={`badge ${TONE_CLASS[tone]}`}>{label}</span>;
}

/** Decodes cleanly when the only problem is a multi-byte character cut by the display cap. */
function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.length <= 65536) return isProbablyText(bytes);
  const probe = bytes.subarray(0, 65536);
  for (let trim = 0; trim <= 3; trim++) {
    if (isProbablyText(probe.subarray(0, probe.length - trim))) return true;
  }
  return false;
}

function BodyView({ bytes, mimeType }: { bytes: Uint8Array; mimeType: string }) {
  const { t } = useI18n();
  const text = useMemo(() => looksLikeText(bytes), [bytes]);
  const prettyKind = useMemo(
    () => (text ? detectPrettyFormat(mimeType, utf8Decode(bytes.subarray(0, 4096))) : 'raw'),
    [text, mimeType, bytes],
  );
  const [mode, setMode] = useState<BodyMode>(() => defaultBodyMode({ isText: text, prettyKind, length: bytes.length }));
  const [textLimit, setTextLimit] = useState(DISPLAY_CAP);
  const [hexStart, setHexStart] = useState(0);

  // Only the visible view is built, and its size budget is applied before any decoding or formatting.
  const view = useMemo(() => {
    if (mode === 'hex') {
      const hex = hexdumpWindow(bytes, hexStart);
      return { body: hex.text, hidden: 0, note: '', window: hex };
    }
    const { shown, hidden } = capBytes(bytes, Math.min(textLimit, bytes.length));
    if (mode === 'pretty' && !prettyAllowed(bytes.length)) {
      return {
        body: utf8Decode(shown),
        hidden,
        note: t('repeater.resp.prettyTooLarge', { limit: formatBytes(PRETTY_BUDGET) }),
        window: null,
      };
    }
    const raw = utf8Decode(shown);
    if (mode === 'raw') return { body: raw, hidden, note: '', window: null };
    const pretty = prettyPrintBody(raw, mimeType);
    return {
      body: pretty.text,
      hidden,
      note: pretty.formatted ? '' : t('repeater.resp.prettyUnformatted'),
      window: null,
    };
  }, [mode, bytes, textLimit, hexStart, mimeType, t]);

  if (bytes.length === 0) return <p className="muted repeater-pad">{t('repeater.resp.noBody')}</p>;

  return (
    <div className="repeater-body">
      <div className="repeater-body-bar">
        <div className="tab-strip" role="tablist" aria-label={t('repeater.resp.bodyAria')} onKeyDown={onTablistKeyDown}>
          {(['raw', 'pretty', 'hex'] as const).map(key => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={mode === key}
              tabIndex={mode === key ? 0 : -1}
              disabled={!text && key !== 'hex'}
              className={`tab-btn ${mode === key ? 'is-active' : ''}`}
              onClick={() => setMode(key)}
            >
              {t(`inspector.tab.${key}`)}
            </button>
          ))}
        </div>
        <span className="muted">
          {formatBytes(bytes.length)}
          {!text && t('repeater.resp.binary')}
        </span>
      </div>
      {view.note && <p className="muted repeater-pad">{view.note}</p>}
      <pre className="repeater-pre mono">{view.body}</pre>
      {view.window && (view.window.start > 0 || view.window.end < view.window.total) && (
        <div className="repeater-more">
          <span className="muted">
            {t('repeater.resp.hexRange', {
              start: view.window.start,
              end: view.window.end - 1,
              total: view.window.total,
            })}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={view.window.start === 0}
            onClick={() => setHexStart(Math.max(0, view.window!.start - HEX_WINDOW_BYTES))}
          >
            {t('repeater.resp.hexPrev', { size: formatBytes(HEX_WINDOW_BYTES) })}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={view.window.end >= view.window.total}
            onClick={() => setHexStart(view.window!.end)}
          >
            {t('repeater.resp.hexNext', { size: formatBytes(HEX_WINDOW_BYTES) })}
          </button>
        </div>
      )}
      {view.hidden > 0 && (
        <div className="repeater-more">
          <span className="muted">{t('repeater.resp.notShown', { size: formatBytes(view.hidden) })}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setTextLimit(prev => nextDisplayLimit(prev, bytes.length, DISPLAY_CAP))}
          >
            {t('repeater.resp.showMore')}
          </button>
        </div>
      )}
    </div>
  );
}

function SetCookieList({ values }: { values: string[] }) {
  return (
    <>
      {values.map((value, index) => (
        <tr key={`sc-${index}`}>
          <th scope="row" className="mono">Set-Cookie</th>
          <td className="mono">{value}</td>
        </tr>
      ))}
    </>
  );
}

export function ResponseView({ run }: { run: RepeaterRun }) {
  const { t, locale } = useI18n();
  const label = localizeRunStatus(run, t);
  const response = run.response;
  const notes = localizeResponseNotes(run, t);
  const mimeType = response ? getHeader(response.headers, 'content-type') ?? '' : '';
  const hasSetCookieHeader = response?.headers.some(h => h.name.toLowerCase() === 'set-cookie') ?? false;
  const extraCookies = response && !hasSetCookieHeader ? response.setCookie ?? [] : [];

  return (
    <div className="repeater-response">
      <div className="repeater-response-head">
        <StatusBadge run={run} />
        {response && <span className="repeater-status-line mono">{statusLine(response)}</span>}
        <span className="mono muted truncate" title={`${run.method} ${run.url}`}>{run.method} {run.url}</span>
      </div>
      <div className="repeater-meta muted">
        <span>{t('repeater.resp.sentAt', { time: formatDateTime(run.startedAt ?? run.createdAt) })}</span>
        {run.startedAt !== undefined && run.endedAt !== undefined && (
          <span>{formatDuration(run.startedAt, run.endedAt)}</span>
        )}
      </div>

      {run.status !== 'completed' && (
        <div
          className={`repeater-banner ${run.status === 'failed' ? 'repeater-banner-danger' : run.status === 'pending' ? 'repeater-banner-info' : 'repeater-banner-warn'}`}
          role={run.status === 'pending' ? 'status' : 'alert'}
        >
          {label.detail}
        </div>
      )}
      {run.status === 'blocked' && run.lintIssues.length > 0 && (
        <ul className="repeater-issues">
          {run.lintIssues.map((issue, index) => (
            <li key={`${issue.code}-${index}`}>
              <span className={`badge ${issue.severity === 'error' ? 'badge-danger' : issue.severity === 'warning' ? 'badge-warn' : 'badge-info'}`}>
                {t(`repeater.sev.${issue.severity}`)}
              </span>
              <span>{translateLintIssue(issue, locale)}</span>
              <span className="mono muted repeater-issue-code">{issue.code}</span>
            </li>
          ))}
        </ul>
      )}

      {response && (
        <>
          {notes.map(note => (
            <div key={note} className="repeater-banner repeater-banner-info">{note}</div>
          ))}
          <section>
            <header className="repeater-section-head">
              <h3>{t('repeater.resp.headers')}</h3>
              <span className="muted">
                {t(response.headersSource === 'webRequest' ? 'repeater.resp.srcWebRequest' : 'repeater.resp.srcFetch')}
              </span>
            </header>
            {response.headers.length === 0 && extraCookies.length === 0 ? (
              <p className="muted repeater-pad">{t('repeater.resp.noHeaders')}</p>
            ) : (
              <table className="repeater-headers">
                <tbody>
                  {response.headers.map((header, index) => (
                    <tr key={`${header.name}-${index}`}>
                      <th scope="row" className="mono">{header.name}</th>
                      <td className="mono">{header.value}</td>
                    </tr>
                  ))}
                  <SetCookieList values={extraCookies} />
                </tbody>
              </table>
            )}
          </section>
          <section>
            <header className="repeater-section-head">
              <h3>{t('repeater.resp.body')}</h3>
              {mimeType && <span className="muted mono truncate">{mimeType}</span>}
            </header>
            {response.body !== undefined ? (
              <BodyView key={run.id} bytes={response.body} mimeType={mimeType} />
            ) : response.bodyState === 'none' ? (
              <p className="muted repeater-pad">{t('repeater.resp.noBody')}</p>
            ) : (
              <p className="muted repeater-pad">{t('repeater.resp.unavailBody')}</p>
            )}
          </section>
        </>
      )}
    </div>
  );
}

export function SentHeaders({ run }: { run: RepeaterRun }) {
  const { t } = useI18n();
  // Header names are case-insensitive, so both sides are compared with lower-case names.
  const typed = useMemo(() => typedHeaderBlock(run.requestRaw, { lowercaseNames: true }), [run.requestRaw]);
  const diff = useMemo(
    () => (run.reportedRequestHeaders
      ? diffLines(typed ?? '', formatHeaderBlock(run.reportedRequestHeaders, { lowercaseNames: true }))
      : null),
    [typed, run.reportedRequestHeaders],
  );
  return (
    <div className="repeater-sent">
      <header className="repeater-section-head">
        <h3>{t('repeater.sent.title')}</h3>
        <span className="muted">{t('repeater.sent.subtitle')}</span>
      </header>
      {typed === null && (
        <div className="repeater-banner repeater-banner-warn">
          {t('repeater.sent.unparsed')}
        </div>
      )}
      {diff === null ? (
        <p className="muted repeater-pad">
          {t('repeater.sent.unavailable')}
        </p>
      ) : (
        <>
          <p className="muted repeater-pad">
            {t('repeater.sent.legend')}
          </p>
          <DiffView ops={diff.ops} truncated={diff.truncated} coarse={diff.coarse} context={1000} emptyText={t('repeater.sent.empty')} />
        </>
      )}
    </div>
  );
}
