import { describe, expect, it } from 'vitest';
import { utf8Encode } from '../bytes';
import type { Header } from '../http/types';
import {
  buildSqlmapCommand,
  buildSqlmapFileCommand,
  buildSqlmapRequestFile,
  shellQuote,
} from './sqlmap';

const EMPTY = new Uint8Array(0);

describe('shellQuote', () => {
  it('wraps plain values in single quotes', () => {
    expect(shellQuote('abc')).toBe("'abc'");
  });

  it('escapes embedded single quotes so the value cannot break out of the shell token', () => {
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
    // Round-trips through sh word-splitting back to the original literal.
    expect(shellQuote("$(rm -rf /)")).toBe("'$(rm -rf /)'");
  });
});

describe('buildSqlmapCommand', () => {
  it('builds a GET command without --method or --data', () => {
    const { command, dataIncluded, bodyOmitted } = buildSqlmapCommand({
      method: 'GET',
      url: 'https://target.test/items?id=1',
      headers: [],
      body: EMPTY,
    });
    expect(command).toBe("sqlmap -u 'https://target.test/items?id=1' --batch");
    expect(dataIncluded).toBe(false);
    expect(bodyOmitted).toBe(false);
  });

  it('includes method, data, cookie and extra headers; drops host/content-length/cookie from -H', () => {
    const headers: Header[] = [
      { name: 'Host', value: 'target.test' },
      { name: 'Content-Type', value: 'application/x-www-form-urlencoded' },
      { name: 'Content-Length', value: '7' },
      { name: 'Cookie', value: 'sid=abc123' },
      { name: 'X-Api-Key', value: 'k-1' },
    ];
    const { command, dataIncluded } = buildSqlmapCommand({
      method: 'post',
      url: 'https://target.test/login',
      headers,
      body: utf8Encode('u=1&p=2'),
    });
    expect(dataIncluded).toBe(true);
    expect(command).toContain("sqlmap -u 'https://target.test/login'");
    expect(command).toContain('--method=POST');
    expect(command).toContain("--data 'u=1&p=2'");
    expect(command).toContain("--cookie 'sid=abc123'");
    expect(command).toContain("-H 'Content-Type: application/x-www-form-urlencoded'");
    expect(command).toContain("-H 'X-Api-Key: k-1'");
    // Derived/recomputed headers must not be forwarded verbatim.
    expect(command).not.toContain("-H 'Host:");
    expect(command).not.toContain("-H 'Content-Length:");
    expect(command).not.toContain("-H 'Cookie:");
  });

  it('merges multiple Cookie headers into one --cookie value', () => {
    const headers: Header[] = [
      { name: 'Cookie', value: 'a=1' },
      { name: 'Cookie', value: 'b=2' },
    ];
    const { command } = buildSqlmapCommand({ method: 'GET', url: 'http://t.test/', headers, body: EMPTY });
    expect(command).toContain("--cookie 'a=1; b=2'");
  });

  it('omits a binary body from --data and flags it', () => {
    const body = new Uint8Array([0x00, 0x01, 0x02, 0xff, 0xfe]);
    const { command, dataIncluded, bodyOmitted } = buildSqlmapCommand({
      method: 'POST',
      url: 'https://t.test/upload',
      headers: [],
      body,
    });
    expect(dataIncluded).toBe(false);
    expect(bodyOmitted).toBe(true);
    expect(command).not.toContain('--data');
  });

  it('can suppress --batch', () => {
    const { command } = buildSqlmapCommand(
      { method: 'GET', url: 'https://t.test/', headers: [], body: EMPTY },
      { batch: false },
    );
    expect(command).not.toContain('--batch');
  });

  it('throws on a non-absolute URL', () => {
    expect(() => buildSqlmapCommand({ method: 'GET', url: '/relative', headers: [], body: EMPTY })).toThrow();
  });

  it('does not let a crafted header value break the command token', () => {
    const headers: Header[] = [{ name: 'X-Evil', value: "v'; rm -rf / #" }];
    const { command } = buildSqlmapCommand({ method: 'GET', url: 'https://t.test/', headers, body: EMPTY });
    expect(command).toContain("-H 'X-Evil: v'\\''; rm -rf / #'");
  });
});

describe('buildSqlmapRequestFile', () => {
  it('produces a raw request with the path in the request line and a Host header', () => {
    const raw = buildSqlmapRequestFile({
      method: 'POST',
      url: 'https://target.test/login?next=/home',
      headers: [{ name: 'Content-Type', value: 'application/json' }],
      body: utf8Encode('{"u":1}'),
    });
    expect(raw.startsWith('POST /login?next=/home HTTP/1.1\r\n')).toBe(true);
    expect(raw).toContain('Host: target.test');
    expect(raw).toContain('Content-Type: application/json');
    expect(raw.endsWith('{"u":1}')).toBe(true);
  });

  it('keeps an existing Host header rather than duplicating it', () => {
    const raw = buildSqlmapRequestFile({
      method: 'GET',
      url: 'https://a.test/',
      headers: [{ name: 'Host', value: 'a.test' }],
      body: EMPTY,
    });
    expect(raw.match(/Host:/g)?.length).toBe(1);
  });
});

describe('buildSqlmapFileCommand', () => {
  it('adds --force-ssl for https targets', () => {
    expect(buildSqlmapFileCommand({ url: 'https://t.test/x' })).toBe("sqlmap -r 'request.txt' --batch --force-ssl");
  });

  it('omits --force-ssl for http targets and honors a custom file name', () => {
    expect(buildSqlmapFileCommand({ url: 'http://t.test/x' }, 'req.http')).toBe("sqlmap -r 'req.http' --batch");
  });
});
