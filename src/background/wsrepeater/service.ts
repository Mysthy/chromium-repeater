/**
 * WebSocket Repeater (§8A). Opens the extension's OWN WebSocket client(s) from the service worker so the user can
 * send and edit frames to a ws:// / wss:// endpoint and watch the live frame log - the active counterpart to the
 * read-only WebSocketCapture journal. It owns the sockets but no protocol parsing: frame bytes are shaped by the
 * pure `core/wsrepeater/frame.ts`. Safety mirrors capture: only ws(s)://, the URL must be in scope, the stored URL
 * is redacted, sessions and per-frame bytes are capped, and the frame log per session is bounded.
 */
import { utf8Encode } from '../../core/bytes';
import { redactUrl } from '../../core/export/redact';
import { inScope } from '../../core/scope';
import {
  encodeFrame, framePreview, isValidWsUrl, MAX_FRAMES_PER_SESSION, MAX_WS_SESSIONS, type WsFrameKind,
} from '../../core/wsrepeater/frame';
import type { PortMessage } from '../../shared/messages';
import type { Settings } from '../../shared/settings';
import type { WsRepeaterFrame, WsRepeaterSession } from '../../shared/wsrepeater';

const KEEPALIVE_MS = 20_000;

/** The slice of the WebSocket API the service uses; a factory lets tests inject a fake socket. */
export interface WsSocket {
  binaryType: string;
  send(data: string | ArrayBufferView): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface WsRepeaterDeps {
  getSettings: () => Pick<Settings, 'scope'>;
  broadcast: (message: PortMessage) => void;
  /**
   * Whether the user granted the optional host permission for this ws(s):// URL's origin. Defaults to
   * chrome.permissions.contains on the matching http(s) origin, like the HTTP Repeater; overridden in tests.
   */
  hasHostPermission?: (url: string) => Promise<boolean>;
  /** Defaults to the global WebSocket; overridden in tests. */
  createSocket?: (url: string) => WsSocket;
  now?: () => number;
}

interface Session {
  row: WsRepeaterSession;
  socket: WsSocket;
  seq: number;
}

/** ws://h → http://h/*, wss://h → https://h/*: the optional host permission pattern that covers the socket. */
async function defaultHostPermission(url: string): Promise<boolean> {
  const u = new URL(url);
  const scheme = u.protocol === 'wss:' ? 'https:' : 'http:';
  return chrome.permissions.contains({ origins: [scheme + '//' + u.host + '/*'] });
}

export class WsRepeaterService {
  private readonly deps: WsRepeaterDeps;
  private readonly now: () => number;
  private readonly createSocket: (url: string) => WsSocket;
  private readonly sessions = new Map<string, Session>();
  private keepAlive: ReturnType<typeof setInterval> | undefined;

  constructor(deps: WsRepeaterDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.createSocket = deps.createSocket ?? ((url: string) => new WebSocket(url) as unknown as WsSocket);
  }

  /**
   * Open a new session to `url`. Throws (with a user-facing message) on a bad URL, out-of-scope host, a host the user
   * has not granted access to, or too many open sessions.
   */
  async open(url: string): Promise<{ sessionId: string }> {
    if (!isValidWsUrl(url)) throw new Error('Enter a ws:// or wss:// URL.');
    if (!inScope(url, this.deps.getSettings().scope)) throw new Error('This URL is out of scope.');
    if (this.activeCount() >= MAX_WS_SESSIONS) throw new Error('Too many open WebSocket sessions.');
    const granted = await (this.deps.hasHostPermission ?? defaultHostPermission)(url).catch(() => false);
    if (!granted) {
      throw new Error('Grant this site access first (Repeater asks for host permission per origin); the WebSocket was not opened.');
    }
    if (this.activeCount() >= MAX_WS_SESSIONS) throw new Error('Too many open WebSocket sessions.');

    const id = crypto.randomUUID();
    const socket = this.createSocket(url);
    socket.binaryType = 'arraybuffer';
    const row: WsRepeaterSession = {
      id, url: redactUrl(url).slice(0, 4096), status: 'connecting', startedAt: this.now(), frames: [],
    };
    const session: Session = { row, socket, seq: 0 };
    this.sessions.set(id, session);

    socket.onopen = () => { if (row.status === 'connecting') { row.status = 'open'; this.changed(); } };
    socket.onmessage = (event) => this.onMessage(session, event.data);
    socket.onerror = () => {
      if (row.status !== 'closed') { row.status = 'failed'; row.lastError = 'WebSocket error'; row.endedAt = this.now(); this.changed(); }
      this.stopKeepAliveIfIdle();
    };
    socket.onclose = () => {
      if (row.status !== 'failed') { row.status = 'closed'; row.endedAt = this.now(); }
      this.stopKeepAliveIfIdle();
      this.changed();
    };

    this.evictOldClosed();
    this.startKeepAlive();
    this.changed();
    return { sessionId: id };
  }

  /** Encode and send one frame on an open session. Throws on an unknown/closed session or bad frame data. */
  send(sessionId: string, kind: WsFrameKind, data: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Unknown WebSocket session.');
    if (session.row.status !== 'open') throw new Error('This WebSocket session is not open.');
    const encoded = encodeFrame(kind, data);
    if (!encoded.ok) {
      throw new Error(encoded.error === 'hex' ? 'Binary payload must be valid hex.' : 'Frame exceeds the size limit.');
    }
    session.socket.send(kind === 'text' ? data : encoded.bytes);
    this.record(session, 'sent', kind, encoded.bytes);
  }

  /** Close a session's socket (the log row stays until it is evicted). */
  close(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    try { session.socket.close(); } catch { /* already closed */ }
    if (session.row.status !== 'failed') { session.row.status = 'closed'; session.row.endedAt = this.now(); }
    this.stopKeepAliveIfIdle();
    this.changed();
  }

  /** History clear: forget the frame logs of every session that is no longer connecting/open. */
  clearClosed(): void {
    let removed = false;
    for (const [id, s] of this.sessions) {
      if (s.row.status !== 'connecting' && s.row.status !== 'open') { this.sessions.delete(id); removed = true; }
    }
    if (removed) this.changed();
  }

  /** JSON-safe snapshot of every session (newest activity last), with a copy of each frame log. */
  snapshot(): WsRepeaterSession[] {
    return [...this.sessions.values()].map(s => ({ ...s.row, frames: s.row.frames.slice() }));
  }

  private onMessage(session: Session, data: unknown): void {
    if (typeof data === 'string') {
      this.record(session, 'received', 'text', utf8Encode(data));
    } else if (data instanceof ArrayBuffer) {
      this.record(session, 'received', 'binary', new Uint8Array(data));
    }
    // other payload shapes (e.g. Blob when binaryType was not honored) are ignored
  }

  private record(session: Session, direction: WsRepeaterFrame['direction'], kind: WsFrameKind, bytes: Uint8Array): void {
    const frame: WsRepeaterFrame = {
      seq: session.seq++, at: this.now(), direction, kind, size: bytes.byteLength, preview: framePreview(kind, bytes),
    };
    const frames = session.row.frames;
    frames.push(frame);
    if (frames.length > MAX_FRAMES_PER_SESSION) frames.splice(0, frames.length - MAX_FRAMES_PER_SESSION);
    this.changed();
  }

  private activeCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.row.status === 'connecting' || s.row.status === 'open') n++;
    return n;
  }

  /** Keep the total number of retained sessions bounded by dropping the oldest closed/failed ones. */
  private evictOldClosed(): void {
    while (this.sessions.size > MAX_WS_SESSIONS) {
      const victim = [...this.sessions.values()].find(s => s.row.status === 'closed' || s.row.status === 'failed');
      if (!victim) break;
      this.sessions.delete(victim.row.id);
    }
  }

  private changed(): void {
    this.deps.broadcast({ type: 'wsrepeater-changed' });
  }

  private startKeepAlive(): void {
    if (this.keepAlive || typeof chrome === 'undefined' || !chrome.runtime) return;
    this.keepAlive = setInterval(() => {
      try { void chrome.runtime.getPlatformInfo?.()?.catch?.(() => undefined); } catch { /* ignore */ }
    }, KEEPALIVE_MS);
  }

  private stopKeepAliveIfIdle(): void {
    if (this.keepAlive && this.activeCount() === 0) {
      clearInterval(this.keepAlive);
      this.keepAlive = undefined;
    }
  }
}
