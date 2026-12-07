import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_SCOPE, type Scope } from '../../core/scope';
import type { PortMessage } from '../../shared/messages';
import { WsRepeaterService, type WsSocket } from './service';

class FakeSocket implements WsSocket {
  binaryType = 'blob';
  sent: Array<string | ArrayBufferView> = [];
  closed = false;
  onopen: ((e: unknown) => void) | null = null;
  onclose: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  send(data: string | ArrayBufferView) { this.sent.push(data); }
  close() { this.closed = true; this.onclose?.({}); }
  // test triggers
  fireOpen() { this.onopen?.({}); }
  fireMessage(data: unknown) { this.onmessage?.({ data }); }
  fireError() { this.onerror?.({}); }
}

const broadcast = vi.fn<(m: PortMessage) => void>();

function make(scope: Scope = EMPTY_SCOPE, granted = true) {
  let socket!: FakeSocket;
  const svc = new WsRepeaterService({
    getSettings: () => ({ scope }), broadcast, now: () => 1,
    hasHostPermission: async () => granted,
    createSocket: () => (socket = new FakeSocket()),
  });
  return { svc, socket: () => socket };
}

beforeEach(() => vi.resetAllMocks());

describe('WsRepeaterService', () => {
  it('opens a session, goes open, and sends a text frame', async () => {
    const { svc, socket } = make();
    const { sessionId } = await svc.open('wss://owned.test/socket');
    expect(socket().binaryType).toBe('arraybuffer');
    expect(svc.snapshot()[0].status).toBe('connecting');

    socket().fireOpen();
    expect(svc.snapshot()[0].status).toBe('open');

    svc.send(sessionId, 'text', 'hello');
    expect(socket().sent).toEqual(['hello']);
    const frames = svc.snapshot()[0].frames;
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ direction: 'sent', kind: 'text', preview: 'hello', size: 5 });
  });

  it('sends a binary frame as raw bytes', async () => {
    const { svc, socket } = make();
    const { sessionId } = await svc.open('wss://owned.test/s');
    socket().fireOpen();
    svc.send(sessionId, 'binary', 'deadbeef');
    expect(socket().sent[0]).toBeInstanceOf(Uint8Array);
    expect([...(socket().sent[0] as Uint8Array)]).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(svc.snapshot()[0].frames[0]).toMatchObject({ kind: 'binary', preview: 'deadbeef' });
  });

  it('records received text and binary frames', async () => {
    const { svc, socket } = make();
    await svc.open('wss://owned.test/s');
    socket().fireOpen();
    socket().fireMessage('pong');
    socket().fireMessage(new TextEncoder().encode('\x01\x02').buffer);
    const frames = svc.snapshot()[0].frames;
    expect(frames.map(f => [f.direction, f.kind, f.preview])).toEqual([
      ['received', 'text', 'pong'],
      ['received', 'binary', '0102'],
    ]);
  });

  it('refuses a non-ws URL and an out-of-scope URL', async () => {
    const { svc } = make({ include: [{ enabled: true, protocol: 'https', host: 'owned.test' }], exclude: [] });
    await expect(svc.open('https://owned.test')).rejects.toThrow(/ws:\/\//);
    await expect(svc.open('wss://evil.test/s')).rejects.toThrow(/out of scope/);
    // in-scope wss is accepted
    await expect(svc.open('wss://owned.test/s')).resolves.toHaveProperty('sessionId');
  });

  it('refuses send on a session that is not open, and bad hex', async () => {
    const { svc, socket } = make();
    const { sessionId } = await svc.open('wss://owned.test/s');
    expect(() => svc.send(sessionId, 'text', 'x')).toThrow(/not open/);
    socket().fireOpen();
    expect(() => svc.send(sessionId, 'binary', 'nothex')).toThrow(/hex/);
    expect(() => svc.send('missing', 'text', 'x')).toThrow(/Unknown/);
  });

  it('close marks the session closed', async () => {
    const { svc, socket } = make();
    const { sessionId } = await svc.open('wss://owned.test/s');
    socket().fireOpen();
    svc.close(sessionId);
    expect(socket().closed).toBe(true);
    expect(svc.snapshot()[0].status).toBe('closed');
  });

  it('an error marks the session failed', async () => {
    const { svc, socket } = make();
    await svc.open('wss://owned.test/s');
    socket().fireError();
    expect(svc.snapshot()[0]).toMatchObject({ status: 'failed', lastError: 'WebSocket error' });
  });

  it('refuses a host the user has not granted, without opening a socket', async () => {
    const created = vi.fn();
    const svc = new WsRepeaterService({
      getSettings: () => ({ scope: EMPTY_SCOPE }), broadcast, now: () => 1,
      hasHostPermission: async () => false,
      createSocket: () => { created(); return new FakeSocket(); },
    });
    await expect(svc.open('ws://127.0.0.1:9000/')).rejects.toThrow(/access/);
    expect(created).not.toHaveBeenCalled();
  });

  it('caps the preview of a huge incoming binary frame', async () => {
    const { svc, socket } = make();
    await svc.open('wss://owned.test/s');
    socket().fireOpen();
    socket().fireMessage(new Uint8Array(5_000_000).buffer);
    const frame = svc.snapshot()[0].frames[0];
    expect(frame.size).toBe(5_000_000);
    expect(frame.preview.length).toBeLessThanOrEqual(4096);
  });
});
