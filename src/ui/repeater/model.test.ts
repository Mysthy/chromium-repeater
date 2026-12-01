import { describe, expect, it } from 'vitest';
import { utf8Encode } from '../../core/bytes';
import { diffLines } from '../../core/diff';
import type { RepeaterRun, RepeaterTab } from '../../shared/model';
import {
  analyzeRequest,
  bytesEqual,
  capBytes,
  collapseDiff,
  compareRuns,
  createBlankTab,
  createTabFromPaste,
  defaultBodyMode,
  describeLineEndings,
  formatHeaderBlock,
  headersSourceLabel,
  hexdumpWindow,
  inferTarget,
  lineSeparatorFor,
  mergeLoadedTabs,
  nextDisplayLimit,
  nextFocusIndex,
  nextOrder,
  nextTabIndex,
  normalizePastedRaw,
  originPattern,
  parsePortInput,
  pasteInto,
  prettyAllowed,
  reorderTabs,
  responseHeadText,
  responseNotes,
  runStatusLabel,
  storedBody,
  tabTitleFor,
  targetOrigin,
  truncationNote,
  typedHeaderBlock,
  HEX_WINDOW_BYTES,
  PRETTY_BUDGET,
} from './model';

const tab = (id: string, order: number): RepeaterTab => ({
  id, title: id, order, raw: '', target: { scheme: 'https', host: 'a.test' }, createdAt: 1, updatedAt: 1,
});

const run = (response: RepeaterRun['response'], extra: Partial<RepeaterRun> = {}): RepeaterRun => ({
  id: 'r', tabId: 't', createdAt: 1, status: 'completed', method: 'GET', url: 'https://a.test/',
  requestRaw: '', lintIssues: [], response, ...extra,
});

describe('tabs', () => {
  it('creates a blank tab after the existing ones', () => {
    const t = createBlankTab([tab('a', 4), tab('b', 9)], 100, 'new');
    expect(t).toMatchObject({ id: 'new', order: 10, createdAt: 100, target: { scheme: 'https', host: 'example.com' } });
    expect(t.raw).toBe('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n');
    expect(nextOrder([])).toBe(0);
  });

  it('reorders and renumbers only changed tabs', () => {
    const tabs = [tab('a', 0), tab('b', 1), tab('c', 2)];
    const out = reorderTabs(tabs, 'c', 0);
    expect(out.map(t => [t.id, t.order])).toEqual([['c', 0], ['a', 1], ['b', 2]]);
    expect(reorderTabs(tabs, 'a', 0).every(t => t === tabs.find(x => x.id === t.id))).toBe(true);
    expect(reorderTabs(tabs, 'missing', 0)).toHaveLength(3);
    // clamps the target index and handles history-created tabs with timestamp orders
    const out2 = reorderTabs([tab('a', 1_700_000_000_000), tab('b', 1_700_000_000_001)], 'a', 99);
    expect(out2.map(t => [t.id, t.order])).toEqual([['b', 0], ['a', 1]]);
  });

  it('builds a title from the request', () => {
    expect(tabTitleFor({ method: 'POST', target: '/api/x?y=1' })).toBe('POST /api/x?y=1');
    expect(tabTitleFor({ method: 'GET', target: 'https://h.test/p?q=2' })).toBe('GET /p?q=2');
    expect(tabTitleFor({ method: 'GET', target: `/${'a'.repeat(80)}` }).length).toBeLessThanOrEqual(48);
  });
});

describe('paste', () => {
  it('normalizes line breaks to CRLF', () => {
    expect(normalizePastedRaw('a\nb\r\nc\rd')).toBe('a\r\nb\r\nc\r\nd');
  });

  it('picks the line separator of the stored text', () => {
    expect(lineSeparatorFor('a\r\nb')).toBe('\r\n');
    expect(lineSeparatorFor('a\nb')).toBe('\n');
    expect(lineSeparatorFor('a\r\nb\nc')).toBe('\r\n');
    expect(lineSeparatorFor('single')).toBe('\r\n');
  });

  it('turns an origin-form request into a tab using Host and the chosen scheme', () => {
    const result = createTabFromPaste({
      text: 'POST /login HTTP/1.1\nHost: app.test:8443\nContent-Type: text/plain\n\nhi',
      scheme: 'http', tabs: [tab('a', 3)], now: 50, id: 'x',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.tab).toMatchObject({
      id: 'x', title: 'POST /login', order: 4, target: { scheme: 'http', host: 'app.test', port: 8443 },
    });
    expect(result.tab.raw).toBe('POST /login HTTP/1.1\r\nHost: app.test:8443\r\nContent-Type: text/plain\r\n\r\nhi');
  });

  it('takes the target from an absolute-form request and ignores the chosen scheme', () => {
    const result = createTabFromPaste({
      text: 'GET https://api.test/v1?a=b HTTP/1.1\r\nAccept: */*\r\n\r\n',
      scheme: 'http', tabs: [], now: 1, id: 'x',
    });
    expect(result.ok && result.tab.target).toEqual({ scheme: 'https', host: 'api.test' });
  });

  it('reports parse errors and missing hosts', () => {
    expect(createTabFromPaste({ text: '   ', scheme: 'https', tabs: [], now: 1, id: 'x' }))
      .toEqual({ ok: false, error: 'Paste a raw HTTP request first.' });
    const bad = createTabFromPaste({ text: 'nonsense', scheme: 'https', tabs: [], now: 1, id: 'x' });
    expect(bad.ok).toBe(false);
    const noHost = createTabFromPaste({ text: 'GET / HTTP/1.1\r\n\r\n', scheme: 'https', tabs: [], now: 1, id: 'x' });
    expect(noHost).toMatchObject({ ok: false });
    expect(!noHost.ok && noHost.error).toMatch(/Host/);
  });
});

describe('target inference', () => {
  const headers = (host: string) => [{ name: 'Host', value: host }];
  it('handles ports, IPv6 and default ports', () => {
    expect(inferTarget({ target: '/', headers: headers('[::1]:3000') }, 'http'))
      .toEqual({ ok: true, target: { scheme: 'http', host: '[::1]', port: 3000 } });
    expect(inferTarget({ target: '/', headers: headers('x.test:443') }, 'https'))
      .toEqual({ ok: true, target: { scheme: 'https', host: 'x.test' } });
    expect(inferTarget({ target: 'http://x.test:81/p', headers: [] }, 'https'))
      .toEqual({ ok: true, target: { scheme: 'http', host: 'x.test', port: 81 } });
  });

  it('rejects unusable inputs', () => {
    expect(inferTarget({ target: 'ftp://x.test/', headers: [] }, 'https').ok).toBe(false);
    expect(inferTarget({ target: '*', headers: headers('x.test') }, 'https').ok).toBe(false);
    expect(inferTarget({ target: '/', headers: headers('user@x.test') }, 'https').ok).toBe(false);
    expect(inferTarget({ target: '/', headers: [] }, 'https').ok).toBe(false);
  });
});

describe('permission origin', () => {
  it('builds the same origin pattern the service worker checks', () => {
    expect(originPattern({ scheme: 'https', host: 'Example.com' })).toBe('https://example.com/*');
    expect(originPattern({ scheme: 'http', host: 'localhost', port: 8787 })).toBe('http://localhost:8787/*');
    expect(originPattern({ scheme: 'https', host: 'x.test', port: 443 })).toBe('https://x.test/*');
    expect(targetOrigin({ scheme: 'https', host: '[::1]', port: 9 })).toBe('https://[::1]:9');
  });

  it('refuses an invalid host or port', () => {
    expect(originPattern({ scheme: 'https', host: 'a b' })).toBeNull();
    expect(originPattern({ scheme: 'https', host: 'x.test/path' })).toBeNull();
    expect(originPattern({ scheme: 'https', host: 'x.test', port: 70000 })).toBeNull();
    expect(parsePortInput('')).toBeUndefined();
    expect(parsePortInput(' 8080 ')).toBe(8080);
    expect(parsePortInput('0')).toBe('invalid');
    expect(parsePortInput('99999')).toBe('invalid');
    expect(parsePortInput('80a')).toBe('invalid');
  });
});

describe('analyzeRequest', () => {
  const target = { scheme: 'https', host: 'example.com' } as const;

  it('is clean for a simple GET, with only the redirect info note', () => {
    const a = analyzeRequest('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n', target);
    expect(a.blocking).toBe(false);
    expect(a.explanation).toBe('');
    expect(a.issues.map(i => i.code)).toEqual(['REDIRECT_BODY_UNAVAILABLE']);
  });

  it('blocks on a Host mismatch and explains why', () => {
    const a = analyzeRequest('GET / HTTP/1.1\r\nHost: other.test\r\n\r\n', target);
    expect(a.blocking).toBe(true);
    expect(a.explanation).toMatch(/Send is disabled/);
    expect(a.explanation).toMatch(/Host differs/);
  });

  it('blocks on a body with GET, an invalid header, and a parse error', () => {
    expect(analyzeRequest('GET / HTTP/1.1\r\nHost: example.com\r\n\r\nbody', target).blocking).toBe(true);
    const invalid = analyzeRequest('GET / HTTP/1.1\r\nHost: example.com\r\nTransfer-Encoding: chunked\r\n\r\n', target);
    expect(invalid.issues.some(i => i.code === 'UNOVERRIDABLE_HEADER')).toBe(true);
    expect(invalid.blocking).toBe(true);
    const broken = analyzeRequest('garbage', target);
    expect(broken.blocking).toBe(true);
    expect(broken.issues[0].code).toBe('PARSE_ERROR');
  });

  it('blocks when the destination is invalid or the absolute target points elsewhere', () => {
    const raw = 'GET / HTTP/1.1\r\nHost: example.com\r\n\r\n';
    const bad = analyzeRequest(raw, { scheme: 'https', host: 'bad host' });
    expect(bad.blocking).toBe(true);
    expect(bad.issues[0].code).toBe('INVALID_TARGET');
    const elsewhere = analyzeRequest('GET https://other.test/ HTTP/1.1\r\nHost: other.test\r\n\r\n', target);
    expect(elsewhere.blocking).toBe(true);
    expect(elsewhere.issues.some(i => i.code === 'HOST_MISMATCH')).toBe(true);
  });

  it('keeps warnings non-blocking', () => {
    const a = analyzeRequest('POST /a/../b HTTP/1.1\r\nHost: example.com\r\nContent-Length: 9\r\n\r\nhi', target);
    expect(a.blocking).toBe(false);
    expect(a.issues.map(i => i.code)).toEqual(expect.arrayContaining(['DOT_SEGMENTS', 'CONTENT_LENGTH_MISMATCH']));
  });
});

describe('header blocks', () => {
  it('formats headers in order with a trailing newline', () => {
    expect(formatHeaderBlock([{ name: 'A', value: '1' }, { name: 'B', value: '2' }])).toBe('A: 1\nB: 2\n');
    expect(formatHeaderBlock([])).toBe('');
  });

  it('extracts the typed header block from raw text', () => {
    expect(typedHeaderBlock('GET / HTTP/1.1\r\nHost: x.test\r\nX-A:  1 \r\n\r\n')).toBe('Host: x.test\nX-A: 1\n');
    expect(typedHeaderBlock('nope')).toBeNull();
  });

  it('shows what Chrome changed between typed and reported headers', () => {
    const typed = typedHeaderBlock('GET / HTTP/1.1\r\nHost: x.test\r\nAccept: */*\r\n\r\n') ?? '';
    const reported = formatHeaderBlock([
      { name: 'Host', value: 'x.test' }, { name: 'Accept', value: '*/*' }, { name: 'User-Agent', value: 'Chrome' },
    ]);
    const { ops } = diffLines(typed, reported);
    expect(ops.map(o => o.type)).toEqual(['equal', 'insert']);
    expect(ops[1].lines).toEqual(['User-Agent: Chrome\n']);
  });
});

describe('run labels and notes', () => {
  it('labels every status', () => {
    expect(runStatusLabel({ status: 'pending' })).toMatchObject({ label: 'Pending', tone: 'info' });
    expect(runStatusLabel({ status: 'completed' })).toEqual({ label: 'Completed', tone: 'ok' });
    expect(runStatusLabel({ status: 'failed', error: 'net::ERR' })).toMatchObject({ tone: 'danger', detail: 'net::ERR' });
    expect(runStatusLabel({ status: 'blocked', blockReason: 'Grant host access for https://a.test' }))
      .toMatchObject({ label: 'Blocked', tone: 'warn', detail: 'Grant host access for https://a.test' });
    expect(runStatusLabel({ status: 'outcome-unknown' }).detail)
      .toBe('Service worker restarted during send; not retried automatically');
  });

  it('labels the header source', () => {
    expect(headersSourceLabel('webRequest')).toBe('as reported by Chrome (webRequest)');
    expect(headersSourceLabel('fetch')).toBe('fetch (Set-Cookie hidden)');
  });

  it('notes unavailable redirect bodies and truncation', () => {
    const r = run({
      status: 302, statusText: 'Found', headers: [], headersSource: 'webRequest',
      bodyState: 'unavailable-redirect', redirectLocation: '/echo', truncated: true,
    });
    const notes = responseNotes(r);
    expect(notes[0]).toBe('3xx bodies are unavailable in the browser transport.');
    expect(notes.join(' ')).toMatch(/\/echo/);
    expect(notes.join(' ')).toMatch(/truncated/);
    expect(responseNotes(run(undefined))).toEqual([]);
    expect(responseNotes(run({ status: 200, statusText: 'OK', headers: [], headersSource: 'fetch', bodyState: 'captured' }))).toEqual([]);
  });
});

describe('response serialization and comparison', () => {
  const resp = (status: number, headers: [string, string][], body?: Uint8Array, extra: object = {}) => run({
    status, statusText: status === 200 ? 'OK' : 'Not Found',
    headers: headers.map(([name, value]) => ({ name, value })), headersSource: 'webRequest',
    bodyState: 'captured', body, ...extra,
  });

  it('serializes status line and headers, adding hidden Set-Cookie values', () => {
    expect(responseHeadText(resp(200, [['A', '1']]))).toBe('200 OK\nA: 1\n');
    const cookie = resp(200, [['A', '1']], undefined, { setCookie: ['s=1; Path=/'] });
    expect(responseHeadText(cookie)).toBe('200 OK\nA: 1\nSet-Cookie: s=1; Path=/\n');
    const present = resp(200, [['Set-Cookie', 's=1']], undefined, { setCookie: ['s=1'] });
    expect(responseHeadText(present)).toBe('200 OK\nSet-Cookie: s=1\n');
    expect(responseHeadText(run(undefined))).toBe('(no response)\n');
  });

  it('diffs status, headers and text bodies', () => {
    const a = resp(200, [['ETag', '"1"']], utf8Encode('one\ntwo\n'));
    const b = resp(404, [['ETag', '"2"']], utf8Encode('one\nthree\n'));
    const cmp = compareRuns(a, b);
    expect(cmp.verdict).toBe('different');
    expect(cmp.head.ops.some(o => o.type === 'insert' && o.lines[0] === '404 Not Found\n')).toBe(true);
    expect(cmp.body.kind).toBe('text');
    if (cmp.body.kind === 'text') {
      expect(cmp.body.diff.ops.some(o => o.type === 'insert' && o.lines.includes('three\n'))).toBe(true);
    }
  });

  it('reports identical runs and missing bodies', () => {
    const a = resp(200, [['A', '1']], utf8Encode('x'));
    const same = compareRuns(a, resp(200, [['A', '1']], utf8Encode('x')));
    expect(same.verdict).toBe('identical');
    const none = compareRuns(resp(200, [], undefined, { bodyState: 'none' }), resp(200, [], undefined, { bodyState: 'none' }));
    expect(none.body.kind).toBe('none');
    expect(none.verdict).toBe('identical');
  });

  it('summarizes binary bodies by bytes', () => {
    const a = resp(200, [], Uint8Array.from([0, 1, 2, 3, 4, 255]));
    const b = resp(200, [], Uint8Array.from([0, 1, 9, 3, 4, 255, 7]));
    const cmp = compareRuns(a, b);
    expect(cmp.body.kind).toBe('binary');
    if (cmp.body.kind === 'binary') {
      expect(cmp.body.summary).toMatchObject({ sizeA: 6, sizeB: 7, changedBytes: 1, insertedBytes: 1, deletedBytes: 0 });
    }
    expect(cmp.verdict).toBe('different');
  });
});

describe('collapseDiff', () => {
  const lines = (n: number, prefix = 'l') => Array.from({ length: n }, (_, i) => `${prefix}${i}\n`).join('');

  it('collapses long unchanged stretches around a change', () => {
    const left = lines(20);
    const right = left.replace('l10\n', 'CHANGED\n');
    const rows = collapseDiff(diffLines(left, right).ops, 2);
    const kinds = rows.map(r => r.kind);
    expect(kinds.filter(k => k === 'gap')).toHaveLength(2);
    expect(rows.find(r => r.kind === 'delete')).toMatchObject({ text: 'l10', a: 11 });
    expect(rows.find(r => r.kind === 'insert')).toMatchObject({ text: 'CHANGED', b: 11 });
    expect(rows.filter(r => r.kind === 'equal')).toHaveLength(4);
    expect(rows[0]).toMatchObject({ kind: 'gap', hidden: 8 });
  });

  it('shows short texts without gaps and handles empty input', () => {
    const rows = collapseDiff(diffLines('a\nb\n', 'a\nb\n').ops);
    expect(rows.map(r => r.kind)).toEqual(['equal', 'equal']);
    expect(collapseDiff([])).toEqual([]);
  });
});

describe('display limits', () => {
  it('caps bytes and grows the limit by chunks up to the total', () => {
    const bytes = new Uint8Array(100);
    expect(capBytes(bytes, 40)).toMatchObject({ hidden: 60 });
    expect(capBytes(bytes, 40).shown).toHaveLength(40);
    expect(capBytes(bytes, 200)).toEqual({ shown: bytes, hidden: 0 });
    expect(nextDisplayLimit(40, 100, 30)).toBe(70);
    expect(nextDisplayLimit(90, 100, 30)).toBe(100);
  });
});

describe('compareRuns verdict', () => {
  const resp = (headers: [string, string][], body: Uint8Array | undefined, extra: object = {}) => run({
    status: 200, statusText: 'OK', headers: headers.map(([name, value]) => ({ name, value })),
    headersSource: 'webRequest', bodyState: 'captured', body, ...extra,
  });
  const text = (s: string) => utf8Encode(s);

  it('is identical only when everything was compared and matches', () => {
    const cmp = compareRuns(resp([['A', '1']], text('same')), resp([['A', '1']], text('same')));
    expect(cmp.verdict).toBe('identical');
    expect(cmp.limits).toEqual([]);
  });

  it('does not call "a" and "a\\n" identical', () => {
    const cmp = compareRuns(resp([], text('a')), resp([], text('a\n')));
    expect(cmp.verdict).toBe('different');
    expect(bytesEqual(text('a'), text('a\n'))).toBe(false);
  });

  it('sees a leading BOM', () => {
    const withBom = Uint8Array.from([0xef, 0xbb, 0xbf, 0x61]);
    expect(compareRuns(resp([], withBom), resp([], text('a'))).verdict).toBe('different');
  });

  it('sees different sizes and differences beyond the diff caps', () => {
    const big = new Uint8Array(1024 * 1024 + 10).fill(65);
    const other = big.slice();
    other[other.length - 1] = 66; // beyond the 1 MiB byte-diff window
    expect(compareRuns(resp([], big), resp([], other)).verdict).toBe('different');
    expect(compareRuns(resp([], big), resp([], big.subarray(0, big.length - 1))).verdict).toBe('different');
    const lines = (n: number, last: string) => text(Array.from({ length: n }, () => 'x\n').join('') + last);
    expect(compareRuns(resp([], lines(20001, 'a')), resp([], lines(20001, 'b'))).verdict).toBe('different');
  });

  it('is only identical in the compared part when a body is cut or unavailable', () => {
    const cut = compareRuns(resp([], text('abc'), { truncated: true }), resp([], text('abc')));
    expect(cut.verdict).toBe('incomplete');
    expect(cut.truncatedRuns).toEqual(['older']);
    expect(cut.limits.join(' ')).toMatch(/older run/);
    const both = compareRuns(resp([], text('abc'), { truncated: true }), resp([], text('abc'), { truncated: true }));
    expect(truncationNote(both.truncatedRuns)).toMatch(/^Both runs/);
    const redirect = () => resp([['Location', '/x']], undefined, { bodyState: 'unavailable-redirect' });
    const unavailable = compareRuns(redirect(), redirect());
    expect(unavailable.verdict).toBe('incomplete');
    expect(unavailable.body.kind).toBe('unavailable');
    // never treated as empty: an unavailable body does not equal a known empty one
    expect(storedBody(redirect())).toBeNull();
    expect(storedBody(resp([], undefined, { bodyState: 'none' }))).toEqual(new Uint8Array());
    expect(storedBody(resp([], undefined))).toBeNull();
    const knownEmpty = resp([['Location', '/x']], undefined, { bodyState: 'none' });
    expect(compareRuns(knownEmpty, redirect()).verdict).toBe('incomplete');
  });

  it('still reports a proven difference when another part is incomplete', () => {
    const heads = compareRuns(resp([['A', '1']], text('abc'), { truncated: true }), resp([['A', '2']], text('abc'), { truncated: true }));
    expect(heads.verdict).toBe('different');
    const bodies = compareRuns(resp([], text('abc'), { truncated: true }), resp([], text('abd'), { truncated: true }));
    expect(bodies.verdict).toBe('different');
  });

  it('has nothing to compare when a run has no response', () => {
    const cmp = compareRuns(run(undefined), resp([], text('x')));
    expect(cmp).toMatchObject({ verdict: 'incomplete', missingResponse: true });
  });
});

describe('typed vs reported header names', () => {
  it('compares names case-insensitively', () => {
    const typed = typedHeaderBlock('GET / HTTP/1.1\r\nHOST: x.test\r\nAccept: */*\r\n\r\n', { lowercaseNames: true }) ?? '';
    const reported = formatHeaderBlock([{ name: 'host', value: 'x.test' }, { name: 'accept', value: '*/*' }], { lowercaseNames: true });
    expect(typed).toBe('host: x.test\naccept: */*\n');
    expect(diffLines(typed, reported).ops.map(o => o.type)).toEqual(['equal']);
    // values keep their case
    expect(formatHeaderBlock([{ name: 'X-A', value: 'MiXed' }], { lowercaseNames: true })).toBe('x-a: MiXed\n');
  });
});

describe('request target forms', () => {
  const target = { scheme: 'https', host: 'example.com' } as const;
  const analyze = (line: string) => analyzeRequest(`${line}\r\nHost: example.com\r\n\r\n`, target);

  it('blocks unsupported forms without falling back to "/"', () => {
    for (const line of ['GET relative HTTP/1.1', 'OPTIONS * HTTP/1.1', 'GET foo/bar HTTP/1.1', 'CONNECT example.com:443 HTTP/1.1']) {
      const a = analyze(line);
      expect(a.blocking, line).toBe(true);
      expect(a.url, line).toBeUndefined();
      expect(a.issues.some(i => i.code === 'BAD_REQUEST_TARGET'), line).toBe(true);
      expect(a.explanation, line).toMatch(/Send is disabled/);
    }
    expect(analyze('GET /ok HTTP/1.1').blocking).toBe(false);
    expect(analyze('GET https://example.com/ok HTTP/1.1').url?.href).toBe('https://example.com/ok');
  });

  it('refuses them in the paste dialog too', () => {
    const paste = (line: string) => createTabFromPaste({ text: `${line}\nHost: example.com\n\n`, scheme: 'https', tabs: [], now: 1, id: 'x' });
    expect(paste('GET relative HTTP/1.1')).toMatchObject({ ok: false });
    expect(paste('OPTIONS * HTTP/1.1')).toMatchObject({ ok: false });
  });
});

describe('paste capture and line endings', () => {
  it('inserts clipboard text at the selection with one line break per CRLF, CR or LF', () => {
    expect(pasteInto('ab', 1, 1, 'x\r\ny\rz\nw')).toEqual({ text: 'ax\ny\nz\nwb', caret: 8 });
    expect(pasteInto('hello', 1, 4, 'J')).toEqual({ text: 'hJo', caret: 2 });
    expect(pasteInto('ab', 5, 9, 'c')).toEqual({ text: 'abc', caret: 3 });
  });

  it('turns every pasted line break, body included, into CRLF', () => {
    const result = createTabFromPaste({
      text: pasteInto('', 0, 0, 'POST /a HTTP/1.1\rHost: example.com\r\n\nline1\rline2\nline3').text,
      scheme: 'https', tabs: [], now: 1, id: 'x',
    });
    expect(result.ok && result.tab.raw).toBe('POST /a HTTP/1.1\r\nHost: example.com\r\n\r\nline1\r\nline2\r\nline3');
    expect(normalizePastedRaw('a\r\r\nb')).toBe('a\r\n\r\nb');
  });

  it('describes the line endings in use', () => {
    expect(describeLineEndings('a\r\nb\r\n')).toMatchObject({ kind: 'crlf', crlf: 2, label: 'CRLF' });
    expect(describeLineEndings('a\nb')).toMatchObject({ kind: 'lf', lf: 1 });
    expect(describeLineEndings('a\rb')).toMatchObject({ kind: 'cr', cr: 1 });
    expect(describeLineEndings('abc')).toMatchObject({ kind: 'none' });
    const mixed = describeLineEndings('a\r\nb\nc\rd\r\n');
    expect(mixed).toMatchObject({ kind: 'mixed', crlf: 2, lf: 1, cr: 1 });
    expect(mixed.detail).toBe('2 CRLF, 1 lone LF, 1 lone CR');
  });
});

describe('body view budgets', () => {
  it('uses pretty by default only for text inside the budget', () => {
    expect(defaultBodyMode({ isText: true, prettyKind: 'json', length: 100 })).toBe('pretty');
    expect(defaultBodyMode({ isText: true, prettyKind: 'json', length: PRETTY_BUDGET + 1 })).toBe('raw');
    expect(defaultBodyMode({ isText: true, prettyKind: 'raw', length: 10 })).toBe('raw');
    expect(defaultBodyMode({ isText: false, prettyKind: 'raw', length: 10 })).toBe('hex');
    expect(prettyAllowed(PRETTY_BUDGET)).toBe(true);
    expect(prettyAllowed(PRETTY_BUDGET + 1)).toBe(false);
  });

  it('renders hex in a bounded window with absolute offsets', () => {
    const bytes = Uint8Array.from({ length: HEX_WINDOW_BYTES * 2 + 100 }, (_, i) => i % 256);
    const first = hexdumpWindow(bytes, 0);
    expect(first.end).toBe(HEX_WINDOW_BYTES);
    expect(first.text.split('\n')).toHaveLength(HEX_WINDOW_BYTES / 16);
    expect(first.text.startsWith('00000000  00 01')).toBe(true);
    const second = hexdumpWindow(bytes, first.end + 5); // rounded down to a row
    expect(second.start).toBe(HEX_WINDOW_BYTES);
    expect(second.text.startsWith(HEX_WINDOW_BYTES.toString(16).padStart(8, '0'))).toBe(true);
    const last = hexdumpWindow(bytes, bytes.length - 3);
    expect(last.end).toBe(bytes.length);
    expect(last.text.split('\n')).toHaveLength(1);
    expect(hexdumpWindow(new Uint8Array(), 0).text).toBe('');
  });
});

describe('keyboard navigation helpers', () => {
  it('moves between tabs with arrows, Home and End, wrapping around', () => {
    expect(nextTabIndex('ArrowRight', 2, 3)).toBe(0);
    expect(nextTabIndex('ArrowLeft', 0, 3)).toBe(2);
    expect(nextTabIndex('Home', 2, 3)).toBe(0);
    expect(nextTabIndex('End', 0, 3)).toBe(2);
    expect(nextTabIndex('a', 0, 3)).toBeNull();
    expect(nextTabIndex('ArrowRight', 0, 0)).toBeNull();
  });

  it('wraps Tab and Shift+Tab inside a dialog', () => {
    expect(nextFocusIndex(4, 3, false)).toBe(0);
    expect(nextFocusIndex(4, 0, true)).toBe(3);
    expect(nextFocusIndex(4, 1, false)).toBe(2);
    expect(nextFocusIndex(4, -1, false)).toBe(0);
    expect(nextFocusIndex(4, -1, true)).toBe(3);
    expect(nextFocusIndex(0, 0, false)).toBe(-1);
  });
});

describe('mergeLoadedTabs', () => {
  const t = (id: string, order: number, updatedAt: number, raw = id): RepeaterTab => ({ ...tab(id, order), updatedAt, raw });
  const none = new Set<string>();

  it('takes stored tabs, but keeps in-memory versions with a draft or a newer updatedAt', () => {
    const stored = [t('a', 0, 1, 'stored-a'), t('b', 1, 5, 'stored-b'), t('c', 2, 5, 'stored-c')];
    const memory = [t('a', 0, 9, 'edited-a'), t('b', 1, 1, 'draft-b'), t('c', 2, 5, 'same-c')];
    const merged = mergeLoadedTabs(stored, memory, new Set(['b']), none);
    expect(merged.map(x => x.raw)).toEqual(['edited-a', 'draft-b', 'stored-c']);
  });

  it('keeps unsaved new tabs, drops tabs deleted elsewhere and tabs being closed', () => {
    const stored = [t('a', 0, 1), t('gone-soon', 1, 1)];
    const memory = [t('a', 0, 1), t('fresh', 2, 3), t('deleted-elsewhere', 3, 1), t('gone-soon', 1, 1)];
    const merged = mergeLoadedTabs(stored, memory, new Set(['fresh']), new Set(['gone-soon']));
    expect(merged.map(x => x.id)).toEqual(['a', 'fresh']);
  });

  it('orders by order, then creation time', () => {
    const merged = mergeLoadedTabs([t('b', 1, 1), t('a', 0, 1)], [], none, none);
    expect(merged.map(x => x.id)).toEqual(['a', 'b']);
  });
});
