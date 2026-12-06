import { utf8Decode } from '../../core/bytes';

export const STRUCTURE_BYTES = 128 * 1024;
const MAX_FIELDS = 200;
const MAX_JSON_DEPTH = 32;

export interface StructureField {
  name: string;
  kind: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null' | 'field' | 'file';
  start: number;
  end: number;
  depth?: number;
}

export interface StructureResult {
  fields: StructureField[];
  unit: 'text' | 'bytes';
  state: 'complete' | 'partial' | 'unsupported';
}

export interface StructureRequest {
  bytes: Uint8Array;
  mime: string;
  truncated: boolean;
}

export type StructureWorkerMessage =
  | { type: 'ready'; result: StructureResult }
  | { type: 'error'; reason: string };

/** Validates a worker request; returns undefined for anything that is not a well-formed request. */
export function parseStructureRequest(data: unknown): StructureRequest | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { bytes, mime, truncated } = data as Record<string, unknown>;
  if (!(bytes instanceof Uint8Array) || typeof mime !== 'string' || typeof truncated !== 'boolean') return undefined;
  return { bytes, mime, truncated };
}

class JsonStructure {
  private offset = 0;
  private readonly token = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null/y;
  private readonly space = /[ \n\r\t]*/y;
  readonly fields: StructureField[] = [];

  constructor(private readonly text: string) {}

  parse(): boolean {
    try {
      this.value('$', 0);
      return this.peek() === undefined;
    } catch {
      return false;
    }
  }

  private peek() {
    this.space.lastIndex = this.offset;
    this.space.exec(this.text);
    this.offset = this.space.lastIndex;
    return this.text[this.offset];
  }

  private value(name: string, depth: number) {
    if (depth > MAX_JSON_DEPTH || this.fields.length >= MAX_FIELDS) throw new Error('Structure limit');
    const first = this.peek();
    const start = this.offset;
    if (first === '{' || first === '[') {
      const field: StructureField = { name, depth, start, end: start + 1, kind: first === '{' ? 'object' : 'array' };
      this.fields.push(field);
      this.offset++;
      const end = first === '{' ? '}' : ']';
      if (this.peek() !== end) {
        let index = 0;
        for (;;) {
          let key = `[${index++}]`;
          if (first === '{') {
            if (this.peek() !== '"') throw new Error('Invalid field name');
            key = String(JSON.parse(this.readToken())).slice(0, 160);
            if (this.peek() !== ':') throw new Error('Missing field separator');
            this.offset++;
          }
          this.value(key, depth + 1);
          if (this.peek() === end) break;
          if (this.peek() !== ',') throw new Error('Invalid delimiter');
          this.offset++;
        }
      }
      field.end = ++this.offset;
      return;
    }
    const value = this.readToken();
    const kind = first === '"' ? 'string' : first === 't' || first === 'f' ? 'boolean' : value === 'null' ? 'null' : 'number';
    this.fields.push({ name, kind, depth, start, end: this.offset });
  }

  private readToken() {
    this.token.lastIndex = this.offset;
    const match = this.token.exec(this.text);
    if (!match) throw new Error('Invalid JSON token');
    this.offset = this.token.lastIndex;
    return match[0];
  }
}

function formFields(text: string, fields: StructureField[]) {
  let offset = 0;
  while (offset < text.length) {
    if (fields.length >= MAX_FIELDS) return false;
    const separator = text.indexOf('&', offset);
    const end = separator === -1 ? text.length : separator;
    if (end > offset) {
      const equals = text.indexOf('=', offset);
      const keyEnd = equals >= offset && equals < end ? equals : end;
      try {
        const name = decodeURIComponent(text.slice(offset, keyEnd).replace(/\+/g, ' '));
        fields.push({ name: name.slice(0, 160), kind: 'field', start: offset, end });
      } catch {
        return false;
      }
    }
    offset = end + 1;
  }
  return true;
}

function multipartFields(text: string, mime: string, fields: StructureField[]) {
  const boundary = /(?:^|;)\s*boundary\s*=\s*(?:"([^"\r\n]+)"|([^;\s]+))/i.exec(mime);
  const value = boundary?.[1] ?? boundary?.[2];
  if (!value || value.length > 70 || !/^[\x20-\x7e]+$/.test(value)) return false;
  const delimiter = '--' + value;
  const nextDelimiter = (start: number) => {
    let from = start;
    while (from < text.length) {
      const hit = text.indexOf(delimiter, from);
      if (hit === -1) return -1;
      const tail = hit + delimiter.length;
      if ((hit === 0 || text.slice(hit - 2, hit) === '\r\n')
        && (text.startsWith('\r\n', tail) || text.startsWith('--', tail))) return hit;
      from = hit + delimiter.length;
    }
    return -1;
  };
  let part = nextDelimiter(0);
  while (part !== -1) {
    const afterBoundary = part + delimiter.length;
    if (text.startsWith('--', afterBoundary)) {
      const tail = afterBoundary + 2;
      return tail === text.length || text.startsWith('\r\n', tail);
    }
    if (fields.length >= MAX_FIELDS) return false;
    const start = afterBoundary + 2;
    const next = nextDelimiter(start);
    const end = next === -1 ? text.length : next - 2;
    const headerEnd = text.indexOf('\r\n\r\n', start);
    if (headerEnd < start || headerEnd + 4 > end || headerEnd - start > 8192) return false;
    const disposition = /^content-disposition:\s*form-data([^\r\n]*)/im.exec(text.slice(start, headerEnd))?.[1] ?? '';
    const name = /(?:^|;)\s*name\s*=\s*(?:"([^"\r\n]*)"|([^;\s]+))/i.exec(disposition);
    fields.push({
      name: (name?.[1] ?? name?.[2] ?? '').slice(0, 160),
      kind: /(?:^|;)\s*filename\*?\s*=/i.test(disposition) ? 'file' : 'field',
      start: headerEnd + 4,
      end,
    });
    part = next;
  }
  return false;
}

export function inspectStructure(bytes: Uint8Array, mime: string, truncated: boolean): StructureResult {
  const base = mime.split(';', 1)[0].trim().toLowerCase();
  const limited = bytes.subarray(0, STRUCTURE_BYTES);
  const partial = truncated || limited.length < bytes.length;
  if (base.endsWith('/json') || base.endsWith('+json')) {
    const parser = new JsonStructure(utf8Decode(limited));
    const complete = parser.parse();
    return { fields: parser.fields, unit: 'text', state: complete && !partial ? 'complete' : 'partial' };
  }
  const fields: StructureField[] = [];
  if (base === 'application/x-www-form-urlencoded') {
    const complete = formFields(utf8Decode(limited), fields);
    return { fields, unit: 'text', state: complete && !partial ? 'complete' : 'partial' };
  }
  if (base === 'multipart/form-data') {
    // Single-byte decoding preserves byte offsets even when a file part is not UTF-8.
    const complete = multipartFields(new TextDecoder('windows-1252').decode(limited), mime, fields);
    return { fields, unit: 'bytes', state: complete && !partial ? 'complete' : 'partial' };
  }
  return { fields, unit: 'text', state: 'unsupported' };
}
