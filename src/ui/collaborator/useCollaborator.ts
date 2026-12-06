import { useCallback, useEffect, useState } from 'react';
import type { CollaboratorState } from '../../shared/collaborator';
import { connectHistoryPort, sendMessage } from '../lib/runtime';

const EMPTY_STATE: CollaboratorState = {
  configured: false,
  baseDomain: '',
  serverUrl: '',
  payloads: [],
  interactions: [],
};

export interface UseCollaborator {
  state: CollaboratorState;
  error: string | null;
  clearError: () => void;
  generate: () => Promise<void>;
  poll: () => Promise<void>;
}

/**
 * Live Collaborator state: pulls a snapshot and re-pulls whenever the worker broadcasts a change. Offline the state
 * is never configured and interactions stay empty; `generate` still mints client-side payloads.
 */
export function useCollaborator(): UseCollaborator {
  const [state, setState] = useState<CollaboratorState>(EMPTY_STATE);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const res = await sendMessage('collaborator/state');
    if (res.ok) setState(res.state);
  }, []);

  useEffect(() => {
    void refresh();
    return connectHistoryPort({
      onMessage: (message) => { if (message.type === 'collaborator-changed') void refresh(); },
      onReconnect: () => void refresh(),
    });
  }, [refresh]);

  const generate = useCallback(async () => {
    setError(null);
    const res = await sendMessage('collaborator/generate', {});
    if (!res.ok) { setError(res.error); return; }
    await refresh();
  }, [refresh]);

  const poll = useCallback(async () => {
    setError(null);
    const res = await sendMessage('collaborator/poll');
    if (!res.ok) { setError(res.error); return; }
    await refresh();
  }, [refresh]);

  return { state, error, clearError: () => setError(null), generate, poll };
}
