import { utf8Decode } from '../../core/bytes';

export const RENDER_MAX_BYTES = 2 * 1024 * 1024;

export type RenderKind = 'html' | 'image' | 'unsupported';

const HTML_MIMES = new Set(['text/html', 'application/xhtml+xml']);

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
  if (mime.startsWith('image/')) return { kind: 'image', mime };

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

export function neutralizeMetaRefresh(html: string): string {
  return html.replace(
    /<meta\b([^>]*?)\bhttp-equiv\s*=\s*(["']?refresh\b["']?)/gi,
    '<meta$1data-blocked-equiv=$2',
  );
}

const OFFLINE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";
const EXTERNAL_CSP = "default-src 'none'; style-src 'unsafe-inline' http: https: data:; img-src http: https: data:; font-src http: https: data:;";

export function buildSandboxHtml(
  rawHtml: string,
  opts: { baseUrl?: string; allowExternal: boolean },
): string {
  const cleaned = neutralizeMetaRefresh(rawHtml);
  const csp = opts.allowExternal ? EXTERNAL_CSP : OFFLINE_CSP;
  const safeHref = opts.allowExternal && opts.baseUrl ? safeBaseHref(opts.baseUrl) : null;
  const headAdditions =
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    (safeHref ? `<base href="${escapeHtmlAttr(safeHref)}">` : '');

  const headMatch = /<head(\s[^>]*)?>/i.exec(cleaned);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return cleaned.slice(0, insertAt) + headAdditions + cleaned.slice(insertAt);
  }

  const rootMatch = /^(?:\s*<!doctype[^>]*>\s*|\s*<html(?:\s[^>]*)?>\s*)+/i.exec(cleaned);
  if (rootMatch) {
    const insertAt = rootMatch.index + rootMatch[0].length;
    return cleaned.slice(0, insertAt) + `<head>${headAdditions}</head>` + cleaned.slice(insertAt);
  }

  return `<head>${headAdditions}</head>${cleaned}`;
}
