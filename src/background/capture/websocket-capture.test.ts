import { expect, test } from 'vitest';
import { mergeSettings } from '../../shared/settings';
import type { WebSocketConnection, WebSocketFrameRecord } from '../../shared/websocket';
import { WebSocketCapture } from './websocket-capture';

test('per-target socket IDs remain separate and only approved origins enter the log', () => {
  const settings = mergeSettings({
    scope: { include: [{ enabled: true, protocol: 'https', host: 'owned.test' }], exclude: [] },
  });
  const updates: WebSocketConnection[] = [];
  const frames: WebSocketFrameRecord[] = [];
  const socket = new WebSocketCapture('r', 1, 'payload', (connection, frame) => {
    updates.push(connection);
    if (frame) frames.push(frame);
  });
  socket.handle(undefined, 'Network.webSocketCreated', { requestId: 'one', url: 'wss://other.test/' }, 1, settings);
  expect(updates).toEqual([]);
  for (const id of [undefined, 'child']) {
    socket.handle(id, 'Network.webSocketCreated', { requestId: 'one', url: 'wss://owned.test/?token=hidden' }, 2, settings);
    socket.handle(id, 'Network.webSocketFrameReceived', { requestId: 'one', response: { opcode: 2, payloadData: 'AP8=' } }, 3, settings);
  }
  expect(frames.map(f => f.sequence)).toEqual([1, 1]);
  expect(frames[0].connectionId).not.toEqual(frames[1].connectionId);
  expect(frames[0].payload).toEqual(Uint8Array.of(0, 255));
  expect(JSON.stringify(updates)).not.toContain('token=hidden');
  socket.endChild('child', 4);
  socket.endAll('tab-closed', 5);
  expect(updates.slice(-2).map(s => s.status)).toEqual(['interrupted', 'tab-closed']);
});

test('metadata mode skips content and clear does not revive a previously observed socket', () => {
  const settings = mergeSettings();
  const frames: WebSocketFrameRecord[] = [];
  const socket = new WebSocketCapture('r', 2, 'metadata', (_, frame) => { if (frame) frames.push(frame); });
  socket.handle(undefined, 'Network.webSocketCreated', { requestId: 'one', url: 'ws://owned.test/' }, 1, settings);
  const event = { requestId: 'one', response: { opcode: 1, payloadData: 'é' } };
  socket.handle(undefined, 'Network.webSocketFrameSent', event, 2, settings);
  socket.clear();
  socket.handle(undefined, 'Network.webSocketFrameSent', event, 3, settings);
  expect(frames).toHaveLength(1);
  expect(frames[0]).toMatchObject({ size: 2, direction: 'sent', payloadState: 'metadata' });
  expect(frames[0].payload).toBeUndefined();
});
