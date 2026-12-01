import { describe, expect, it } from 'vitest';
import { utf8Decode } from '../../core/bytes';
import type { RepeaterTarget } from '../../shared/model';
import { buildRegexFilter } from './dnr';
import { planSend, type PlanContext, type SendPlan } from './plan';

const target: RepeaterTarget = { scheme: 'https', host: 'host.test' };
const ctx: PlanContext = { extensionId: 'ext', hasHostPermission: true, maxRegexLength: 2000 };
const plan = (raw: string, over: Partial<PlanContext> = {}, t: RepeaterTarget = target) => planSend(raw, t, { ...ctx, ...over });
type Ok = Extract<SendPlan, { ok: true }>;
const ok = (p: SendPlan): Ok => {
  if (!p.ok) throw new Error('expected a plan, blocked: ' + p.blockReason);
  return p;
};
const blockReason = (p: SendPlan): string => {
  if (p.ok) throw new Error('expected a block');
  return p.blockReason;
};

describe('every blocking lint code', () => {
  it.each([
    ['HOST_MISMATCH', 'GET / HTTP/1.1\r\nHost: other.test\r\n\r\n', 'Host differs'],
    ['HOST_MISMATCH (absolute target)', 'GET https://other.test/ HTTP/1.1\r\n\r\n', 'does not match the selected destination'],
    ['BODY_ON_GET_HEAD', 'GET / HTTP/1.1\r\n\r\nbytes', 'body'],
    ['DUPLICATE_CONTENT_LENGTH', 'POST / HTTP/1.1\r\nContent-Length: 0\r\nContent-Length: 0\r\n\r\n', 'Multiple Content-Length'],
    ['FORBIDDEN_METHOD', 'TRACE / HTTP/1.1\r\n\r\n', 'forbids this method'],
    ['UNOVERRIDABLE_HEADER', 'POST / HTTP/1.1\r\nConnection: close\r\n\r\n', 'cannot override Connection'],
  ])('%s', (_code, raw, text) => {
    const p = plan(raw);
    expect(p.ok).toBe(false);
    expect(blockReason(p)).toContain(text);
  });

  it('INVALID_HEADER: a header name fetch rejects blocks with an explanation (when the parser accepts the line)', () => {
    // The parser itself rejects most invalid names; a pseudo-header like ":authority" is refused there.
    const p = plan('GET / HTTP/1.1\r\n:authority: x\r\n\r\n');
    expect(p.ok).toBe(false);
    expect(blockReason(p).length).toBeGreaterThan(10);
  });

  it('lists every blocking lint message and still reports the lint issues', () => {
    const p = plan('GET / HTTP/1.1\r\nHost: other.test\r\nConnection: close\r\n\r\nbody');
    const reason = blockReason(p);
    for (const text of ['Host differs', 'cannot override Connection', 'cannot send a body']) expect(reason).toContain(text);
    expect(p.lint.filter(i => i.severity === 'error').length).toBeGreaterThanOrEqual(3);
  });

  it('warnings do not block', () => {
    const p = plan('POST /a/../b HTTP/1.1\r\nSec-Fetch-Mode: x\r\nContent-Length: 4\r\n\r\nbody');
    expect(p.ok).toBe(true);
    expect(p.lint.map(i => i.code)).toEqual(expect.arrayContaining(['DOT_SEGMENTS', 'BROWSER_MANAGED_HEADER']));
  });
});

describe('other blocking cases', () => {
  it('parse errors', () => {
    expect(blockReason(plan('not http'))).toContain('cannot be parsed');
  });

  it('missing host permission tells the user which origin to grant', () => {
    const reason = blockReason(plan('GET / HTTP/1.1\r\n\r\n', { hasHostPermission: false }));
    expect(reason).toContain('Grant host access for https://host.test');
  });

  it('regex too long (escaped length is compared with the limit)', () => {
    const raw = 'GET /?a=b HTTP/1.1\r\n\r\n';
    const size = buildRegexFilter('https://host.test/?a=b').length;
    expect(plan(raw, { maxRegexLength: size }).ok).toBe(true);
    expect(blockReason(plan(raw, { maxRegexLength: size - 1 }))).toContain('too long');
    expect(blockReason(plan('GET /' + 'a'.repeat(2100) + ' HTTP/1.1\r\n\r\n'))).toContain('2000');
  });

  it('regex rejected by Chrome carries the reason', () => {
    const reason = blockReason(plan('GET / HTTP/1.1\r\n\r\n', { regexSupport: { isSupported: false, reason: 'memoryLimitExceeded' } }));
    expect(reason).toContain('memoryLimitExceeded');
    expect(plan('GET / HTTP/1.1\r\n\r\n', { regexSupport: { isSupported: true } }).ok).toBe(true);
  });

  it('environment errors block with their explanation', () => {
    expect(blockReason(plan('GET / HTTP/1.1\r\n\r\n', { environmentError: 'boom' }))).toContain('boom');
  });

  it('custom method needing header overrides', () => {
    const reason = blockReason(plan('PURGE / HTTP/1.1\r\nCookie: a=b\r\n\r\n'));
    expect(reason).toContain('PURGE');
    expect(reason).toContain('header override');
    // Even without typed overrides the Origin removal is an override.
    expect(plan('PROPFIND / HTTP/1.1\r\n\r\n').ok).toBe(false);
    expect(plan('PATCH / HTTP/1.1\r\n\r\n').ok).toBe(true);
  });

  it('request targets that are neither a path nor an absolute http(s) URL', () => {
    expect(blockReason(plan('OPTIONS * HTTP/1.1\r\n\r\n'))).toContain('must be a path');
    expect(blockReason(plan('GET https://user:pw@host.test/ HTTP/1.1\r\n\r\n'))).toContain('credentials');
  });

  it('values fetch cannot encode', () => {
    expect(blockReason(plan('GET / HTTP/1.1\r\nX-Name: привет\r\n\r\n'))).toContain('X-Name');
  });
});

describe('plan contents', () => {
  it('resolves the URL from the selected destination (port, query) and drops the fragment', () => {
    const p = ok(plan('GET /a?b=1#frag HTTP/1.1\r\nHost: host.test:8443\r\n\r\n', {}, { scheme: 'https', host: 'host.test', port: 8443 }));
    expect(p.url).toBe('https://host.test:8443/a?b=1');
    expect(p.method).toBe('GET');
  });

  it('accepts an absolute-form target that matches the destination', () => {
    expect(ok(plan('GET https://host.test/x HTTP/1.1\r\n\r\n')).url).toBe('https://host.test/x');
  });

  it('POST body is passed as bytes, an empty body is omitted', () => {
    const p = ok(plan('POST /x HTTP/1.1\r\nContent-Type: text/plain\r\n\r\nhello'));
    expect(utf8Decode(p.body!)).toBe('hello');
    expect(ok(plan('POST /x HTTP/1.1\r\n\r\n')).body).toBeUndefined();
  });

  it('splits headers: Host and Content-Length dropped, forbidden to DNR, the rest to fetch in typed order', () => {
    const p = ok(plan([
      'POST /x HTTP/1.1', 'Host: host.test', 'X-First: 1', 'Cookie: a=1', 'Content-Length: 2', 'Content-Type: text/plain',
      'User-Agent: ua/1', 'Referer: https://ref.test/', 'Accept-Encoding: identity', 'X-Last: 2', 'Sec-Custom: s', '', 'ok',
    ].join('\r\n')));
    expect(p.fetchHeaders).toEqual([['X-First', '1'], ['Content-Type', 'text/plain'], ['X-Last', '2']]);
    expect(p.dnrSet).toEqual([
      { name: 'Cookie', value: 'a=1' }, { name: 'User-Agent', value: 'ua/1' }, { name: 'Referer', value: 'https://ref.test/' },
      { name: 'Accept-Encoding', value: 'identity' }, { name: 'Sec-Custom', value: 's' },
    ]);
  });

  it('never drops a typed header: fetch plus DNR headers are everything except Host and Content-Length', () => {
    const typed = ['A: 1', 'Cookie: c=1', 'Origin: https://o.test', 'Via: v', 'B: 2'];
    const p = ok(plan(['POST / HTTP/1.1', 'Host: host.test', 'Content-Length: 0', ...typed, '', ''].join('\r\n')));
    const sent = [...p.fetchHeaders.map(([n]) => n), ...p.dnrSet.map(h => h.name)].sort();
    expect(sent).toEqual(['A', 'B', 'Cookie', 'Origin', 'Via']);
  });

  it('joins duplicate Cookie headers with "; " and other forbidden duplicates with ", "', () => {
    const p = ok(plan('GET / HTTP/1.1\r\nCookie: a=1\r\nVia: one\r\ncookie: b=2\r\nVia: two\r\n\r\n'));
    expect(p.dnrSet).toEqual([{ name: 'Cookie', value: 'a=1; b=2' }, { name: 'Via', value: 'one, two' }]);
  });

  it('removes Origin when none was typed and keeps a typed Origin', () => {
    const without = ok(plan('GET / HTTP/1.1\r\nX-A: 1\r\n\r\n'));
    expect(without.dnrRemove).toEqual(['origin']);
    expect(without.dnrSet).toEqual([]);
    const typed = ok(plan('GET / HTTP/1.1\r\nOrigin: https://evil.test\r\n\r\n'));
    expect(typed.dnrRemove).toEqual([]);
    expect(typed.dnrSet).toEqual([{ name: 'Origin', value: 'https://evil.test' }]);
  });

  it('routes method override headers that smuggle forbidden methods to DNR', () => {
    const p = ok(plan('POST / HTTP/1.1\r\nX-HTTP-Method-Override: TRACE\r\nX-Other: 1\r\n\r\n'));
    expect(p.dnrSet.map(h => h.name)).toContain('X-HTTP-Method-Override');
    expect(p.fetchHeaders).toEqual([['X-Other', '1']]);
  });
});

describe('typed Host and Content-Length are never silently discarded', () => {
  it.each([
    ['two Host headers (even equal)', 'GET / HTTP/1.1\r\nHost: host.test\r\nhost: host.test\r\n\r\n', 'Multiple Host'],
    ['Content-Length differs from the body', 'POST / HTTP/1.1\r\nContent-Length: 99\r\n\r\nbody', 'differs from the actual body length 4'],
    ['Content-Length that is not a canonical number', 'POST / HTTP/1.1\r\nContent-Length: 04\r\n\r\nbody', 'differs'],
    ['Content-Length with no body but a number', 'POST / HTTP/1.1\r\nContent-Length: 3\r\n\r\n', 'differs from the actual body length 0'],
    ['two Content-Length headers', 'POST / HTTP/1.1\r\nContent-Length: 4\r\ncontent-length: 4\r\n\r\nbody', 'Multiple Content-Length'],
    ['Content-Length on GET, even 0', 'GET / HTTP/1.1\r\nContent-Length: 0\r\n\r\n', 'cannot be sent on GET'],
    ['Content-Length on HEAD', 'HEAD / HTTP/1.1\r\nContent-Length: 0\r\n\r\n', 'cannot be sent on HEAD'],
    ['Content-Length: 0 on a bodiless DELETE (fetch omits it)', 'DELETE / HTTP/1.1\r\nContent-Length: 0\r\n\r\n', 'omits it'],
  ])('blocks %s', (_name, raw, text) => {
    expect(blockReason(plan(raw))).toContain(text);
  });

  it('accepts exactly what the browser generates itself', () => {
    expect(ok(plan('POST /x HTTP/1.1\r\nHost: host.test\r\nContent-Length: 4\r\n\r\nbody')).fetchHeaders).toEqual([]);
    expect(plan('POST /x HTTP/1.1\r\nContent-Length: 0\r\n\r\n').ok).toBe(true);
    expect(plan('PUT /x HTTP/1.1\r\nContent-Length: 0\r\n\r\n').ok).toBe(true);
    expect(plan('PATCH /x HTTP/1.1\r\nContent-Length: 4\r\n\r\nbody').ok).toBe(true);
    expect(plan('GET / HTTP/1.1\r\nHost: HOST.test:443\r\n\r\n').ok).toBe(true);
  });
});

describe('Content-Length is compared with ASCII-only trimming', () => {
  it('accepts SP and HTAB around the canonical number', () => {
    expect(plan('POST /x HTTP/1.1\r\nContent-Length: \t 4 \t\r\n\r\nbody').ok).toBe(true);
  });
  it.each(['\u00a0', '\u2003', '\u3000', '\ufeff'])('blocks non-HTTP whitespace %j around the value', ch => {
    expect(blockReason(plan('POST /x HTTP/1.1\r\nContent-Length: 0' + ch + '\r\n\r\n'))).toContain('differs from the actual body length 0');
    expect(blockReason(plan('POST /x HTTP/1.1\r\nContent-Length: ' + ch + '4\r\n\r\nbody'))).toContain('differs');
  });
});

describe('case-insensitive header groups', () => {
  it('joins Cookie occurrences in any case with "; " and keeps the first spelling', () => {
    const p = ok(plan('GET / HTTP/1.1\r\nCOOKIE: a=1\r\nX-A: 1\r\ncookie: b=2\r\nCookie: c=3\r\n\r\n'));
    expect(p.dnrSet).toEqual([{ name: 'COOKIE', value: 'a=1; b=2; c=3' }]);
    expect(p.fetchHeaders).toEqual([['X-A', '1']]);
  });

  it('a group goes entirely to DNR when any occurrence needs it (method override smuggling), in either order', () => {
    const p = ok(plan('POST / HTTP/1.1\r\nX-HTTP-Method-Override: GET\r\nx-http-method-override: TRACE\r\n\r\n'));
    expect(p.dnrSet).toEqual([{ name: 'X-HTTP-Method-Override', value: 'GET, TRACE' }]);
    expect(p.fetchHeaders).toEqual([]);
    const reverse = ok(plan('POST / HTTP/1.1\r\nx-http-method-override: TRACE\r\nX-HTTP-Method-Override: GET\r\n\r\n'));
    expect(reverse.dnrSet).toEqual([{ name: 'x-http-method-override', value: 'TRACE, GET' }]);
    expect(reverse.fetchHeaders).toEqual([]);
  });

  it('fetch-only occurrences stay separate and in typed order (interleaved with other headers); a DNR group is joined', () => {
    const p = ok(plan('GET / HTTP/1.1\r\nX-List: 1\r\nVia: a\r\nX-B: b\r\nx-list: 2\r\nVIA: b\r\nX-LIST: 3\r\n\r\n'));
    expect(p.fetchHeaders).toEqual([['X-List', '1'], ['X-B', 'b'], ['x-list', '2'], ['X-LIST', '3']]);
    expect(p.dnrSet).toEqual([{ name: 'Via', value: 'a, b' }]);
  });

  it('Origin typed in another case is kept and not removed', () => {
    const p = ok(plan('GET / HTTP/1.1\r\nORIGIN: https://o.test\r\n\r\n'));
    expect(p.dnrRemove).toEqual([]);
    expect(p.dnrSet).toEqual([{ name: 'ORIGIN', value: 'https://o.test' }]);
  });
});
