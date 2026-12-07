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

/** Rewrites every `<tagName ...>` start tag (quote-aware) with `rewrite`, leaving the rest of the HTML intact. */
function rewriteStartTags(html: string, tagName: string, rewrite: (tag: string) => string): string {
  const lower = html.toLowerCase();
  const open = `<${tagName}`;
  const out: string[] = [];
  let cursor = 0;

  while (cursor < html.length) {
    const idx = lower.indexOf(open, cursor);
    if (idx < 0) {
      out.push(html.slice(cursor));
      break;
    }
    const nextChar = html[idx + open.length];
    if (nextChar && !/[\s/>]/.test(nextChar)) {
      out.push(html.slice(cursor, idx + open.length));
      cursor = idx + open.length;
      continue;
    }
    out.push(html.slice(cursor, idx));
    const tagEnd = scanHtmlTagEnd(html, idx + open.length);
    out.push(rewrite(html.slice(idx, tagEnd)));
    cursor = tagEnd;
  }

  return out.join('');
}

export function neutralizeMetaRefresh(html: string): string {
  return rewriteStartTags(html, 'meta', tag =>
    tag.replace(/(^|[\s/])http-equiv(?=\s*=|\s|\/|>|$)/gi, '$1data-blocked-equiv'));
}

/**
 * Drops per-element `target` attributes on links and forms so the injected `<base target="_blank">` applies to them.
 * The sandbox has no `allow-popups`, so a click is refused instead of navigating the preview frame. Without this a
 * relative link resolves against the extension page and Chromium shows its ERR_BLOCKED_BY_CLIENT page, and an
 * absolute link loads the live site inside the "offline" preview.
 */
export function neutralizeLinkTargets(html: string): string {
  let out = html;
  for (const tagName of ['a', 'area', 'form']) {
    out = rewriteStartTags(out, tagName, tag =>
      tag.replace(/(^|[\s/])target(?=\s*=|\s|\/|>|$)/gi, '$1data-blocked-target'));
  }
  return out;
}

const OFFLINE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none';";
const EXTERNAL_CSP =
  "default-src 'none'; style-src 'unsafe-inline' http: https: data:; img-src http: https: data:; font-src http: https: data:; form-action 'none';";

/** The origin of an http(s) URL as a CSP source expression, or 'none' when it cannot be expressed safely. */
function cspOrigin(href: string): string {
  try {
    const origin = new URL(href).origin;
    return /^https?:\/\/[A-Za-z0-9.\-\[\]:]+$/.test(origin) ? origin : "'none'";
  } catch {
    return "'none'";
  }
}

export function buildSandboxHtml(
  rawHtml: string,
  opts: { baseUrl?: string; allowExternal: boolean },
): string {
  const cleaned = neutralizeLinkTargets(neutralizeMetaRefresh(rawHtml)).replace(/^\uFEFF/, '');
  const safeHref = opts.allowExternal && opts.baseUrl ? safeBaseHref(opts.baseUrl) : null;
  // base-uri pins the document base to our own <base>: a page's later <base href> cannot redirect relative loads.
  const csp = opts.allowExternal ? `${EXTERNAL_CSP} base-uri ${safeHref ? cspOrigin(safeHref) : "'none'"};` : OFFLINE_CSP;
  // The first <base> carrying a target wins over the page's own, so every link opens as a refused popup.
  const headAdditions =
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    (safeHref ? `<base href="${escapeHtmlAttr(safeHref)}" target="_blank">` : '<base target="_blank">');

  const doctypeMatch = /^\s*<!doctype\b[^>]*>\s*/i.exec(cleaned);
  if (doctypeMatch) {
    const splitAt = doctypeMatch.index + doctypeMatch[0].length;
    return `${cleaned.slice(0, splitAt)}<head>${headAdditions}${cleaned.slice(splitAt)}`;
  }

  return `<head>${headAdditions}${cleaned}`;
}
