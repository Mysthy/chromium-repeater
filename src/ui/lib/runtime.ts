import { HISTORY_PORT, type PortMessage, type RequestMap } from '../../shared/messages';

type EmptyRequestKey = {
  [K in keyof RequestMap]: keyof RequestMap[K]['request'] extends never ? K : never;
}[keyof RequestMap];

export function sendMessage<K extends EmptyRequestKey>(type: K): Promise<RequestMap[K]['response']>;
export function sendMessage<K extends keyof RequestMap>(
  type: K,
  payload: RequestMap[K]['request'],
): Promise<RequestMap[K]['response']>;
export async function sendMessage<K extends keyof RequestMap>(
  type: K,
  payload?: RequestMap[K]['request'],
): Promise<RequestMap[K]['response']> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return { ok: false, error: 'Chrome runtime messaging is unavailable.' } as RequestMap[K]['response'];
  }
  try {
    const message = payload ? { type, ...payload } : { type };
    const response = (await chrome.runtime.sendMessage(message)) as RequestMap[K]['response'] | undefined;
    if (!response || typeof response !== 'object' || typeof response.ok !== 'boolean') {
      return { ok: false, error: 'No valid response from service worker.' } as RequestMap[K]['response'];
    }
    return response;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message || 'Runtime message failed.' } as RequestMap[K]['response'];
  }
}

export const DEFAULT_RECONNECT_BASE_MS = 400;
export const DEFAULT_RECONNECT_MAX_MS = 10_000;
export const DEFAULT_STABLE_UPTIME_MS = 5_000;

export interface HistoryPortHandlers {
  onMessage: (message: PortMessage) => void;
  onConnect?: (isReconnect: boolean) => void;
  onReconnect?: () => void;
  onDisconnect?: (error?: string) => void;
}

export interface HistoryPortOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  stableUptimeMs?: number;
}

export function connectHistoryPort(
  handlers: HistoryPortHandlers,
  options: HistoryPortOptions = {},
): () => void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.connect) {
    return () => {};
  }

  const baseDelayMs = Math.max(1, options.baseDelayMs ?? DEFAULT_RECONNECT_BASE_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? DEFAULT_RECONNECT_MAX_MS);
  const stableUptimeMs = Math.max(1, options.stableUptimeMs ?? DEFAULT_STABLE_UPTIME_MS);

  let disposed = false;
  let port: chrome.runtime.Port | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let stabilityTimer: ReturnType<typeof setTimeout> | null = null;
  let detachListeners: (() => void) | null = null;
  let attempt = 0;
  let needsReconnectResync = false;

  const clearStabilityTimer = () => {
    if (stabilityTimer !== null) {
      clearTimeout(stabilityTimer);
      stabilityTimer = null;
    }
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const clearListeners = () => {
    if (detachListeners) {
      try {
        detachListeners();
      } catch {
        // Ignore listener removal errors on closed ports.
      }
      detachListeners = null;
    }
  };

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== null) return;
    const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
    attempt = Math.min(attempt + 1, 10);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (disposed) return;
    const isReconnect = needsReconnectResync;
    try {
      const nextPort = chrome.runtime.connect({ name: HISTORY_PORT });
      port = nextPort;
      needsReconnectResync = false;

      clearStabilityTimer();
      // Reset exponential backoff only once the connection survives ~5s uptime or delivers a message.
      stabilityTimer = setTimeout(() => {
        stabilityTimer = null;
        if (!disposed && port === nextPort) {
          attempt = 0;
        }
      }, stableUptimeMs);

      const handleMessage = (raw: unknown) => {
        if (disposed || port !== nextPort) return;
        attempt = 0;
        clearStabilityTimer();
        if (!raw || typeof raw !== 'object') return;
        handlers.onMessage(raw as PortMessage);
      };

      const handleDisconnect = () => {
        // Always read chrome.runtime.lastError so Chrome does not log an unchecked error warning.
        const lastError = chrome.runtime?.lastError?.message;
        if (port !== nextPort) return;
        port = null;
        clearStabilityTimer();
        clearListeners();
        if (disposed) return;
        needsReconnectResync = true;
        handlers.onDisconnect?.(lastError);
        scheduleReconnect();
      };

      nextPort.onMessage.addListener(handleMessage);
      nextPort.onDisconnect.addListener(handleDisconnect);
      detachListeners = () => {
        nextPort.onMessage.removeListener?.(handleMessage);
        nextPort.onDisconnect.removeListener?.(handleDisconnect);
      };

      handlers.onConnect?.(isReconnect);
      if (isReconnect && !disposed) {
        handlers.onReconnect?.();
      }
    } catch (err) {
      needsReconnectResync = true;
      const message = err instanceof Error ? err.message : undefined;
      handlers.onDisconnect?.(message);
      scheduleReconnect();
    }
  };

  connect();

  return () => {
    disposed = true;
    clearReconnectTimer();
    clearStabilityTimer();
    clearListeners();
    if (port) {
      const activePort = port;
      port = null;
      try {
        activePort.disconnect();
      } catch {
        // Port already closed.
      }
    }
  };
}
