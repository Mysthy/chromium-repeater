/**
 * Text-level Content-Length sync for raw request strings edited by tools (Intruder payload splicing, JWT rewrite).
 * When a template is mutated after capture, the original Content-Length no longer matches the body and the Repeater
 * planner rightly refuses to send it. This rewrites a single Content-Length header to the real UTF-8 body length.
 * Multiple Content-Length headers are left untouched on purpose: that is a lint error the user must resolve. PURE.
 */
import { utf8Encode } from '../bytes';

export function syncContentLength(raw: string): string {
  const sep = raw.includes('\r\n') ? '\r\n' : '\n';
  const splitIdx = raw.indexOf(sep + sep);
  if (splitIdx < 0) return raw;
  const head = raw.slice(0, splitIdx);
  const body = raw.slice(splitIdx + sep.length * 2);
  const lines = head.split(sep);
  const clIndexes: number[] = [];
  for (let i = 1; i < lines.length; i++) if (/^content-length\s*:/i.test(lines[i])) clIndexes.push(i);
  if (clIndexes.length !== 1) return raw;
  const i = clIndexes[0];
  const next = `${lines[i].slice(0, lines[i].indexOf(':') + 1)} ${utf8Encode(body).length}`;
  if (next === lines[i]) return raw;
  lines[i] = next;
  return `${lines.join(sep)}${sep}${sep}${body}`;
}
