import { utf8Decode } from '../../core/bytes';

export const RENDER_MAX_BYTES = 2 * 1024 * 1024;

export type RenderKind = 'html' | 'image' | 'unsupported';

const HTML_MIMES = new Set(['text/html', 'application/xhtml+xml']);
export const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

export function isSafeRasterImageMime(mime: string): boolean {
  return SAFE_RASTER_IMAGE_MIMES.has(parseMimeBase(mime));
}

export function parseMimeBase(contentType: string): string {
  return contentType.split(';', 1)[0].trim().toLowerCase();
}

export function extractCharset(contentType: string): string {
  const match = /;\s*charset\s*=\s*("?)([^";\s]+)\1/i.exec(contentType);
  return match?.[2] ? match[2].trim() : 'utf-8';
}

export function decodeBodyText(bytes: Uint8Array, contentType: string): string {
  const charset = extractCharset(contentType);
  try {
    return new TextDecoder(charset, { ignoreBOM: true }).decode(bytes);
  } catch {
    return utf8Decode(bytes);
  }
}

export function classifyRenderBody(contentType: string, bytes: Uint8Array): { kind: RenderKind; mime: string } {
  const mime = parseMimeBase(contentType);
  if (HTML_MIMES.has(mime)) return { kind: 'html', mime };
  if (mime === 'image/svg+xml' || SAFE_RASTER_IMAGE_MIMES.has(mime)) return { kind: 'image', mime };

  if (!mime || mime === 'application/octet-stream') {
    const head = utf8Decode(bytes.subarray(0, 512)).trimStart().toLowerCase();
    if (
      head.startsWith('<!doctype html') ||
      head.startsWith('<html') ||
      head.startsWith('<head') ||
      head.startsWith('<body')
    ) {
      return { kind: 'html', mime: 'text/html' };
    }
    if (head.startsWith('<svg')) {
      return { kind: 'image', mime: 'image/svg+xml' };
    }
  }

  return { kind: 'unsupported', mime: mime || 'application/octet-stream' };
}

export function safeBaseHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // Ignore malformed base URLs.
  }
  return null;
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function scanHtmlTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    }
  }
  return html.length;
}

export function neutralizeMetaRefresh(html: string): string {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let cursor = 0;

  while (cursor < html.length) {
    const idx = lower.indexOf('<meta', cursor);
    if (idx < 0) {
      out.push(html.slice(cursor));
      break;
    }
    const nextChar = html[idx + 5];
    if (nextChar && !/[\s/>]/.test(nextChar)) {
      out.push(html.slice(cursor, idx + 5));
      cursor = idx + 5;
      continue;
    }
    out.push(html.slice(cursor, idx));
    const tagEnd = scanHtmlTagEnd(html, idx + 5);
    const tag = html.slice(idx, tagEnd);
    out.push(tag.replace(/(^|[\s/])http-equiv(?=\s*=|\s|\/|>|$)/gi, '$1data-blocked-equiv'));
    cursor = tagEnd;
  }

  return out.join('');
}

const OFFLINE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none';";
const EXTERNAL_CSP =
  "default-src 'none'; style-src 'unsafe-inline' http: https: data:; img-src http: https: data:; font-src http: https: data:; form-action 'none';";

export function buildSandboxHtml(
  rawHtml: string,
  opts: { baseUrl?: string; allowExternal: boolean },
): string {
  const cleaned = neutralizeMetaRefresh(rawHtml).replace(/^\uFEFF/, '');
  const csp = opts.allowExternal ? EXTERNAL_CSP : OFFLINE_CSP;
  const safeHref = opts.allowExternal && opts.baseUrl ? safeBaseHref(opts.baseUrl) : null;
  const headAdditions =
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    (safeHref ? `<base href="${escapeHtmlAttr(safeHref)}">` : '');

  const doctypeMatch = /^\s*<!doctype\b[^>]*>\s*/i.exec(cleaned);
  if (doctypeMatch) {
    const splitAt = doctypeMatch.index + doctypeMatch[0].length;
    return `${cleaned.slice(0, splitAt)}<head>${headAdditions}${cleaned.slice(splitAt)}`;
  }

  return `<head>${headAdditions}${cleaned}`;
}
