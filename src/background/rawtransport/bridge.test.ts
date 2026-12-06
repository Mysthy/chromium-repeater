import { describe, expect, it, vi } from 'vitest';
import { base64Encode } from '../../core/bytes';
import { isValidRawSendRequest, RAW_PROTOCOL_VERSION } from '../../core/rawtransport/protocol';
import { RawTransportBridge, type NativePort } from './bridge';

class FakePort implements NativePort {
  posted: unknown[] = [];
  disconnected = false;
  private messageCbs: Array<(m: unknown) => void> = [];
  private disconnectCbs: Array<() => void> = [];
  onMessage = { addListener: (cb: (m: unknown) => void) => void this.messageCbs.push(cb) };
  onDisconnect = { addListener: (cb: () => void) => void this.disconnectCbs.push(cb) };
  postMessage(message: unknown) { this.posted.push(message); }
  disconnect() { this.disconnected = true; }
  fireMessage(m: unknown) { for (const cb of this.messageCbs) cb(m); }
  fireDisconnect() { for (const cb of this.disconnectCbs) cb(); }
}

const enabled = { rawTransportEnabled: true } as const;
const disabled = { rawTransportEnabled: false } as const;
const base64Body = base64Encode(new TextEncoder().encode('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));

describe('RawTransportBridge capability', () => {
  it('reports disabled when the feature flag is off (never opens a port)', async () => {
    const connectNative = vi.fn();
    const bridge = new RawTransportBridge({ getSettings: () => disabled, connectNative });
    expect(await bridge.capability()).toEqual({ available: false, reason: 'disabled' });
    expect(connectNative).not.toHaveBeenCalled();
  });

  it('reports unsupported when connectNative is unavailable', async () => {
    const bridge = new RawTransportBridge({ getSettings: () => enabled });
    expect(await bridge.capability()).toEqual({ available: false, reason: 'unsupported' });
  });

  it('reports not-installed when the port disconnects immediately', async () => {
    const port = new FakePort();
    const bridge = new RawTransportBridge({
      getSettings: () => enabled, connectNative: () => port, lastError: () => 'host not found',
    });
    const promise = bridge.capability();
    port.fireDisconnect();
    expect(await promise).toEqual({ available: false, reason: 'not-installed', detail: 'host not found' });
    expect(port.disconnected).toBe(true);
  });

  it('reports available when the port answers', async () => {
    const port = new FakePort();
    const bridge = new RawTransportBridge({ getSettings: () => enabled, connectNative: () => port });
    const promise = bridge.capability();
    port.fireMessage({ anything: true });
    expect(await promise).toEqual({ available: true });
  });
});

describe('RawTransportBridge send', () => {
  it('returns disabled/unsupported without building a message', async () => {
    expect(await new RawTransportBridge({ getSettings: () => disabled }).send({
      host: 'h.test', port: 80, tls: false, rawBase64: base64Body,
    })).toEqual({ ok: false, reason: 'disabled' });
  });

  it('posts a valid wire message and resolves with the echoed response', async () => {
    const port = new FakePort();
    const bridge = new RawTransportBridge({
      getSettings: () => enabled, connectNative: () => port, genId: () => 'fixed-id',
    });
    const promise = bridge.send({ host: 'example.com', port: 443, tls: true, rawBase64: base64Body, http2: true });

    expect(port.posted).toHaveLength(1);
    const sent = port.posted[0];
    expect(isValidRawSendRequest(sent)).toBe(true);
    expect(sent).toMatchObject({ id: 'fixed-id', host: 'example.com', port: 443, tls: true, http2: true });

    const responseB64 = base64Encode(new TextEncoder().encode('HTTP/1.1 200 OK\r\n\r\n'));
    port.fireMessage({
      v: RAW_PROTOCOL_VERSION, type: 'raw-result', id: 'fixed-id', ok: true,
      rawBase64: responseB64, timing: { totalMs: 7 },
    });
    expect(await promise).toEqual({ ok: true, rawBase64: responseB64, timing: { totalMs: 7 } });
  });

  it('maps an immediate disconnect to not-installed', async () => {
    const port = new FakePort();
    const bridge = new RawTransportBridge({
      getSettings: () => enabled, connectNative: () => port, lastError: () => 'no host',
    });
    const promise = bridge.send({ host: 'h.test', port: 80, tls: false, rawBase64: base64Body });
    port.fireDisconnect();
    expect(await promise).toEqual({ ok: false, reason: 'not-installed', detail: 'no host' });
  });

  it('rejects invalid input with an error outcome before connecting', async () => {
    const connectNative = vi.fn(() => new FakePort());
    const bridge = new RawTransportBridge({ getSettings: () => enabled, connectNative });
    const outcome = await bridge.send({ host: 'bad host', port: 80, tls: false, rawBase64: base64Body });
    expect(outcome).toMatchObject({ ok: false, reason: 'error' });
    expect(connectNative).not.toHaveBeenCalled();
  });

  it('flags a malformed host response as an error', async () => {
    const port = new FakePort();
    const bridge = new RawTransportBridge({ getSettings: () => enabled, connectNative: () => port });
    const promise = bridge.send({ host: 'h.test', port: 80, tls: false, rawBase64: base64Body });
    port.fireMessage({ not: 'a valid response' });
    expect(await promise).toMatchObject({ ok: false, reason: 'error' });
  });
});
