export const REPEATER_OPEN_EVENT = 'repeater:open';

export interface OpenRepeaterTabDetail {
  repeaterTabId: string;
}

export function openRepeaterTab(repeaterTabId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<OpenRepeaterTabDetail>(REPEATER_OPEN_EVENT, {
      detail: { repeaterTabId },
    }),
  );
}

export function onOpenRepeaterTab(handler: (repeaterTabId: string) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<OpenRepeaterTabDetail>).detail;
    if (detail && typeof detail.repeaterTabId === 'string') {
      handler(detail.repeaterTabId);
    }
  };
  window.addEventListener(REPEATER_OPEN_EVENT, listener);
  return () => {
    window.removeEventListener(REPEATER_OPEN_EVENT, listener);
  };
}
