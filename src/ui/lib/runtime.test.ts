import assert from 'node:assert/strict';
import { afterEach, describe, test, vi } from 'vitest';
import { HISTORY_PORT, type PortMessage } from '../../shared/messages';
import { connectHistoryPort } from './runtime';

interface FakePortController {
  port: chrome.runtime.Port;
  disconnected: boolean;
  emitMessage: (msg: unknown) => void;
  emitDisconnect: (errorMessage?: string) => void;
}

function createFakeChromeRuntime() {
  const ports: FakePortController[] = [];
  let currentLastError: { message: string } | undefined;
  let lastErrorReads = 0;

  const createPort = (name: string): FakePortController => {
    const messageListeners = new Set<(msg: unknown, port: chrome.runtime.Port) => void>();
    const disconnectListeners = new Set<(port: chrome.runtime.Port) => void>();

    const controller: FakePortController = {
      disconnected: false,
      port: null as unknown as chrome.runtime.Port,
      emitMessage(msg: unknown) {
        for (const fn of [...messageListeners]) fn(msg, controller.port);
      },
      emitDisconnect(errorMessage?: string) {
        currentLastError = errorMessage ? { message: errorMessage } : undefined;
        try {
          for (const fn of [...disconnectListeners]) fn(controller.port);
        } finally {
          currentLastError = undefined;
        }
      },
    };

    controller.port = {
      name,
      disconnect() {
        controller.disconnected = true;
      },
      postMessage() {},
      onMessage: {
        addListener(fn: (msg: unknown, port: chrome.runtime.Port) => void) {
          messageListeners.add(fn);
        },
        removeListener(fn: (msg: unknown, port: chrome.runtime.Port) => void) {
          messageListeners.delete(fn);
        },
      } as unknown as chrome.runtime.Port['onMessage'],
      onDisconnect: {
        addListener(fn: (port: chrome.runtime.Port) => void) {
          disconnectListeners.add(fn);
        },
        removeListener(fn: (port: chrome.runtime.Port) => void) {
          disconnectListeners.delete(fn);
        },
      },
    } as unknown as chrome.runtime.Port;

    return controller;
  };

  const runtime = {
    get lastError() {
      lastErrorReads += 1;
      return currentLastError;
    },
    connect(info?: chrome.runtime.ConnectInfo) {
      const ctrl = createPort(info?.name ?? '');
      ports.push(ctrl);
      return ctrl.port;
    },
  };

  return {
    chromeMock: { runtime } as unknown as typeof chrome,
    ports,
    getLastErrorReads: () => lastErrorReads,
  };
}

const g = globalThis as unknown as { chrome?: typeof chrome };
const originalChrome = g.chrome;

afterEach(() => {
  vi.useRealTimers();
  if (originalChrome === undefined) {
    delete g.chrome;
  } else {
    g.chrome = originalChrome;
  }
});

describe('connectHistoryPort with fake chrome', () => {
  test('applies exponential backoff on immediate disconnects, reads lastError, and resets only after a message or 5s uptime', () => {
    vi.useFakeTimers();
    const env = createFakeChromeRuntime();
    g.chrome = env.chromeMock;

    const connectFlags: boolean[] = [];
    const disconnectErrors: Array<string | undefined> = [];
    let reconnectCount = 0;
    const messages: PortMessage[] = [];

    const dispose = connectHistoryPort({
      onConnect: isReconnect => connectFlags.push(isReconnect),
      onReconnect: () => { reconnectCount += 1; },
      onDisconnect: err => disconnectErrors.push(err),
      onMessage: msg => messages.push(msg),
    });

    // Initial connect: not a reconnect.
    assert.equal(env.ports.length, 1);
    assert.equal(env.ports[0].port.name, HISTORY_PORT);
    assert.deepEqual(connectFlags, [false]);
    assert.equal(reconnectCount, 0);

    // Disconnect #1 immediately -> 400ms backoff, reads lastError.
    env.ports[0].emitDisconnect('Service worker terminated');
    assert.ok(env.getLastErrorReads() >= 1);
    assert.deepEqual(disconnectErrors, ['Service worker terminated']);

    vi.advanceTimersByTime(399);
    assert.equal(env.ports.length, 1);
    vi.advanceTimersByTime(1);
    assert.equal(env.ports.length, 2);
    assert.deepEqual(connectFlags, [false, true]);
    assert.equal(reconnectCount, 1);

    // Disconnect #2 immediately (no message, < 5s uptime) -> backoff must grow to 800ms (NOT reset to 400ms!).
    env.ports[1].emitDisconnect('Receiving end does not exist');
    vi.advanceTimersByTime(799);
    assert.equal(env.ports.length, 2);
    vi.advanceTimersByTime(1);
    assert.equal(env.ports.length, 3);
    assert.equal(reconnectCount, 2);

    // Disconnect #3 immediately -> backoff grows to 1600ms.
    env.ports[2].emitDisconnect();
    vi.advanceTimersByTime(1599);
    assert.equal(env.ports.length, 3);
    vi.advanceTimersByTime(1);
    assert.equal(env.ports.length, 4);

    // Now deliver a message on port #4 -> backoff resets back to 400ms!
    env.ports[3].emitMessage({ type: 'capture-state', tabs: [] } satisfies PortMessage);
    assert.equal(messages.length, 1);
    env.ports[3].emitDisconnect('SW restarted');
    vi.advanceTimersByTime(399);
    assert.equal(env.ports.length, 4);
    vi.advanceTimersByTime(1);
    assert.equal(env.ports.length, 5);

    // Immediate disconnect -> 800ms, reconnects port #6.
    env.ports[4].emitDisconnect();
    vi.advanceTimersByTime(799);
    assert.equal(env.ports.length, 5);
    vi.advanceTimersByTime(1);
    assert.equal(env.ports.length, 6);

    // Stay connected for 5000ms uptime without receiving any message -> backoff resets to 400ms!
    vi.advanceTimersByTime(5000);
    env.ports[5].emitDisconnect('Idle stop');
    vi.advanceTimersByTime(399);
    assert.equal(env.ports.length, 6);
    vi.advanceTimersByTime(1);
    assert.equal(env.ports.length, 7);

    dispose();
  });

  test('dispose disconnects active port, cancels pending reconnects, and stops all callbacks', () => {
    vi.useFakeTimers();
    const env = createFakeChromeRuntime();
    g.chrome = env.chromeMock;

    let reconnects = 0;
    let disconnects = 0;
    let msgCount = 0;

    const dispose = connectHistoryPort({
      onReconnect: () => { reconnects += 1; },
      onDisconnect: () => { disconnects += 1; },
      onMessage: () => { msgCount += 1; },
    });

    assert.equal(env.ports.length, 1);

    // Disconnect -> schedules reconnect in 400ms.
    env.ports[0].emitDisconnect('SW restart');
    assert.equal(disconnects, 1);

    // Dispose BEFORE reconnect timer fires.
    dispose();
    vi.advanceTimersByTime(30_000);
    assert.equal(env.ports.length, 1);
    assert.equal(reconnects, 0);

    // Start a second connection and dispose while connected.
    const dispose2 = connectHistoryPort({
      onReconnect: () => { reconnects += 1; },
      onDisconnect: () => { disconnects += 1; },
      onMessage: () => { msgCount += 1; },
    });
    assert.equal(env.ports.length, 2);
    const activePort = env.ports[1];
    dispose2();
    assert.equal(activePort.disconnected, true);

    // Stray events after dispose are ignored and never schedule reconnects.
    activePort.emitMessage({ type: 'cleared' } satisfies PortMessage);
    activePort.emitDisconnect('late disconnect');
    vi.advanceTimersByTime(30_000);
    assert.equal(env.ports.length, 2);
    assert.equal(msgCount, 0);
    assert.equal(disconnects, 1);
  });
});
