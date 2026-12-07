import { isProbablyText, utf8Decode } from '../bytes';
import { getHeaders } from '../http/headers';
import { buildRawRequest, serializeRequest } from '../http/serialize';
import type { Header } from '../http/types';

/**
 * Hand-off to sqlmap (Burp "Copy as sqlmap command" parity). This module is PURE: it only formats an
 * already-captured request into text a human pastes into their own terminal. The extension never runs
 * sqlmap, spawns a process, or puts bytes on a wire — running it is a manual, out-of-band step under the
 * user's own authorization.
 *
 * Two output shapes:
 *   - buildSqlmapCommand  -> self-contained `sqlmap -u '<url>' --data '<body>' --cookie '<c>' -H '<h>' ...`
 *   - buildSqlmapRequestFile + buildSqlmapFileCommand -> the raw request text for a `-r request.txt` run,
 *     which sidesteps all shell-quoting fragility and lets sqlmap parse every injection point itself.
 *
 * Header values are used AS CAPTURED (unmasked): sqlmap needs the real Cookie/Authorization to reach the
 * same state. Callers surface this the same way the existing "Copy raw (includes secrets)" action does.
 */
export interface SqlmapSource {
  method: string;
  /** Absolute request URL (http/https), including query string. */
  url: string;
  /** Real (unmasked) request headers. */
  headers: readonly Header[];
  /** Request body bytes; empty when there is none. */
  body: Uint8Array;
}

export interface SqlmapCommandResult {
  command: string;
  /** True when the body was binary and therefore left out of `--data` (use the `-r` form instead). */
  bodyOmitted: boolean;
  /** True when a textual body was emitted as `--data`. */
  dataIncluded: boolean;
}

export interface SqlmapCommandOptions {
  /** Append `--batch` (non-interactive). Default true. */
  batch?: boolean;
}

// Headers sqlmap derives or recomputes itself, so they must never be forwarded verbatim.
// Host comes from the URL; Content-Length is recomputed from --data; Cookie maps to --cookie.
const DROPPED_HEADERS = new Set(['host', 'content-length', 'cookie']);

/**
 * POSIX single-quote a value for sh/bash/zsh: wrap in single quotes and break out for each embedded quote.
 * The generated command targets a POSIX shell (Linux/macOS/WSL/Git Bash), where sqlmap is normally run.
 * The `-r` request-file form carries no quoting at all and is the robust choice on native Windows shells.
 */
export function shellQuote(value: string): string {
  // Control bytes (CR, LF, ESC, Ctrl-C, ...) inside plain single quotes reach the terminal verbatim on paste and can
  // run or rewrite commands (paste-jacking). ANSI-C quoting ($'...') spells every one of them as an inert escape.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(value)) {
    // eslint-disable-next-line no-control-regex
    const escaped = value.replace(/[\\'\x00-\x1f\x7f]/g, ch => {
      if (ch === '\\') return '\\\\';
      if (ch === "'") return "\\'";
      return '\\x' + ch.charCodeAt(0).toString(16).padStart(2, '0');
    });
    return `$'${escaped}'`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** RFC 9110 token: the only shape a method may take on the command line. */
const METHOD_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function joinCookies(headers: readonly Header[]): string | null {
  const values = getHeaders(headers as Header[], 'cookie').map(v => v.trim()).filter(v => v.length > 0);
  return values.length > 0 ? values.join('; ') : null;
}

/**
 * Build a self-contained `sqlmap -u` command for the given request. Throws if the URL is not absolute.
 */
export function buildSqlmapCommand(src: SqlmapSource, opts: SqlmapCommandOptions = {}): SqlmapCommandResult {
  // Validates the URL and normalizes scheme casing; throws TypeError on a relative/invalid URL.
  // eslint-disable-next-line no-new
  new URL(src.url);

  const method = (src.method || 'GET').trim().toUpperCase() || 'GET';
  const parts: string[] = ['sqlmap', '-u', shellQuote(src.url)];

  if (!METHOD_TOKEN.test(method)) throw new Error(`Invalid HTTP method: ${JSON.stringify(method)}`);
  // A token may still hold shell metacharacters ($ & | ` '): quote anything beyond plain letters/digits/-/_.
  if (method !== 'GET') parts.push(`--method=${/^[A-Za-z0-9_-]+$/.test(method) ? method : shellQuote(method)}`);

  let bodyOmitted = false;
  let dataIncluded = false;
  if (src.body.byteLength > 0) {
    if (isProbablyText(src.body)) {
      parts.push('--data', shellQuote(utf8Decode(src.body)));
      dataIncluded = true;
    } else {
      // A binary body cannot be expressed safely as --data; the -r form preserves the exact bytes.
      bodyOmitted = true;
    }
  }

  const cookie = joinCookies(src.headers);
  if (cookie !== null) parts.push('--cookie', shellQuote(cookie));

  for (const header of src.headers) {
    if (DROPPED_HEADERS.has(header.name.toLowerCase())) continue;
    parts.push('-H', shellQuote(`${header.name}: ${header.value}`));
  }

  if (opts.batch !== false) parts.push('--batch');

  return { command: parts.join(' '), bodyOmitted, dataIncluded };
}

/**
 * Serialize the request to the raw HTTP text sqlmap reads with `-r`. Byte-exact head (via core serialize)
 * plus the body; a Host header is added from the URL when the headers omit one.
 */
export function buildSqlmapRequestFile(src: SqlmapSource): string {
  const req = buildRawRequest({
    method: (src.method || 'GET').trim().toUpperCase() || 'GET',
    url: src.url,
    headers: src.headers.slice(),
    body: src.body,
    keepHost: true,
  });
  return utf8Decode(serializeRequest(req));
}

/**
 * The command that runs a saved request file: `sqlmap -r <file> --batch [--force-ssl]`. `--force-ssl` is
 * added for https targets because a `-r` file carries no scheme and sqlmap defaults to http otherwise.
 */
export function buildSqlmapFileCommand(
  src: Pick<SqlmapSource, 'url'>,
  fileName = 'request.txt',
  opts: SqlmapCommandOptions = {},
): string {
  const url = new URL(src.url);
  const parts: string[] = ['sqlmap', '-r', shellQuote(fileName)];
  if (opts.batch !== false) parts.push('--batch');
  if (url.protocol === 'https:') parts.push('--force-ssl');
  return parts.join(' ');
}
