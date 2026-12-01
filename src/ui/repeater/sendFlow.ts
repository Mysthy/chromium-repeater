import type { RepeaterTab } from '../../shared/model';

/** One send at a time. Taken synchronously in the click handler, so a double click or a held key cannot pass it twice. */
export interface SendGuard {
  tryAcquire(): boolean;
  release(): void;
  readonly busy: boolean;
}

export function createSendGuard(): SendGuard {
  let busy = false;
  return {
    tryAcquire() {
      if (busy) return false;
      busy = true;
      return true;
    },
    release() {
      busy = false;
    },
    get busy() {
      return busy;
    },
  };
}

export type SendPhase = 'asking' | 'sending';

export type SendOutcome =
  | { kind: 'sent'; tabId: string; runId: string }
  | { kind: 'denied'; tabId: string }
  /** The tab was closed while Chrome was asking for access. */
  | { kind: 'cancelled'; tabId: string }
  /** The service worker refused to take the request. */
  | { kind: 'rejected'; tabId: string; error: string }
  | { kind: 'failed'; tabId: string; error: string };

export interface SendDeps {
  /** Must call chrome.permissions.request itself (it needs the user gesture); resolves true when access is held. */
  requestAccess: (pattern: string) => Promise<boolean>;
  isTabOpen: (tabId: string) => boolean;
  /** Best effort: the run stores its own copy of the request, so a failed save does not stop the send. */
  persist: (tabId: string) => Promise<unknown>;
  send: (tab: RepeaterTab) => Promise<{ ok: true; runId: string } | { ok: false; error: string }>;
  onPhase?: (phase: SendPhase | null) => void;
}

const errorText = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

/**
 * Starts a send for the snapshot `tab`. Returns null when another send is in flight. Otherwise the host-access
 * request is made synchronously (inside the click's user gesture) every time: Chrome resolves it without a prompt
 * while the access is held, and prompts again if the user revoked it, so a cached grant is never trusted.
 */
export function startSend(guard: SendGuard, deps: SendDeps, tab: RepeaterTab, pattern: string): Promise<SendOutcome> | null {
  if (!guard.tryAcquire()) return null;
  let access: Promise<boolean>;
  try {
    deps.onPhase?.('asking');
    access = deps.requestAccess(pattern);
  } catch (err) {
    access = Promise.reject(err);
  }
  return (async (): Promise<SendOutcome> => {
    try {
      let granted: boolean;
      try {
        granted = await access;
      } catch (err) {
        return { kind: 'failed', tabId: tab.id, error: errorText(err, 'Chrome could not ask for host access.') };
      }
      if (!granted) return { kind: 'denied', tabId: tab.id };
      if (!deps.isTabOpen(tab.id)) return { kind: 'cancelled', tabId: tab.id };
      deps.onPhase?.('sending');
      await deps.persist(tab.id).catch(() => undefined);
      const res = await deps.send(tab);
      return res.ok
        ? { kind: 'sent', tabId: tab.id, runId: res.runId }
        : { kind: 'rejected', tabId: tab.id, error: res.error };
    } catch (err) {
      return { kind: 'failed', tabId: tab.id, error: errorText(err, 'The request could not be sent.') };
    } finally {
      guard.release();
      deps.onPhase?.(null);
    }
  })();
}
