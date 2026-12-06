import { useCallback, useEffect, useState } from 'react';
import type { PortMessage } from '../../shared/messages';
import type { InterceptedRequest, InterceptTabState } from '../../shared/model';
import { connectHistoryPort, sendMessage } from '../lib/runtime';

export interface InterceptView {
  /** enabled flag per recorded tab, as the service worker reports it. */
  tabs: InterceptTabState[];
  /** Paused requests across all tabs, oldest first. */
  pending: InterceptedRequest[];
  reload: () => void;
}

/**
 * Streams intercept state from the service worker: the per-tab armed flag and the queue of paused requests.
 * The worker is the only owner; the whole state is read on mount and after a reconnect, and port messages
 * (`intercept-state`, `intercept-paused`, `intercept-resolved`) keep it live without re-reading everything.
 */
export function useIntercept(): InterceptView {
  const [tabs, setTabs] = useState<InterceptTabState[]>([]);
  const [pending, setPending] = useState<InterceptedRequest[]>([]);

  const reload = useCallback(() => {
    void sendMessage('intercept/state').then(res => {
      if (res.ok) { setTabs(res.tabs); setPending([...res.pending].sort((a, b) => a.pausedAt - b.pausedAt)); }
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    reload();
    const disconnect = connectHistoryPort({
      onMessage: (message: PortMessage) => {
        if (message.type === 'intercept-state') {
          setTabs(message.tabs);
        } else if (message.type === 'intercept-paused') {
          setPending(prev => (prev.some(r => r.id === message.request.id) ? prev : [...prev, message.request]));
        } else if (message.type === 'intercept-resolved') {
          setPending(prev => prev.filter(r => r.id !== message.id));
        }
      },
      onConnect: reload,
    });
    return disconnect;
  }, [reload]);

  return { tabs, pending, reload };
}

export const interceptControl = {
  enable: (tabId: number) => sendMessage('intercept/enable', { tabId }),
  disable: (tabId: number) => sendMessage('intercept/disable', { tabId }),
  forward: (tabId: number, id: string, raw?: string) =>
    sendMessage('intercept/forward', { tabId, id, ...(raw !== undefined ? { raw } : {}) }),
  drop: (tabId: number, id: string) => sendMessage('intercept/drop', { tabId, id }),
  forwardAll: (tabId: number) => sendMessage('intercept/forward-all', { tabId }),
  responseBody: (tabId: number, id: string) => sendMessage('intercept/response-body', { tabId, id }),
};
