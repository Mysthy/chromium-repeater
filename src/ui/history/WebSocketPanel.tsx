import { useEffect, useState } from 'react';
import { hexdump, utf8Decode } from '../../core/bytes';
import { getWebSocketFrame, listWebSocketConnections, listWebSocketFrames } from '../../shared/db';
import type { WebSocketConnection, WebSocketFrameRecord } from '../../shared/websocket';
import { useI18n } from '../i18n';
import { downloadBlob } from '../lib/download';
import { formatBytes, formatDateTime, formatTime } from '../lib/format';

type Page = Awaited<ReturnType<typeof listWebSocketFrames>>;
const PREVIEW_BYTES = 4096;

function socketMetadata(connection: WebSocketConnection, frames: Page['frames'], retained: number) {
  return {
    format: 'chromium-repeater/websocket-metadata/v1',
    connection: {
      tabId: connection.tabId,
      startedAt: connection.startedAt,
      endedAt: connection.endedAt,
      status: connection.status,
      handshakeStatus: connection.handshakeStatus,
      observedFrames: connection.observedFrames,
      retainedFrames: retained,
    },
    frames: frames.map(({ sequence, at, direction, opcode, size, payloadState }) =>
      ({ sequence, at, direction, opcode, size, payloadState })),
  };
}

function saveMetadata(connection: WebSocketConnection, page: Page) {
  const blob = new Blob([JSON.stringify(socketMetadata(connection, page.frames, page.total), null, 2)],
    { type: 'application/json;charset=utf-8' });
  downloadBlob(blob, 'chromium-repeater-websocket.json');
}

export function WebSocketPanel({ version, onClose }: { version: number; onClose: () => void }) {
  const { t } = useI18n();
  const [connections, setConnections] = useState<WebSocketConnection[]>([]);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    void listWebSocketConnections().then(rows => {
      if (!active) return;
      setError(false);
      setConnections(rows.reverse());
    }).catch((reason: unknown) => {
      console.error('[history-websocket] failed to list connections', reason);
      if (active) setError(true);
    });
    return () => { active = false; };
  }, [version]);

  const connection = connections.find(row => row.id === selected) ?? connections[0];

  return (
    <section className="websocket-panel" aria-label={t('ws.title')}>
      <header className="repeater-section-head">
        <h3>{t('ws.title')}</h3>
        <button type="button" className="btn btn-sm" onClick={onClose}>{t('common.close')}</button>
      </header>
      {error && <p role="alert" className="repeater-pad">{t('ws.error')}</p>}
      {connections.length > 0 ? (
        <>
          <label className="repeater-pad websocket-connection-picker">
            {t('ws.connection')}
            <select className="input" value={connection.id} onChange={event => setSelected(event.target.value)}>
              {connections.map(row => <option key={row.id} value={row.id}>
                {formatTime(row.startedAt)} · T{row.tabId} · {row.url}
              </option>)}
            </select>
          </label>
          <SocketFrames key={connection.id} version={version} connection={connection} />
        </>
      ) : !error && <p className="repeater-pad">{t('ws.empty')}</p>}
    </section>
  );
}

function SocketFrames({ connection, version }: { connection: WebSocketConnection; version: number }) {
  const { t } = useI18n();
  const [cursors, setCursors] = useState<number[]>([]);
  const before = cursors.at(-1);
  const [page, setPage] = useState<{ before?: number; value: Page }>();
  const [error, setError] = useState(false);
  const [reveal, setReveal] = useState<number>();
  const [preview, setPreview] = useState<WebSocketFrameRecord>();
  const current = page?.before === before ? page?.value : undefined;

  useEffect(() => {
    let active = true;
    void listWebSocketFrames(connection.id, before).then(value => {
      if (!active) return;
      setError(false);
      setPage({ before, value });
    }).catch((reason: unknown) => {
      console.error('[history-websocket] failed to list frames', { connectionId: connection.id, before }, reason);
      if (active) setError(true);
    });
    return () => { active = false; };
  }, [connection.id, before, version]);

  const available = current?.frames.some(frame => frame.sequence === reveal && frame.payloadState === 'captured');
  useEffect(() => {
    if (reveal === undefined || !available) return;
    let active = true;
    void getWebSocketFrame(connection.id, reveal).then(frame => {
      if (active) setPreview(frame);
    }).catch((reason: unknown) => {
      console.error('[history-websocket] failed to read frame', { connectionId: connection.id, sequence: reveal }, reason);
      if (active) setPreview(undefined);
    });
    return () => { active = false; };
  }, [connection.id, reveal, available]);

  const view = available && preview?.sequence === reveal ? preview : undefined;
  return (
    <>
      <p className="repeater-pad" role="status">
        {t(`ws.status.${connection.status}`)}
        {connection.handshakeStatus !== undefined && ` · HTTP ${connection.handshakeStatus}`}
        {' · '}{formatDateTime(connection.startedAt)}
        {connection.endedAt !== undefined && ` → ${formatDateTime(connection.endedAt)}`}
      </p>
      {error && <p className="repeater-pad" role="alert">{t('ws.error')}</p>}
      {current && <>
        <div className="websocket-page-controls repeater-pad">
          <span>{t('ws.count', { shown: current.total, observed: connection.observedFrames })}</span>
          <button type="button" className="btn btn-sm" disabled={cursors.length === 0}
            onClick={() => { setReveal(undefined); setCursors(items => items.slice(0, -1)); }}>{t('ws.newer')}</button>
          <button type="button" className="btn btn-sm" disabled={!current.hasMore}
            onClick={() => {
              const last = current.frames.at(-1);
              if (last) { setReveal(undefined); setCursors(items => [...items, last.sequence]); }
            }}>{t('ws.older')}</button>
          <button type="button" className="btn btn-sm" onClick={() => saveMetadata(connection, current)}>{t('ws.export')}</button>
        </div>
        <table className="headers-table mono">
          <thead><tr>{(['sequence', 'time', 'direction', 'opcode', 'size', 'payload'] as const).map(key => (
            <th key={key}>{t(`ws.col.${key}`)}</th>
          ))}</tr></thead>
          <tbody>{current.frames.map(frame => (
            <tr key={frame.sequence}>
              <td>{frame.sequence}</td><td>{formatTime(frame.at)}</td>
              <td>{t(`ws.direction.${frame.direction}`)}</td><td>{frame.opcode}</td>
              <td>{formatBytes(frame.size)}</td>
              <td>{frame.payloadState === 'captured' ? (
                <button type="button" className="btn btn-xs" aria-pressed={reveal === frame.sequence}
                  onClick={() => {
                    setPreview(undefined);
                    setReveal(reveal === frame.sequence ? undefined : frame.sequence);
                  }}>
                  {t(reveal === frame.sequence ? 'ws.hide' : 'ws.reveal')}
                </button>
              ) : t(`ws.payload.${frame.payloadState}`)}</td>
            </tr>
          ))}</tbody>
        </table>
        {view?.payload && (
          <div className="repeater-pad">
            {view.payload.byteLength > PREVIEW_BYTES && <p>{t('ws.previewLimit', { size: PREVIEW_BYTES })}</p>}
            <pre className="websocket-payload mono">{view.opcode === 1
              ? utf8Decode(view.payload.subarray(0, PREVIEW_BYTES))
              : hexdump(view.payload, { maxBytes: PREVIEW_BYTES })}</pre>
          </div>
        )}
      </>}
    </>
  );
}
