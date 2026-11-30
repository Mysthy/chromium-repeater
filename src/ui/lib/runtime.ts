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

export interface HistoryPortHandlers {
  onMessage: (message: PortMessage) => void;
  onConnect?: () => void;
  onDisconnect?: () => void;
}

export function connectHistoryPort(handlers: HistoryPortHandlers): () => void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.connect) {
    return () => {};
  }

  let disposed = false;
  let port: chrome.runtime.Port | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== null) return;
    const delay = Math.min(3000, 400 * Math.pow(2, attempt));
    attempt = Math.min(attempt + 1, 4);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (disposed) return;
    try {
      const nextPort = chrome.runtime.connect({ name: HISTORY_PORT });
      port = nextPort;
      attempt = 0;
      handlers.onConnect?.();

      const handleMessage = (raw: unknown) => {
        if (disposed || !raw || typeof raw !== 'object') return;
        handlers.onMessage(raw as PortMessage);
      };

      const handleDisconnect = () => {
        if (port === nextPort) port = null;
        handlers.onDisconnect?.();
        scheduleReconnect();
      };

      nextPort.onMessage.addListener(handleMessage);
      nextPort.onDisconnect.addListener(handleDisconnect);
    } catch {
      handlers.onDisconnect?.();
      scheduleReconnect();
    }
  };

  connect();

  return () => {
    disposed = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (port) {
      try {
        port.disconnect();
      } catch {
        // Port already closed.
      }
      port = null;
    }
  };
}
