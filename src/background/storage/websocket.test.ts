import 'fake-indexeddb/auto';
import { deleteDB } from 'idb';
import { afterEach, expect, test } from 'vitest';
import { DB_NAME, closeSharedDb, getWebSocketFrame, listWebSocketConnections, listWebSocketFrames } from '../../shared/db';
import { mergeSettings } from '../../shared/settings';
import type { WebSocketConnection, WebSocketFrameRecord } from '../../shared/websocket';
import { StorageWriter } from './writer';

const now = 175_000_000_000;
const socket: WebSocketConnection = {
  id: 'socket', recordingId: 'r', tabId: 7, url: 'ws://example.test/',
  startedAt: now, lastActivityAt: now, status: 'open', mode: 'payload', observedFrames: 0,
};

afterEach(async () => {
  await closeSharedDb();
  await deleteDB(DB_NAME);
});

function frame(sequence: number): WebSocketFrameRecord {
  return {
    connectionId: socket.id, sequence, at: now + sequence, direction: 'received', opcode: 2,
    size: 2, payloadState: 'captured', payload: Uint8Array.of(1, 2), payloadAt: now + sequence,
  };
}

test('records an independent ordered journal and evicts payloads without dropping their metadata', async () => {
  const settings = { ...mergeSettings(), maxBodyStoreBytes: 4 };
  const writer = new StorageWriter({ getSettings: () => settings, broadcast: () => {}, now: () => now + 10 });
  try {
    for (let seq = 1; seq <= 3; seq++) {
      writer.putWebSocket({ ...socket, observedFrames: seq, lastActivityAt: now + seq }, frame(seq));
    }
    await writer.flush();
    expect(await getWebSocketFrame(socket.id, 1)).toMatchObject({ size: 2, payloadState: 'evicted' });
    expect((await getWebSocketFrame(socket.id, 1))?.payload).toBeUndefined();
    expect((await getWebSocketFrame(socket.id, 2))?.payload).toEqual(Uint8Array.of(1, 2));
    const page = await listWebSocketFrames(socket.id, undefined, 2);
    expect(page.frames.map(row => row.sequence)).toEqual([3, 2]);
    expect(page.frames.every(row => !('payload' in row))).toBe(true);
    expect(page.hasMore).toBe(true);
    expect((await listWebSocketFrames(socket.id, 2, 2)).frames.map(row => row.sequence)).toEqual([1]);
    await writer.interruptOpenSockets(now + 10);
    expect(await listWebSocketConnections()).toMatchObject([{ status: 'interrupted', endedAt: now + 10 }]);
    await writer.clearAll();
    expect(await listWebSocketConnections()).toEqual([]);
    expect((await listWebSocketFrames(socket.id)).total).toEqual(0);
  } finally {
    await writer.close();
  }
});

test('age retention removes an expired socket and its frame in one journal transaction', async () => {
  const settings = { ...mergeSettings(), metadataRetentionDays: 1 };
  let clock = now;
  const writer = new StorageWriter({ getSettings: () => settings, broadcast: () => {}, now: () => clock });
  try {
    writer.putWebSocket({ ...socket, observedFrames: 1 }, frame(1));
    await writer.flush();
    clock += 2 * 24 * 60 * 60 * 1000;
    await writer.sweepRetention(true);
    expect(await listWebSocketConnections()).toEqual([]);
    expect(await getWebSocketFrame(socket.id, 1)).toBeUndefined();
  } finally {
    await writer.close();
  }
});
