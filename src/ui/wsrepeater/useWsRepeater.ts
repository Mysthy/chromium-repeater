import { useCallback, useEffect, useState } from 'react';
import type { WsFrameKind } from '../../core/wsrepeater/frame';
import type { WsRepeaterSession } from '../../shared/wsrepeater';
import { connectHistoryPort, sendMessage } from '../lib/runtime';

export interface UseWsRepeater {
  sessions: WsRepeaterSession[];
  error: string | null;
  clearError: () => void;
  open: (url: string) => Promise<string | null>;
  send: (sessionId: string, kind: WsFrameKind, data: string) => Promise<boolean>;
  close: (sessionId: string) => Promise<void>;
}

/** Live WebSocket Repeater state: pulls a snapshot and re-pulls whenever the worker broadcasts a change. */
export function useWsRepeater(): UseWsRepeater {
  const [sessions, setSessions] = useState<WsRepeaterSession[]>([]);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const res = await sendMessage('wsrepeater/state');
    if (res.ok) setSessions(res.sessions);
  }, []);

  useEffect(() => {
    void refresh();
    return connectHistoryPort({
      onMessage: (message) => { if (message.type === 'wsrepeater-changed') void refresh(); },
      onReconnect: () => void refresh(),
    });
  }, [refresh]);

  const open = useCallback(async (url: string): Promise<string | null> => {
    setError(null);
    const res = await sendMessage('wsrepeater/open', { url });
    if (!res.ok) { setError(res.error); return null; }
    await refresh();
    return res.sessionId;
  }, [refresh]);

  const send = useCallback(async (sessionId: string, kind: WsFrameKind, data: string): Promise<boolean> => {
    setError(null);
    const res = await sendMessage('wsrepeater/send', { sessionId, kind, data });
    if (!res.ok) { setError(res.error); return false; }
    return true;
  }, []);

  const close = useCallback(async (sessionId: string): Promise<void> => {
    await sendMessage('wsrepeater/close', { sessionId });
    await refresh();
  }, [refresh]);

  return { sessions, error, clearError: () => setError(null), open, send, close };
}
