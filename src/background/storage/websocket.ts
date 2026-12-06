import type { IDBPTransaction } from 'idb';
import { webSocketFrameRange, type RepeaterDB } from '../../shared/db';
import { withoutWebSocketPayload, type WebSocketConnection, type WebSocketFrameRecord } from '../../shared/websocket';

export const WS_BYTES_KEY = 'webSocketPayloadBytes';
const JOURNAL_STORES = ['wsConnections', 'wsFrames', 'meta'] as const;
export const HISTORY_WRITE_STORES = ['exchanges', 'bodies', 'recordings', ...JOURNAL_STORES] as const;
type JournalTransaction = IDBPTransaction<RepeaterDB, typeof HISTORY_WRITE_STORES, 'readwrite'>;
const MAX_CONNECTIONS = 500;
const MAX_FRAMES_PER_CONNECTION = 1000;
const MAX_FRAMES = 10_000;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

export async function writeWebSocketJournal(
  tx: JournalTransaction,
  connections: ReadonlyMap<string, WebSocketConnection>,
  frames: readonly WebSocketFrameRecord[],
  cutoff: number,
  bodyLimit: number,
): Promise<boolean> {
  const connectionsStore = tx.objectStore('wsConnections');
  const frameStore = tx.objectStore('wsFrames');
  const meta = tx.objectStore('meta');
  const previous = (await meta.get(WS_BYTES_KEY))?.value;
  let bytes = typeof previous === 'number' ? previous : 0;
  let changed = false;

  async function deleteFrames(range: IDBKeyRange, index?: 'by-time', limit = Number.POSITIVE_INFINITY) {
    let cursor = await (index ? frameStore.index(index).openCursor(range) : frameStore.openCursor(range));
    while (cursor && limit-- > 0) {
      bytes -= cursor.value.payload?.byteLength ?? 0;
      await cursor.delete();
      changed = true;
      cursor = await cursor.continue();
    }
  }

  for (const connection of connections.values()) await connectionsStore.put(connection);
  for (const frame of frames) {
    if (!connections.has(frame.connectionId)) continue;
    const old = await frameStore.get([frame.connectionId, frame.sequence]);
    bytes += (frame.payload?.byteLength ?? 0) - (old?.payload?.byteLength ?? 0);
    await frameStore.put(frame);
  }
  changed = connections.size > 0;

  for (const connection of connections.values()) {
    const firstKept = connection.observedFrames - MAX_FRAMES_PER_CONNECTION + 1;
    if (firstKept > 1) await deleteFrames(webSocketFrameRange(connection.id, firstKept));
  }
  let excessConnections = await connectionsStore.count() - MAX_CONNECTIONS;
  let connection = await connectionsStore.index('by-activity').openCursor();
  while (connection && (connection.key < cutoff || excessConnections > 0)) {
    await deleteFrames(webSocketFrameRange(connection.primaryKey));
    await connection.delete();
    excessConnections--;
    changed = true;
    connection = await connection.continue();
  }

  if (cutoff > 0) await deleteFrames(IDBKeyRange.upperBound(cutoff, true), 'by-time');
  const excessFrames = await frameStore.count() - MAX_FRAMES;
  if (excessFrames > 0) {
    await deleteFrames(IDBKeyRange.lowerBound(0), 'by-time', excessFrames);
  }

  const maxBytes = Math.min(MAX_PAYLOAD_BYTES, bodyLimit);
  if (bytes > maxBytes) {
    let cursor = await frameStore.index('by-payload').openCursor();
    while (cursor && bytes > maxBytes) {
      bytes -= cursor.value.payload?.byteLength ?? 0;
      await cursor.update(withoutWebSocketPayload(cursor.value, 'evicted'));
      changed = true;
      cursor = await cursor.continue();
    }
  }
  if (changed) await meta.put({ key: WS_BYTES_KEY, value: Math.max(0, bytes) });
  return changed;
}
