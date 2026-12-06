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

function make(scope: Scope = EMPTY_SCOPE) {
  let socket!: FakeSocket;
  const svc = new WsRepeaterService({
    getSettings: () => ({ scope }), broadcast, now: () => 1,
    createSocket: () => (socket = new FakeSocket()),
  });
  return { svc, socket: () => socket };
}

beforeEach(() => vi.resetAllMocks());

describe('WsRepeaterService', () => {
  it('opens a session, goes open, and sends a text frame', () => {
    const { svc, socket } = make();
    const { sessionId } = svc.open('wss://owned.test/socket');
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

  it('sends a binary frame as raw bytes', () => {
    const { svc, socket } = make();
    const { sessionId } = svc.open('wss://owned.test/s');
    socket().fireOpen();
    svc.send(sessionId, 'binary', 'deadbeef');
    expect(socket().sent[0]).toBeInstanceOf(Uint8Array);
    expect([...(socket().sent[0] as Uint8Array)]).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(svc.snapshot()[0].frames[0]).toMatchObject({ kind: 'binary', preview: 'deadbeef' });
  });

  it('records received text and binary frames', () => {
    const { svc, socket } = make();
    svc.open('wss://owned.test/s');
    socket().fireOpen();
    socket().fireMessage('pong');
    socket().fireMessage(new TextEncoder().encode('\x01\x02').buffer);
    const frames = svc.snapshot()[0].frames;
    expect(frames.map(f => [f.direction, f.kind, f.preview])).toEqual([
      ['received', 'text', 'pong'],
      ['received', 'binary', '0102'],
    ]);
  });

  it('refuses a non-ws URL and an out-of-scope URL', () => {
    const { svc } = make({ include: [{ enabled: true, protocol: 'https', host: 'owned.test' }], exclude: [] });
    expect(() => svc.open('https://owned.test')).toThrow(/ws:\/\//);
    expect(() => svc.open('wss://evil.test/s')).toThrow(/out of scope/);
    // in-scope wss is accepted
    expect(() => svc.open('wss://owned.test/s')).not.toThrow();
  });

  it('refuses send on a session that is not open, and bad hex', () => {
    const { svc, socket } = make();
    const { sessionId } = svc.open('wss://owned.test/s');
    expect(() => svc.send(sessionId, 'text', 'x')).toThrow(/not open/);
    socket().fireOpen();
    expect(() => svc.send(sessionId, 'binary', 'nothex')).toThrow(/hex/);
    expect(() => svc.send('missing', 'text', 'x')).toThrow(/Unknown/);
  });

  it('close marks the session closed', () => {
    const { svc, socket } = make();
    const { sessionId } = svc.open('wss://owned.test/s');
    socket().fireOpen();
    svc.close(sessionId);
    expect(socket().closed).toBe(true);
    expect(svc.snapshot()[0].status).toBe('closed');
  });

  it('an error marks the session failed', () => {
    const { svc, socket } = make();
    svc.open('wss://owned.test/s');
    socket().fireError();
    expect(svc.snapshot()[0]).toMatchObject({ status: 'failed', lastError: 'WebSocket error' });
  });
});
