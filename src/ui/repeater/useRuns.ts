import { useCallback, useEffect, useRef, useState } from 'react';
import { listRunsForTab } from '../../shared/db';
import type { RepeaterRun } from '../../shared/model';
import { connectHistoryPort } from '../lib/runtime';
import { createRunReader } from './runReader';
import { RunsSync } from './runsSync';

export interface RunsState {
  /** Newest first. */
  runs: RepeaterRun[];
  loading: boolean;
  error: string | null;
  /** Re-read one run (e.g. the one a send just created) and merge it into the list. */
  refresh: (runId: string) => void;
}

/**
 * Runs of one Repeater tab. The service worker is the only writer of repeaterRuns and announces progress with
 * 'repeater-run' port messages; see RunsSync for how they are turned into single-run reads.
 */
export function useRuns(tabId: string | null): RunsState {
  const [state, setState] = useState<{ tabId: string | null; runs: RepeaterRun[] }>({ tabId: null, runs: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const syncRef = useRef<RunsSync | null>(null);

  useEffect(() => {
    const reader = createRunReader();
    const sync = new RunsSync({
      listRuns: listRunsForTab,
      getRun: id => reader.get(id),
      onRuns: (id, runs) => setState({ tabId: id, runs }),
      onLoading: setLoading,
      onError: setError,
    });
    syncRef.current = sync;
    const disconnect = connectHistoryPort({
      onMessage: message => {
        if (message.type === 'repeater-run') sync.notify(message);
      },
      onConnect: () => sync.reconnected(),
    });
    return () => {
      disconnect();
      sync.dispose();
      reader.close();
      if (syncRef.current === sync) syncRef.current = null;
    };
  }, []);

  useEffect(() => {
    syncRef.current?.setTab(tabId);
  }, [tabId]);

  const refresh = useCallback((runId: string) => void syncRef.current?.refresh(runId), []);
  // Runs of the tab that was just left must never show for the new one while its first read is running.
  const current = state.tabId === tabId;
  return { runs: current ? state.runs : [], loading: loading || (tabId !== null && !current), error, refresh };
}
