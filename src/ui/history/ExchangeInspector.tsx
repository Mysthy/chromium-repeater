import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { hexdump, isProbablyText, utf8Decode } from '../../core/bytes';
import { getHeader } from '../../core/http/headers';
import type { Header } from '../../core/http/types';
import { getBody, getExchange, putRepeaterTab } from '../../shared/db';
import type { BodyInfo, Exchange } from '../../shared/model';
import { openRepeaterTab } from '../app/events';
import { formatBytes, formatDateTime, getGapInfo, getWireStatus } from '../lib/format';
import { prettyPrintBody } from './pretty';
import {
  buildRepeaterRequest,
  buildRepeaterTarget,
  buildRepeaterTitle,
  buildRequestRaw,
  buildResponseRaw,
  collectSensitiveHeaders,
  expandMultilineSetCookieHeaders,
  explainBodyState,
  formatHeaderProvenance,
  maskHeaderForDisplay,
  secretFieldKey,
  type HeaderProvenanceSource,
} from './raw';

type InspectorTab = 'raw' | 'pretty' | 'hex' | 'headers';

export interface ExchangeInspectorProps {
  selectedId: string | null;
  selectedVersion: number;
}

const DEFAULT_HEX_MAX_BYTES = 64 * 1024;
const DEFAULT_TEXT_DISPLAY_CHARS = 512 * 1024;

interface MessagePaneProps {
  exchangeId: string;
  part: 'request' | 'response';
  title: string;
  headers: readonly Header[];
  headersSource: HeaderProvenanceSource;
  bodyInfo: BodyInfo;
  bodyBytes: Uint8Array | undefined;
  mimeType: string;
  rawTextMasked: string;
  /** Built lazily, only when the user explicitly copies the raw text including secrets. */
  getRawTextUnmasked: () => string;
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  revealedKeys: ReadonlySet<string>;
  onToggleReveal: (key: string) => void;
  onCopyRaw: (text: string, label: string) => void;
  extraActions?: ReactNode;
}

function MessagePane(props: MessagePaneProps) {
  const {
    exchangeId,
    part,
    title,
    headers,
    headersSource,
    bodyInfo,
    bodyBytes,
    mimeType,
    rawTextMasked,
    getRawTextUnmasked,
    activeTab,
    onTabChange,
    revealedKeys,
    onToggleReveal,
    onCopyRaw,
    extraActions,
  } = props;

  const [hexLimit, setHexLimit] = useState(DEFAULT_HEX_MAX_BYTES);
  const [rawDisplayLimit, setRawDisplayLimit] = useState(DEFAULT_TEXT_DISPLAY_CHARS);
  const [prettyDisplayLimit, setPrettyDisplayLimit] = useState(DEFAULT_TEXT_DISPLAY_CHARS);

  useEffect(() => {
    setHexLimit(DEFAULT_HEX_MAX_BYTES);
    setRawDisplayLimit(DEFAULT_TEXT_DISPLAY_CHARS);
    setPrettyDisplayLimit(DEFAULT_TEXT_DISPLAY_CHARS);
  }, [exchangeId]);

  const expandedHeaders = useMemo(
    () => expandMultilineSetCookieHeaders(headers),
    [headers],
  );

  const sensitiveFields = useMemo(
    () => collectSensitiveHeaders(expandedHeaders, part),
    [expandedHeaders, part],
  );

  const prettyResult = useMemo(() => {
    if (activeTab !== 'pretty') return null;
    if (!bodyBytes || bodyBytes.byteLength === 0) return null;
    if (!isProbablyText(bodyBytes)) {
      return { format: 'raw' as const, text: `<binary ${bodyBytes.byteLength} bytes>`, formatted: false };
    }
    return prettyPrintBody(utf8Decode(bodyBytes), mimeType);
  }, [activeTab, bodyBytes, mimeType]);

  const hexText = useMemo(() => {
    if (activeTab !== 'hex') return '';
    if (!bodyBytes || bodyBytes.byteLength === 0) return '';
    return hexdump(bodyBytes, { width: 16, maxBytes: hexLimit });
  }, [activeTab, bodyBytes, hexLimit]);

  const rawTruncated = rawTextMasked.length > rawDisplayLimit;
  const displayedRaw = useMemo(
    () => (rawTruncated ? rawTextMasked.slice(0, rawDisplayLimit) : rawTextMasked),
    [rawTextMasked, rawTruncated, rawDisplayLimit],
  );

  const prettyFullText = prettyResult?.text ?? '';
  const prettyTruncated = prettyFullText.length > prettyDisplayLimit;
  const displayedPretty = useMemo(
    () => (prettyTruncated ? prettyFullText.slice(0, prettyDisplayLimit) : prettyFullText),
    [prettyFullText, prettyTruncated, prettyDisplayLimit],
  );

  const provenance = formatHeaderProvenance(headersSource);
  const showBodyBanner = bodyInfo.state !== 'captured'
    ? (bodyInfo.state !== 'none' || activeTab === 'pretty' || activeTab === 'hex')
    : Boolean(bodyInfo.truncated);

  return (
    <div className="inspector-pane">
      <div className="inspector-pane-head">
        <div className="inspector-pane-title-row">
          <span className="pane-title">{title}</span>
          <div className="tab-strip" role="tablist">
            {(['raw', 'pretty', 'hex', 'headers'] as const).map(tab => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                className={`tab-btn ${activeTab === tab ? 'is-active' : ''}`}
                onClick={() => onTabChange(tab)}
              >
                {tab[0].toUpperCase() + tab.slice(1)}
              </button>
            ))}
          </div>
          <div className="pane-actions">
            {extraActions}
            <button
              type="button"
              className="btn btn-sm"
              title="Copies the full unmasked raw HTTP message, including Authorization, Cookie, and other secrets."
              onClick={() => onCopyRaw(getRawTextUnmasked(), `Copied raw ${part}`)}
            >
              Copy raw (includes secrets)
            </button>
          </div>
        </div>
        <div className="provenance-line">{provenance}</div>
      </div>

      {showBodyBanner && (
        <div className={`body-state-banner state-${bodyInfo.state}`}>
          {explainBodyState(bodyInfo)}
        </div>
      )}

      {activeTab === 'raw' && (
        <div className="inspector-body">
          {sensitiveFields.length > 0 && (
            <div className="secrets-strip">
              <span className="secrets-strip-label">Secrets masked:</span>
              {sensitiveFields.map(field => {
                const revealed = revealedKeys.has(field.key);
                return (
                  <button
                    key={field.key}
                    type="button"
                    className={`btn btn-xs ${revealed ? 'btn-warn' : ''}`}
                    onClick={() => onToggleReveal(field.key)}
                  >
                    {revealed ? 'Hide' : 'Reveal'} {field.name}
                  </button>
                );
              })}
            </div>
          )}
          {rawTruncated && (
            <div className="pretty-meta">
              <span>
                Showing {formatBytes(rawDisplayLimit)} of {formatBytes(rawTextMasked.length)} (copy uses full text)
              </span>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => setRawDisplayLimit(prev => prev + DEFAULT_TEXT_DISPLAY_CHARS)}
              >
                Show more (+512 KB)
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => setRawDisplayLimit(rawTextMasked.length)}
              >
                Show all
              </button>
            </div>
          )}
          <pre className="code-view mono">{displayedRaw}</pre>
        </div>
      )}

      {activeTab === 'pretty' && (
        <div className="inspector-body">
          {prettyResult ? (
            <>
              <div className="pretty-meta">
                <span>Format: {prettyResult.format}</span>
                <span>MIME: {mimeType || 'unknown'}</span>
                <span>Size: {formatBytes(bodyBytes?.byteLength)}</span>
                {prettyTruncated && (
                  <>
                    <span>
                      Showing {formatBytes(prettyDisplayLimit)} of {formatBytes(prettyFullText.length)}
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setPrettyDisplayLimit(prev => prev + DEFAULT_TEXT_DISPLAY_CHARS)}
                    >
                      Show more (+512 KB)
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setPrettyDisplayLimit(prettyFullText.length)}
                    >
                      Show all
                    </button>
                  </>
                )}
              </div>
              <pre className="code-view mono">{displayedPretty}</pre>
            </>
          ) : (
            <div className="empty-pane">{explainBodyState(bodyInfo)}</div>
          )}
        </div>
      )}

      {activeTab === 'hex' && (
        <div className="inspector-body">
          {bodyBytes && bodyBytes.byteLength > 0 ? (
            <>
              <div className="pretty-meta">
                <span>
                  Showing {formatBytes(Math.min(bodyBytes.byteLength, hexLimit))} of {formatBytes(bodyBytes.byteLength)}
                </span>
                {bodyBytes.byteLength > hexLimit && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setHexLimit(prev => prev + DEFAULT_HEX_MAX_BYTES)}
                  >
                    Load +64 KB
                  </button>
                )}
              </div>
              <pre className="code-view mono">{hexText}</pre>
            </>
          ) : (
            <div className="empty-pane">{explainBodyState(bodyInfo)}</div>
          )}
        </div>
      )}

      {activeTab === 'headers' && (
        <div className="inspector-body">
          {expandedHeaders.length === 0 ? (
            <div className="empty-pane">No headers captured.</div>
          ) : (
            <table className="headers-table mono">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Value</th>
                  <th className="headers-action-col">Secret</th>
                </tr>
              </thead>
              <tbody>
                {expandedHeaders.map((header, idx) => {
                  const key = secretFieldKey(part, idx);
                  const { sensitive, displayValue } = maskHeaderForDisplay(header);
                  const revealed = revealedKeys.has(key);
                  return (
                    <tr key={`${idx}-${header.name}`}>
                      <td className="header-name">{header.name}</td>
                      <td className="header-value">
                        {sensitive && !revealed ? displayValue : header.value}
                      </td>
                      <td className="headers-action-col">
                        {sensitive && (
                          <button
                            type="button"
                            className={`btn btn-xs ${revealed ? 'btn-warn' : ''}`}
                            onClick={() => onToggleReveal(key)}
                          >
                            {revealed ? 'Hide' : 'Reveal'}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}

export function ExchangeInspector(props: ExchangeInspectorProps) {
  const { selectedId, selectedVersion } = props;
  const [exchange, setExchange] = useState<Exchange | null>(null);
  const [requestBodyBytes, setRequestBodyBytes] = useState<Uint8Array | undefined>(undefined);
  const [responseBodyBytes, setResponseBodyBytes] = useState<Uint8Array | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reqTab, setReqTab] = useState<InspectorTab>('raw');
  const [resTab, setResTab] = useState<InspectorTab>('raw');
  const [revealedKeys, setRevealedKeys] = useState<Set<string>>(() => new Set());
  const [feedback, setFeedback] = useState<string | null>(null);
  const [sendingRepeater, setSendingRepeater] = useState(false);

  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, []);

  // Immediately clear all exchange-specific inspector state when switching selection so stale data can never be sent.
  useEffect(() => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setExchange(null);
    setRequestBodyBytes(undefined);
    setResponseBodyBytes(undefined);
    setLoadError(null);
    setRevealedKeys(new Set());
    setFeedback(null);
    setSendingRepeater(false);
    setLoading(Boolean(selectedId));
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadError(null);

    void (async () => {
      try {
        const record = await getExchange(selectedId);
        if (cancelled) return;
        if (!record) {
          setExchange(null);
          setRequestBodyBytes(undefined);
          setResponseBodyBytes(undefined);
          setLoading(false);
          return;
        }
        const [reqBody, resBody] = await Promise.all([
          record.requestBody.state === 'captured' && record.requestBody.bodyId
            ? getBody(record.requestBody.bodyId)
            : Promise.resolve(undefined),
          record.responseBody.state === 'captured' && record.responseBody.bodyId
            ? getBody(record.responseBody.bodyId)
            : Promise.resolve(undefined),
        ]);
        if (cancelled) return;
        setExchange(record);
        setRequestBodyBytes(reqBody?.data);
        setResponseBodyBytes(resBody?.data);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [selectedId, selectedVersion]);

  // Synchronous guard: never render or act on a stale exchange whose id does not match selectedId.
  const activeExchange = exchange && exchange.id === selectedId ? exchange : null;
  const activeReqBytes = activeExchange ? requestBodyBytes : undefined;
  const activeResBytes = activeExchange ? responseBodyBytes : undefined;

  const requestRawMasked = useMemo(
    () => (activeExchange && activeExchange.kind === 'exchange'
      ? buildRequestRaw(activeExchange, activeReqBytes, { redactSecrets: true, revealedKeys })
      : ''),
    [activeExchange, activeReqBytes, revealedKeys],
  );
  const responseRawMasked = useMemo(
    () => (activeExchange && activeExchange.kind === 'exchange'
      ? buildResponseRaw(activeExchange, activeResBytes, { redactSecrets: true, revealedKeys })
      : ''),
    [activeExchange, activeResBytes, revealedKeys],
  );

  const showTransientFeedback = (message: string) => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setFeedback(message);
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      if (mountedRef.current) {
        setFeedback(curr => (curr === message ? null : curr));
      }
    }, 3200);
  };

  const handleToggleReveal = (key: string) => {
    setRevealedKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleCopy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showTransientFeedback(label);
    } catch {
      showTransientFeedback('Clipboard copy failed');
    }
  };

  const handleSendToRepeater = async () => {
    if (!activeExchange || activeExchange.id !== selectedId || activeExchange.kind !== 'exchange' || sendingRepeater) {
      return;
    }
    setSendingRepeater(true);
    try {
      const target = buildRepeaterTarget(activeExchange.url);
      const built = buildRepeaterRequest(activeExchange, activeReqBytes);
      const id = crypto.randomUUID();
      const now = Date.now();
      await putRepeaterTab({
        id,
        title: buildRepeaterTitle(activeExchange),
        order: now,
        raw: built.raw,
        target,
        sourceExchangeId: activeExchange.id,
        createdAt: now,
        updatedAt: now,
      });
      if (!mountedRef.current) return;
      openRepeaterTab(id, built.note);
      showTransientFeedback(built.note ? `Sent to Repeater (${built.note})` : 'Sent to Repeater');
    } catch (err) {
      if (mountedRef.current) {
        showTransientFeedback(err instanceof Error ? err.message : 'Failed to create Repeater tab');
      }
    } finally {
      if (mountedRef.current) {
        setSendingRepeater(false);
      }
    }
  };

  if (!selectedId) {
    return (
      <section className="inspector-empty" aria-label="Exchange inspector">
        Select an exchange in the table above to inspect request and response details.
      </section>
    );
  }

  if (loadError) {
    return (
      <section className="inspector-empty error-text" aria-label="Exchange inspector">
        Failed to load exchange: {loadError}
      </section>
    );
  }

  if (!activeExchange) {
    return (
      <section className="inspector-empty" aria-label="Exchange inspector">
        {loading
          ? 'Loading exchange details...'
          : 'Exchange is no longer in local storage (evicted or cleared).'}
      </section>
    );
  }

  if (activeExchange.kind === 'capture-gap') {
    const gap = getGapInfo(activeExchange);
    return (
      <section className="inspector-gap-view" aria-label="Capture gap details">
        <h3>Capture Gap</h3>
        <p className="gap-reason">{gap.reason}</p>
        <dl className="meta-dl mono">
          <dt>From</dt>
          <dd>{formatDateTime(gap.from)}</dd>
          <dt>To</dt>
          <dd>{gap.to !== undefined ? formatDateTime(gap.to) : 'ongoing'}</dd>
          <dt>Tab</dt>
          <dd>{activeExchange.tabId}</dd>
          <dt>Source</dt>
          <dd>{activeExchange.source}</dd>
          <dt>Recording</dt>
          <dd>{activeExchange.recordingId}</dd>
        </dl>
      </section>
    );
  }

  const reqMime = activeExchange.requestBody.mimeType || getHeader(activeExchange.requestHeaders, 'content-type') || '';
  const resMime = activeExchange.responseBody.mimeType
    || activeExchange.mimeType
    || getHeader(activeExchange.responseHeaders ?? [], 'content-type')
    || '';
  const wireStatus = getWireStatus(activeExchange);

  return (
    <section className="inspector" aria-label="Exchange inspector">
      <div className="inspector-summary-bar">
        <div className="inspector-summary-left mono truncate" title={activeExchange.url}>
          <span className={`method-${activeExchange.method.toLowerCase()}`}>{activeExchange.method}</span>{' '}
          <span>{activeExchange.url}</span>
        </div>
        <div className="inspector-summary-right">
          {activeExchange.status !== undefined && (
            <span className="badge badge-muted mono">
              HTTP {activeExchange.status}
              {activeExchange.flags.includes('not-modified') || (wireStatus !== undefined && wireStatus !== activeExchange.status)
                ? ` (wire ${wireStatus ?? 304})`
                : ''}
            </span>
          )}
          {activeExchange.remoteAddress && (
            <span className="badge badge-muted mono">{activeExchange.remoteAddress}</span>
          )}
          {feedback && <span className="badge badge-info">{feedback}</span>}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleCopy(activeExchange.url, 'Copied URL')}
          >
            Copy URL
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={sendingRepeater}
            onClick={() => void handleSendToRepeater()}
          >
            {sendingRepeater ? 'Sending...' : 'Send to Repeater'}
          </button>
        </div>
      </div>

      <div className="inspector-split">
        <MessagePane
          exchangeId={activeExchange.id}
          part="request"
          title="Request"
          headers={activeExchange.requestHeaders}
          headersSource={activeExchange.requestHeadersSource}
          bodyInfo={activeExchange.requestBody}
          bodyBytes={activeReqBytes}
          mimeType={reqMime}
          rawTextMasked={requestRawMasked}
          getRawTextUnmasked={() => (activeExchange && activeExchange.kind === 'exchange'
            ? buildRequestRaw(activeExchange, activeReqBytes, { redactSecrets: false })
            : '')}
          activeTab={reqTab}
          onTabChange={setReqTab}
          revealedKeys={revealedKeys}
          onToggleReveal={handleToggleReveal}
          onCopyRaw={(text, label) => void handleCopy(text, label)}
        />
        <MessagePane
          exchangeId={activeExchange.id}
          part="response"
          title="Response"
          headers={activeExchange.responseHeaders ?? []}
          headersSource={activeExchange.responseHeadersSource}
          bodyInfo={activeExchange.responseBody}
          bodyBytes={activeResBytes}
          mimeType={resMime}
          rawTextMasked={responseRawMasked}
          getRawTextUnmasked={() => (activeExchange && activeExchange.kind === 'exchange'
            ? buildResponseRaw(activeExchange, activeResBytes, { redactSecrets: false })
            : '')}
          activeTab={resTab}
          onTabChange={setResTab}
          revealedKeys={revealedKeys}
          onToggleReveal={handleToggleReveal}
          onCopyRaw={(text, label) => void handleCopy(text, label)}
        />
      </div>
    </section>
  );
}
