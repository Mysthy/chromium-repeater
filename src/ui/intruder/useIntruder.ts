import { useCallback, useEffect, useRef, useState } from 'react';
import { getIntruderAttack, listIntruderAttacks, listIntruderResults } from '../../shared/db';
import type { PortMessage } from '../../shared/messages';
import type { IntruderAttack, IntruderResult } from '../../shared/model';
import { connectHistoryPort, sendMessage } from '../lib/runtime';

/** Most result rows kept in the DOM for one attack; a larger attack shows the first of them with a notice. */
export const RESULT_RENDER_CAP = 5000;

export interface IntruderState {
  attacks: IntruderAttack[];
  selectedId: string | null;
  results: IntruderResult[];
  select: (id: string | null) => void;
  reload: () => void;
}

const sortAttacks = (a: IntruderAttack[]) => [...a].sort((x, y) => y.createdAt - x.createdAt);
const sortResults = (r: Iterable<IntruderResult>) => [...r].sort((a, b) => a.index - b.index);

/**
 * Streams Intruder attacks and the selected attack's results from IndexedDB. The service worker is the only writer
 * and announces progress with `intruder-progress` / `intruder-result` port messages; the whole list is read on
 * mount and after a reconnect, and a single message merges one attack or one result.
 */
export function useIntruder(): IntruderState {
  const [attacks, setAttacks] = useState<IntruderAttack[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [results, setResults] = useState<IntruderResult[]>([]);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;

  const reloadAttacks = useCallback(() => {
    void listIntruderAttacks().then(list => setAttacks(sortAttacks(list))).catch(() => undefined);
  }, []);

  const loadResults = useCallback((id: string | null) => {
    if (!id) { setResults([]); return; }
    void listIntruderResults(id).then(rows => {
      if (selectedRef.current === id) setResults(sortResults(rows));
    }).catch(() => undefined);
  }, []);

  const select = useCallback((id: string | null) => {
    setSelectedId(id);
    setResults([]);
    loadResults(id);
  }, [loadResults]);

  useEffect(() => {
    reloadAttacks();
    const mergeAttack = (id: string) => void getIntruderAttack(id).then(attack => {
      if (!attack) return;
      setAttacks(prev => sortAttacks([attack, ...prev.filter(a => a.id !== id)]));
    }).catch(() => undefined);

    const disconnect = connectHistoryPort({
      onMessage: (message: PortMessage) => {
        if (message.type === 'intruder-progress') {
          mergeAttack(message.attackId);
        } else if (message.type === 'intruder-result' && message.attackId === selectedRef.current) {
          setResults(prev => {
            const next = prev.filter(r => r.id !== message.result.id);
            next.push(message.result);
            return sortResults(next);
          });
        }
      },
      onConnect: () => { reloadAttacks(); loadResults(selectedRef.current); },
    });
    return disconnect;
  }, [reloadAttacks, loadResults]);

  return { attacks, selectedId, results, select, reload: reloadAttacks };
}

export const intruderControl = {
  pause: (attackId: string) => sendMessage('intruder/pause', { attackId }),
  resume: (attackId: string) => sendMessage('intruder/resume', { attackId }),
  stop: (attackId: string) => sendMessage('intruder/stop', { attackId }),
  remove: (attackId: string) => sendMessage('intruder/delete', { attackId }),
};
