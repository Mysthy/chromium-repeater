import { useCallback, useEffect, useRef, useState } from 'react';
import {
  execFindingToRow,
  type ExecFindingRow,
  type HealthResponse,
  type JobState,
  type ScanJobRequest,
  type ToolDescriptor,
} from '../../core/execserver/protocol';
import { connectHistoryPort, sendMessage } from '../lib/runtime';

export type ConnectionStatus = 'idle' | 'checking' | 'ok' | 'error';

export interface ExecConnection {
  status: ConnectionStatus;
  health?: HealthResponse;
  error?: string;
}

export interface ExecLogLine {
  stream: 'stdout' | 'stderr';
  line: string;
  at: number;
}

export interface ExecJobView {
  jobId: string;
  request: ScanJobRequest;
  state: JobState;
  log: ExecLogLine[];
  findings: ExecFindingRow[];
  error?: string;
  /** True once the stream has ended (done, error, or exhausted reconnects). */
  closed: boolean;
}

export interface UseExecServer {
  connection: ExecConnection;
  tools: ToolDescriptor[];
  /** Probe `/health`; pass an override to test a URL/token from the settings form before saving. */
  checkHealth: (override?: { url: string; token: string }) => Promise<void>;
  job: ExecJobView | null;
  running: boolean;
  run: (request: ScanJobRequest) => Promise<void>;
  cancel: () => Promise<void>;
  /** Clear the finished job's log/findings from the panel (does not touch the server). */
  reset: () => void;
}

const MAX_LOG_LINES = 2000;

/**
 * Live state for the execution-server panel. Submitting a job and cancelling go through the service worker; the job's
 * streamed events arrive back over the history port as `exec-job-*` messages and are folded into one job view. Only
 * one job is tracked at a time (the panel runs them one by one), keyed by the id the worker returns.
 */
export function useExecServer(): UseExecServer {
  const [connection, setConnection] = useState<ExecConnection>({ status: 'idle' });
  const [job, setJob] = useState<ExecJobView | null>(null);
  const jobIdRef = useRef<string | null>(null);
  const requestRef = useRef<ScanJobRequest | null>(null);

  const checkHealth = useCallback(async (override?: { url: string; token: string }) => {
    setConnection({ status: 'checking' });
    const res = await sendMessage('execserver/health', override ?? {});
    if (res.ok) setConnection({ status: 'ok', health: res.health });
    else setConnection({ status: 'error', error: res.error });
  }, []);

  useEffect(() => connectHistoryPort({
    onMessage: message => {
      if (message.type === 'exec-job-event' && message.jobId === jobIdRef.current) {
        const event = message.event;
        setJob(prev => {
          if (!prev || prev.jobId !== message.jobId) return prev;
          switch (event.type) {
            case 'status':
              return { ...prev, state: event.state };
            case 'log': {
              const log = [...prev.log, { stream: event.stream, line: event.line, at: event.at }];
              return { ...prev, log: log.length > MAX_LOG_LINES ? log.slice(log.length - MAX_LOG_LINES) : log };
            }
            case 'finding': {
              const target = prev.request.target;
              return { ...prev, findings: [...prev.findings, execFindingToRow(event.finding, target)] };
            }
            case 'done':
              return { ...prev, state: event.state };
          }
        });
      } else if (message.type === 'exec-job-error' && message.jobId === jobIdRef.current) {
        setJob(prev => (prev && prev.jobId === message.jobId ? { ...prev, error: message.error } : prev));
      } else if (message.type === 'exec-job-closed' && message.jobId === jobIdRef.current) {
        setJob(prev => (prev && prev.jobId === message.jobId ? { ...prev, closed: true } : prev));
      }
    },
    // A reconnect means the service worker restarted; a job that was running keeps streaming via server recovery, but
    // if it had already finished we would never see more — leave the view as-is and let the user re-run.
  }), []);

  const run = useCallback(async (request: ScanJobRequest) => {
    requestRef.current = request;
    jobIdRef.current = null;
    setJob(null);
    const res = await sendMessage('execserver/run', { request });
    if (!res.ok) {
      setJob({
        jobId: '', request, state: 'failed', log: [], findings: [], closed: true, error: res.error,
      });
      return;
    }
    jobIdRef.current = res.jobId;
    setJob({ jobId: res.jobId, request, state: 'queued', log: [], findings: [], closed: false });
  }, []);

  const cancel = useCallback(async () => {
    const jobId = jobIdRef.current;
    if (!jobId) return;
    await sendMessage('execserver/cancel', { jobId });
  }, []);

  const reset = useCallback(() => {
    jobIdRef.current = null;
    requestRef.current = null;
    setJob(null);
  }, []);

  const running = job !== null && !job.closed;
  const tools = connection.status === 'ok' && connection.health ? connection.health.tools : [];

  return { connection, tools, checkHealth, job, running, run, cancel, reset };
}
