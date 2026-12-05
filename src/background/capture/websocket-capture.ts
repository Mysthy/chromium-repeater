import { base64Decode, utf8Encode } from '../../core/bytes';
import { redactUrl } from '../../core/export/redact';
import { inScope } from '../../core/scope';
import type { Settings } from '../../shared/settings';
import type { WebSocketConnection, WebSocketFrameRecord, WebSocketMode, WebSocketStatus } from '../../shared/websocket';

const MAX_ACTIVE = 128;
const MAX_FRAME_BYTES = 32 * 1024;

export type WriteWebSocket = (connection: WebSocketConnection, frame?: WebSocketFrameRecord) => void;

interface Connection {
  row: WebSocketConnection;
  scopeUrl: string;
  sessionId?: string;
}

function utf8Size(text: string) {
  let bytes = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function framePayload(raw: string, opcode: number, mode: WebSocketMode, settings: Settings) {
  const size = opcode === 1 ? utf8Size(raw) : Math.max(0, raw.length / 4 * 3 - (raw.endsWith('==') ? 2 : Number(raw.endsWith('='))));
  if (!Number.isSafeInteger(size)) return { size: 0, payloadState: 'unavailable' as const };
  if (mode === 'metadata') return { size, payloadState: 'metadata' as const };
  if (size > Math.min(MAX_FRAME_BYTES, settings.maxBodyBytes, settings.bodyBudgetBytes)) {
    return { size, payloadState: 'size' as const };
  }
  try {
    const payload = opcode === 1 ? utf8Encode(raw) : base64Decode(raw);
    return { size: payload.byteLength, payload, payloadState: 'captured' as const };
  } catch {
    return { size, payloadState: 'unavailable' as const };
  }
}

export class WebSocketCapture {
  private readonly active = new Map<string, Connection>();
  private generation = 0;

  constructor(
    private readonly recordingId: string,
    private readonly tabId: number,
    private readonly mode: WebSocketMode,
    private readonly write: WriteWebSocket,
  ) {}

  handle(sessionId: string | undefined, method: string, event: Record<string, unknown>, at: number, settings: Settings) {
    const requestId = event.requestId;
    if (typeof requestId !== 'string') return;
    const key = JSON.stringify([sessionId, requestId]);
    const current = this.active.get(key);
    if (method === 'Network.webSocketCreated') {
      if (current) this.end(key, current, 'interrupted', at);
      if (typeof event.url !== 'string' || !/^wss?:\/\//i.test(event.url) || !inScope(event.url, settings.scope)) return;
      if (this.active.size >= MAX_ACTIVE) {
        const oldest = this.active.entries().next().value;
        if (oldest) this.end(oldest[0], oldest[1], 'interrupted', at);
      }
      const row: WebSocketConnection = {
        id: JSON.stringify([this.recordingId, sessionId, requestId, ++this.generation]),
        recordingId: this.recordingId, tabId: this.tabId, url: redactUrl(event.url).slice(0, 4096),
        startedAt: at, lastActivityAt: at, status: 'connecting', observedFrames: 0, mode: this.mode,
      };
      this.active.set(key, { row, scopeUrl: event.url, sessionId });
      this.write({ ...row });
      return;
    }
    if (!current) return;
    if (!inScope(current.scopeUrl, settings.scope)) {
      this.end(key, current, 'stopped', at);
      return;
    }
    const row = current.row;
    row.lastActivityAt = at;
    const response = event.response as { status?: unknown; opcode?: unknown; payloadData?: unknown } | undefined;
    switch (method) {
      case 'Network.webSocketHandshakeResponseReceived':
        if (typeof response?.status === 'number') {
          row.handshakeStatus = response.status;
          if (response.status >= 400) this.end(key, current, 'failed', at);
          else {
            row.status = 'open';
            this.write({ ...row });
          }
        }
        break;
      case 'Network.webSocketClosed':
        this.end(key, current, 'closed', at);
        break;
      case 'Network.webSocketFrameSent':
      case 'Network.webSocketFrameReceived': {
        if (typeof response?.opcode !== 'number' || typeof response.payloadData !== 'string') return;
        row.status = 'open';
        const payload = framePayload(response.payloadData, response.opcode, this.mode, settings);
        const frame: WebSocketFrameRecord = {
          connectionId: row.id, sequence: ++row.observedFrames, at, opcode: response.opcode,
          direction: method === 'Network.webSocketFrameSent' ? 'sent' : 'received', ...payload,
          ...(payload.payload ? { payloadAt: at } : {}),
        };
        this.write({ ...row }, frame);
        break;
      }
    }
  }

  endAll(status: WebSocketStatus, at: number): void {
    for (const [key, current] of this.active) this.end(key, current, status, at);
  }

  endChild(sessionId: string, at: number): void {
    for (const [key, current] of this.active) {
      if (current.sessionId === sessionId) this.end(key, current, 'interrupted', at);
    }
  }

  /** Forget sockets that existed before the History clear. Future connections are observed normally. */
  clear(): void {
    this.active.clear();
  }

  private end(key: string, current: Connection, status: WebSocketStatus, at: number): void {
    this.active.delete(key);
    this.write({ ...current.row, endedAt: at, lastActivityAt: at, status });
  }
}
