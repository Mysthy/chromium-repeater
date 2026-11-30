export type PrettyFormat = 'json' | 'xml' | 'form-urlencoded' | 'raw';

export interface PrettyResult {
  format: PrettyFormat;
  text: string;
  formatted: boolean;
}

export function detectPrettyFormat(mimeType: string | undefined, text?: string): PrettyFormat {
  const type = mimeType?.split(';', 1)[0].trim().toLowerCase() ?? '';
  if (type === 'application/json' || type === 'text/json' || type.endsWith('+json')) {
    return 'json';
  }
  if (type === 'application/x-www-form-urlencoded') {
    return 'form-urlencoded';
  }
  if (
    type === 'application/xml'
    || type === 'text/xml'
    || type === 'application/xhtml+xml'
    || type.endsWith('+xml')
  ) {
    return 'xml';
  }

  if ((!type || type === 'text/plain' || type === 'application/octet-stream') && text) {
    const trimmed = text.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      return 'json';
    }
    if (trimmed.startsWith('<?xml') || (trimmed.startsWith('<') && trimmed.endsWith('>'))) {
      return 'xml';
    }
  }

  return 'raw';
}

export function prettyJson(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

function safeDecodeFormComponent(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
}

export function prettyFormUrlEncoded(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed
    .split('&')
    .filter(pair => pair.length > 0)
    .map(pair => {
      const eq = pair.indexOf('=');
      if (eq < 0) return safeDecodeFormComponent(pair);
      const key = safeDecodeFormComponent(pair.slice(0, eq));
      const value = safeDecodeFormComponent(pair.slice(eq + 1));
      return `${key} = ${value}`;
    })
    .join('\n');
}

const XML_TOKEN_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/?[A-Za-z_][\w:.-]*(?:\s[^<>]*?)?\/?>|[^<]+/g;

export function prettyXml(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const tokens = trimmed.match(XML_TOKEN_RE);
  if (!tokens || tokens.length === 0) return text;

  const lines: string[] = [];
  let depth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const rawToken = tokens[i];
    const token = rawToken.trim();
    if (!token) continue;

    // Closing tag
    if (token.startsWith('</')) {
      depth = Math.max(0, depth - 1);
      lines.push(`${'  '.repeat(depth)}${token}`);
      continue;
    }

    // Comment, CDATA, PI, DOCTYPE, or self-closing tag
    if (
      token.startsWith('<!--')
      || token.startsWith('<![CDATA[')
      || token.startsWith('<?')
      || token.startsWith('<!')
      || token.endsWith('/>')
    ) {
      lines.push(`${'  '.repeat(depth)}${token}`);
      continue;
    }

    // Opening tag: check if immediately followed by short text + matching closing tag
    if (token.startsWith('<')) {
      const tagNameMatch = /^<([A-Za-z_][\w:.-]*)/.exec(token);
      const nextToken = tokens[i + 1];
      const afterNext = tokens[i + 2];
      if (
        tagNameMatch
        && nextToken !== undefined
        && !nextToken.trim().startsWith('<')
        && afterNext !== undefined
        && afterNext.trim() === `</${tagNameMatch[1]}>`
      ) {
        const inlineText = nextToken.trim();
        lines.push(`${'  '.repeat(depth)}${token}${inlineText}${afterNext.trim()}`);
        i += 2;
        continue;
      }

      // Empty element pair <tag></tag>
      if (tagNameMatch && nextToken !== undefined && nextToken.trim() === `</${tagNameMatch[1]}>`) {
        lines.push(`${'  '.repeat(depth)}${token}${nextToken.trim()}`);
        i += 1;
        continue;
      }

      lines.push(`${'  '.repeat(depth)}${token}`);
      depth += 1;
      continue;
    }

    // Plain text node
    lines.push(`${'  '.repeat(depth)}${token}`);
  }

  return lines.join('\n');
}

export function prettyPrintBody(text: string, mimeType?: string): PrettyResult {
  const format = detectPrettyFormat(mimeType, text);
  if (format === 'json') {
    const formatted = prettyJson(text);
    if (formatted !== null) return { format: 'json', text: formatted, formatted: true };
    return { format: 'raw', text, formatted: false };
  }
  if (format === 'form-urlencoded') {
    return { format: 'form-urlencoded', text: prettyFormUrlEncoded(text), formatted: true };
  }
  if (format === 'xml') {
    return { format: 'xml', text: prettyXml(text), formatted: true };
  }
  return { format: 'raw', text, formatted: false };
}
