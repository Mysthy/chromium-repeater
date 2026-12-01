import { useMemo, useState } from 'react';
import { isProbablyText, utf8Decode } from '../../core/bytes';
import { diffLines } from '../../core/diff';
import { getHeader } from '../../core/http/headers';
import type { RepeaterRun } from '../../shared/model';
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
  headersSourceLabel,
  hexdumpWindow,
  nextDisplayLimit,
  prettyAllowed,
  responseNotes,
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
  const { label, tone } = runStatusLabel(run);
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
        note: `Pretty printing is off for bodies over ${formatBytes(PRETTY_BUDGET)}; showing the raw text.`,
        window: null,
      };
    }
    const raw = utf8Decode(shown);
    if (mode === 'raw') return { body: raw, hidden, note: '', window: null };
    const pretty = prettyPrintBody(raw, mimeType);
    return {
      body: pretty.text,
      hidden,
      note: pretty.formatted ? '' : 'This body has no known structured format, or it does not parse; showing it unformatted.',
      window: null,
    };
  }, [mode, bytes, textLimit, hexStart, mimeType]);

  if (bytes.length === 0) return <p className="muted repeater-pad">The response has no body.</p>;

  return (
    <div className="repeater-body">
      <div className="repeater-body-bar">
        <div className="tab-strip" role="tablist" aria-label="Body view" onKeyDown={onTablistKeyDown}>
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
              {key === 'raw' ? 'Raw' : key === 'pretty' ? 'Pretty' : 'Hex'}
            </button>
          ))}
        </div>
        <span className="muted">
          {formatBytes(bytes.length)}
          {!text && ' · binary'}
        </span>
      </div>
      {view.note && <p className="muted repeater-pad">{view.note}</p>}
      <pre className="repeater-pre mono">{view.body}</pre>
      {view.window && (view.window.start > 0 || view.window.end < view.window.total) && (
        <div className="repeater-more">
          <span className="muted">
            Bytes {view.window.start}–{view.window.end - 1} of {view.window.total}.
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={view.window.start === 0}
            onClick={() => setHexStart(Math.max(0, view.window!.start - HEX_WINDOW_BYTES))}
          >
            Previous {formatBytes(HEX_WINDOW_BYTES)}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={view.window.end >= view.window.total}
            onClick={() => setHexStart(view.window!.end)}
          >
            Next {formatBytes(HEX_WINDOW_BYTES)}
          </button>
        </div>
      )}
      {view.hidden > 0 && (
        <div className="repeater-more">
          <span className="muted">{formatBytes(view.hidden)} not shown.</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setTextLimit(prev => nextDisplayLimit(prev, bytes.length, DISPLAY_CAP))}
          >
            Show more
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
  const label = runStatusLabel(run);
  const response = run.response;
  const notes = responseNotes(run);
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
        <span>Sent {formatDateTime(run.startedAt ?? run.createdAt)}</span>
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
                {issue.severity}
              </span>
              <span>{issue.message}</span>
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
              <h3>Headers</h3>
              <span className="muted">{headersSourceLabel(response.headersSource)}</span>
            </header>
            {response.headers.length === 0 && extraCookies.length === 0 ? (
              <p className="muted repeater-pad">No response headers were reported.</p>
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
              <h3>Body</h3>
              {mimeType && <span className="muted mono truncate">{mimeType}</span>}
            </header>
            {response.body !== undefined ? (
              <BodyView key={run.id} bytes={response.body} mimeType={mimeType} />
            ) : response.bodyState === 'none' ? (
              <p className="muted repeater-pad">The response has no body.</p>
            ) : (
              <p className="muted repeater-pad">The body is not available for this response.</p>
            )}
          </section>
        </>
      )}
    </div>
  );
}

export function SentHeaders({ run }: { run: RepeaterRun }) {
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
        <h3>Sent headers as reported by Chrome</h3>
        <span className="muted">Typed on the left, reported by webRequest on the right; header names shown in lower case</span>
      </header>
      {typed === null && (
        <div className="repeater-banner repeater-banner-warn">
          The typed request of this run no longer parses, so every reported header shows as an addition.
        </div>
      )}
      {diff === null ? (
        <p className="muted repeater-pad">
          Chrome did not report sent headers for this run. They are only available after a request was sent.
        </p>
      ) : (
        <>
          <p className="muted repeater-pad">
            Lines starting with <span className="mono">-</span> were typed but not reported;{' '}
            <span className="mono">+</span> lines were added or changed by Chrome.
          </p>
          <DiffView ops={diff.ops} truncated={diff.truncated} coarse={diff.coarse} context={1000} emptyText="No headers." />
        </>
      )}
    </div>
  );
}
