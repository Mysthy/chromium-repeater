/** Serializable WebSocket Repeater types shared between the service worker and the UI (JSON-safe, no bytes). */

export type WsRepeaterStatus = 'connecting' | 'open' | 'closed' | 'failed';

export interface WsRepeaterFrame {
  /** Per-session monotonic sequence number. */
  seq: number;
  at: number;
  direction: 'sent' | 'received';
  kind: 'text' | 'binary';
  /** True byte length of the frame payload. */
  size: number;
  /** Bounded display text (text as UTF-8, binary as hex). */
  preview: string;
}

export interface WsRepeaterSession {
  id: string;
  /** Redacted target URL. */
  url: string;
  status: WsRepeaterStatus;
  startedAt: number;
  endedAt?: number;
  lastError?: string;
  frames: WsRepeaterFrame[];
}
