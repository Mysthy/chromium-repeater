export type WebSocketMode = 'metadata' | 'payload';
export type WebSocketStatus = 'connecting' | 'open' | 'closed' | 'stopped' | 'tab-closed' | 'interrupted' | 'failed';
export type WebSocketPayloadState = 'metadata' | 'captured' | 'size' | 'budget' | 'evicted' | 'unavailable';

export interface WebSocketConnection {
  id: string;
  recordingId: string;
  tabId: number;
  url: string;
  startedAt: number;
  lastActivityAt: number;
  endedAt?: number;
  status: WebSocketStatus;
  handshakeStatus?: number;
  observedFrames: number;
  mode: WebSocketMode;
}

export interface WebSocketFrameRecord {
  connectionId: string;
  sequence: number;
  at: number;
  direction: 'sent' | 'received';
  opcode: number;
  size: number;
  payloadState: WebSocketPayloadState;
  payload?: Uint8Array;
  payloadAt?: number;
}

export function withoutWebSocketPayload(frame: WebSocketFrameRecord, payloadState: 'evicted' | 'budget'): WebSocketFrameRecord {
  const { payload: _payload, payloadAt: _indexed, ...metadata } = frame;
  return { ...metadata, payloadState };
}
