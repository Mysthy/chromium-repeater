import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { hexdump, isProbablyText, utf8Decode } from '../../core/bytes';
import { getHeader } from '../../core/http/headers';
import type { Header } from '../../core/http/types';
import { getBody, getExchange, putRepeaterTab } from '../../shared/db';
import type { BodyInfo, Exchange } from '../../shared/model';
import { openRepeaterTab } from '../app/events';
import { formatBytes, formatDateTime, getGapInfo, getWireStatus } from '../lib/format';
import { prettyPrintBody } from './pretty';
import {
  buildRepeaterRequestRaw,
  buildRepeaterTarget,
  buildRepeaterTitle,
  buildRequestRaw,
  buildResponseRaw,
  collectSensitiveHeaders,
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

interface MessagePaneProps {
  part: 'request' | 'response';
  title: string;
  headers: readonly Header[];
  headersSource: HeaderProvenanceSource;
  bodyInfo: BodyInfo;
  bodyBytes: Uint8Array | undefined;
  mimeType: string;
  rawTextMasked: string;
  rawTextUnmasked: string;
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  revealedKeys: ReadonlySet<string>;
  onToggleReveal: (key: string) => void;
  onCopyRaw: (text: string, label: string) => void;
  extraActions?: ReactNode;
}

function MessagePane(props: MessagePaneProps) {
  const {
    part,
    title,
    headers,
    headersSource,
    bodyInfo,
    bodyBytes,
    mimeType,
    rawTextMasked,
    rawTextUnmasked,
    activeTab,
    onTabChange,
    revealedKeys,
    onToggleReveal,
    onCopyRaw,
    extraActions,
  } = props;

  const [hexLimit, setHexLimit] = useState(DEFAULT_HEX_MAX_BYTES);

  useEffect(() => {
    setHexLimit(DEFAULT_HEX_MAX_BYTES);
  }, [rawTextUnmasked]);

  const sensitiveFields = useMemo(
    () => collectSensitiveHeaders(headers, part),
    [headers, part],
  );

  const prettyResult = useMemo(() => {
    if (!bodyBytes || bodyBytes.byteLength === 0) return null;
    if (!isProbablyText(bodyBytes)) {
      return { format: 'raw' as const, text: `<binary ${bodyBytes.byteLength} bytes>`, formatted: false };
    }
    return prettyPrintBody(utf8Decode(bodyBytes), mimeType);
  }, [bodyBytes, mimeType]);

  const hexText = useMemo(() => {
    if (!bodyBytes || bodyBytes.byteLength === 0) return '';
    return hexdump(bodyBytes, { width: 16, maxBytes: hexLimit });
  }, [bodyBytes, hexLimit]);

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
              onClick={() => onCopyRaw(rawTextUnmasked, `Copied raw ${part}`)}
            >
              Copy as raw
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
          <pre className="code-view mono">{rawTextMasked}</pre>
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
              </div>
              <pre className="code-view mono">{prettyResult.text}</pre>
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
          {headers.length === 0 ? (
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
                {headers.map((header, idx) => {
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

  // Reset per-field reveals whenever switching to a different exchange.
  useEffect(() => {
    setRevealedKeys(new Set());
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) {
      setExchange(null);
      setRequestBodyBytes(undefined);
      setResponseBodyBytes(undefined);
      setLoadError(null);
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

  const showTransientFeedback = (message: string) => {
    setFeedback(message);
    setTimeout(() => {
      setFeedback(curr => (curr === message ? null : curr));
    }, 2400);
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
    if (!exchange || exchange.kind !== 'exchange' || sendingRepeater) return;
    setSendingRepeater(true);
    try {
      const id = crypto.randomUUID();
      const now = Date.now();
      await putRepeaterTab({
        id,
        title: buildRepeaterTitle(exchange),
        order: now,
        raw: buildRepeaterRequestRaw(exchange, requestBodyBytes),
        target: buildRepeaterTarget(exchange.url),
        sourceExchangeId: exchange.id,
        createdAt: now,
        updatedAt: now,
      });
      openRepeaterTab(id);
      showTransientFeedback('Sent to Repeater');
    } catch (err) {
      showTransientFeedback(err instanceof Error ? err.message : 'Failed to create Repeater tab');
    } finally {
      setSendingRepeater(false);
    }
  };

  if (!selectedId) {
    return (
      <section className="inspector-empty" aria-label="Exchange inspector">
        Select an exchange in the table above to inspect request and response details.
      </section>
    );
  }

  if (loading && !exchange) {
    return (
      <section className="inspector-empty" aria-label="Exchange inspector">
        Loading exchange details...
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

  if (!exchange) {
    return (
      <section className="inspector-empty" aria-label="Exchange inspector">
        Exchange is no longer in local storage (evicted or cleared).
      </section>
    );
  }

  if (exchange.kind === 'capture-gap') {
    const gap = getGapInfo(exchange);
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
          <dd>{exchange.tabId}</dd>
          <dt>Source</dt>
          <dd>{exchange.source}</dd>
          <dt>Recording</dt>
          <dd>{exchange.recordingId}</dd>
        </dl>
      </section>
    );
  }

  const reqMime = exchange.requestBody.mimeType || getHeader(exchange.requestHeaders, 'content-type') || '';
  const resMime = exchange.responseBody.mimeType
    || exchange.mimeType
    || getHeader(exchange.responseHeaders ?? [], 'content-type')
    || '';

  const requestRawMasked = buildRequestRaw(exchange, requestBodyBytes, {
    redactSecrets: true,
    revealedKeys,
  });
  const requestRawUnmasked = buildRequestRaw(exchange, requestBodyBytes, { redactSecrets: false });
  const responseRawMasked = buildResponseRaw(exchange, responseBodyBytes, {
    redactSecrets: true,
    revealedKeys,
  });
  const responseRawUnmasked = buildResponseRaw(exchange, responseBodyBytes, { redactSecrets: false });
  const wireStatus = getWireStatus(exchange);

  return (
    <section className="inspector" aria-label="Exchange inspector">
      <div className="inspector-summary-bar">
        <div className="inspector-summary-left mono truncate" title={exchange.url}>
          <span className={`method-${exchange.method.toLowerCase()}`}>{exchange.method}</span>{' '}
          <span>{exchange.url}</span>
        </div>
        <div className="inspector-summary-right">
          {exchange.status !== undefined && (
            <span className="badge badge-muted mono">
              HTTP {exchange.status}
              {exchange.flags.includes('not-modified') ? ` (wire ${wireStatus ?? 304})` : ''}
            </span>
          )}
          {exchange.remoteAddress && (
            <span className="badge badge-muted mono">{exchange.remoteAddress}</span>
          )}
          {feedback && <span className="badge badge-info">{feedback}</span>}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleCopy(exchange.url, 'Copied URL')}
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
          part="request"
          title="Request"
          headers={exchange.requestHeaders}
          headersSource={exchange.requestHeadersSource}
          bodyInfo={exchange.requestBody}
          bodyBytes={requestBodyBytes}
          mimeType={reqMime}
          rawTextMasked={requestRawMasked}
          rawTextUnmasked={requestRawUnmasked}
          activeTab={reqTab}
          onTabChange={setReqTab}
          revealedKeys={revealedKeys}
          onToggleReveal={handleToggleReveal}
          onCopyRaw={(text, label) => void handleCopy(text, label)}
        />
        <MessagePane
          part="response"
          title="Response"
          headers={exchange.responseHeaders ?? []}
          headersSource={exchange.responseHeadersSource}
          bodyInfo={exchange.responseBody}
          bodyBytes={responseBodyBytes}
          mimeType={resMime}
          rawTextMasked={responseRawMasked}
          rawTextUnmasked={responseRawUnmasked}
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
