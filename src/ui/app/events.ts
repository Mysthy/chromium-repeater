export const EXEC_OPEN_EVENT = 'execserver:open';

/** A request pushed from History/Repeater into the Scanner's execution-server panel (the `focus` is derived there). */
export interface OpenExecTargetDetail {
  method: string;
  /** Absolute http(s) URL, including any query string. */
  url: string;
  headers: { name: string; value: string }[];
  /** Decoded request body, when the request has a textual one. */
  body?: string;
}

// Latch the last pushed target so a panel that is not mounted yet (lazy-loaded Scanner view) can pick it up on mount.
let pendingExecTarget: OpenExecTargetDetail | null = null;

/** Push a request into the execution-server panel and switch to it. The panel reads the latch or this event. */
export function openExecTarget(detail: OpenExecTargetDetail): void {
  pendingExecTarget = detail;
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<OpenExecTargetDetail>(EXEC_OPEN_EVENT, { detail }));
}

/** Subscribe to execution-server open requests (while the panel is mounted). */
export function onOpenExecTarget(handler: (detail: OpenExecTargetDetail) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<OpenExecTargetDetail>).detail;
    if (detail && typeof detail.url === 'string') handler(detail);
  };
  window.addEventListener(EXEC_OPEN_EVENT, listener);
  return () => window.removeEventListener(EXEC_OPEN_EVENT, listener);
}

/** Take and clear the latched target (used by the panel on mount, so a push before it mounted is not lost). */
export function consumePendingExecTarget(): OpenExecTargetDetail | null {
  const detail = pendingExecTarget;
  pendingExecTarget = null;
  return detail;
}

export const REPEATER_OPEN_EVENT = 'repeater:open';

export interface OpenRepeaterTabDetail {
  repeaterTabId: string;
  note?: string;
}

export function openRepeaterTab(repeaterTabId: string, note?: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<OpenRepeaterTabDetail>(REPEATER_OPEN_EVENT, {
      detail: note ? { repeaterTabId, note } : { repeaterTabId },
    }),
  );
}

export function onOpenRepeaterTab(handler: (repeaterTabId: string, note?: string) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<OpenRepeaterTabDetail>).detail;
    if (detail && typeof detail.repeaterTabId === 'string') {
      handler(detail.repeaterTabId, detail.note);
    }
  };
  window.addEventListener(REPEATER_OPEN_EVENT, listener);
  return () => {
    window.removeEventListener(REPEATER_OPEN_EVENT, listener);
  };
}
