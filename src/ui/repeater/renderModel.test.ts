import assert from 'node:assert/strict';
import { test } from 'vitest';
import { utf8Encode } from '../../core/bytes';
import {
  buildSandboxHtml,
  classifyRenderBody,
  decodeBodyText,
  escapeHtmlAttr,
  extractCharset,
  neutralizeLinkTargets,
  neutralizeMetaRefresh,
  parseMimeBase,
  safeBaseHref,
} from './renderModel';

test('parseMimeBase and extractCharset parse Content-Type headers', () => {
  assert.equal(parseMimeBase('text/html; charset=UTF-8'), 'text/html');
  assert.equal(parseMimeBase(' Application/XHTML+XML ; charset="windows-1251" '), 'application/xhtml+xml');
  assert.equal(extractCharset('text/html; charset="windows-1251"'), 'windows-1251');
  assert.equal(extractCharset('text/html; charset=iso-8859-1'), 'iso-8859-1');
  assert.equal(extractCharset('text/html'), 'utf-8');
});

test('decodeBodyText decodes declared charsets and falls back to UTF-8 on invalid labels', () => {
  const win1251 = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // "Привет" in windows-1251
  assert.equal(decodeBodyText(win1251, 'text/html; charset=windows-1251'), 'Привет');
  assert.equal(decodeBodyText(utf8Encode('Привет'), 'text/html; charset=nonexistent-charset'), 'Привет');
});

test('classifyRenderBody detects HTML, images, SVG, sniffed bodies, and unsupported MIME types', () => {
  assert.deepEqual(classifyRenderBody('text/html; charset=utf-8', utf8Encode('<p>hi</p>')), {
    kind: 'html',
    mime: 'text/html',
  });
  assert.deepEqual(classifyRenderBody('application/xhtml+xml', utf8Encode('<html/>')), {
    kind: 'html',
    mime: 'application/xhtml+xml',
  });
  assert.deepEqual(classifyRenderBody('image/png', new Uint8Array([137, 80, 78, 71])), {
    kind: 'image',
    mime: 'image/png',
  });
  assert.deepEqual(classifyRenderBody('image/svg+xml', utf8Encode('<svg/>')), {
    kind: 'image',
    mime: 'image/svg+xml',
  });
  assert.deepEqual(classifyRenderBody('', utf8Encode('  <!DOCTYPE html><html><body>x</body></html>')), {
    kind: 'html',
    mime: 'text/html',
  });
  assert.deepEqual(classifyRenderBody('application/octet-stream', utf8Encode('<svg viewBox="0 0 10 10"/>')), {
    kind: 'image',
    mime: 'image/svg+xml',
  });
  assert.deepEqual(classifyRenderBody('application/json', utf8Encode('{"ok":true}')), {
    kind: 'unsupported',
    mime: 'application/json',
  });
  assert.deepEqual(classifyRenderBody('image/x-weird-html', utf8Encode('<html/>')), {
    kind: 'unsupported',
    mime: 'image/x-weird-html',
  });
});

test('safeBaseHref allows only http/https URLs and rejects unsafe schemes', () => {
  assert.equal(safeBaseHref('https://example.com/login?next=1'), 'https://example.com/login?next=1');
  assert.equal(safeBaseHref('http://127.0.0.1:8787/test'), 'http://127.0.0.1:8787/test');
  assert.equal(safeBaseHref('javascript:alert(1)'), null);
  assert.equal(safeBaseHref('chrome-extension://abc/app.html'), null);
  assert.equal(safeBaseHref('not a url'), null);
});

test('neutralizeMetaRefresh blocks http-equiv refresh redirects across whitespace, entity, and slash variants', () => {
  const input =
    '<meta content="0;url=https://evil.example" HTTP-EQUIV="Refresh">' +
    '<meta http-equiv=" refresh" content="0;url=https://evil.example">' +
    '<meta http-equiv="&#x72;efresh" content="0;url=https://evil.example">' +
    '<meta/http-equiv=refresh content="0;url=https://evil.example">' +
    '<meta name="a>b" http-equiv="refresh" content="0;url=https://evil.example">' +
    '<meta name="x" content="y">';
  const out = neutralizeMetaRefresh(input);
  assert.ok(!/[\s/<]http-equiv\b/i.test(out));
  assert.equal((out.match(/data-blocked-equiv=/gi) ?? []).length, 5);
  assert.ok(out.includes('<meta name="x" content="y">'));
});

test('buildSandboxHtml injects strict offline CSP before any HTML comments or body tags and relaxed external CSP + base on opt-in', () => {
  const raw = '<!doctype html><html><head><title>Test</title></head><body><h1>Hi</h1></body></html>';
  const offline = buildSandboxHtml(raw, { baseUrl: 'https://example.com/app/page', allowExternal: false });
  assert.ok(
    offline.includes(
      '<!doctype html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; base-uri \'none\'; form-action \'none\';">',
    ),
  );
  assert.ok(offline.includes("form-action 'none';\"><base target=\"_blank\">"));
  assert.ok(!offline.includes('<base href'));

  const commentedBypass = '<!--<head>--><html><head></head><body><img src="https://evil.example/track"></body></html>';
  const hardened = buildSandboxHtml(commentedBypass, { allowExternal: false });
  assert.ok(hardened.startsWith('<head><meta http-equiv="Content-Security-Policy"'));
  assert.ok(hardened.indexOf('Content-Security-Policy') < hardened.indexOf('<!--'));

  const external = buildSandboxHtml(raw, { baseUrl: 'https://example.com/app/a"b', allowExternal: true });
  assert.ok(external.includes("style-src 'unsafe-inline' http: https: data:; img-src http: https: data:; font-src http: https: data:; form-action 'none';"));
  assert.ok(external.includes('<base href="https://example.com/app/a%22b" target="_blank">'));
  assert.equal(escapeHtmlAttr('&"<>'), '&amp;&quot;&lt;&gt;');

  const fragment = '<div>Hello</div>';
  assert.ok(buildSandboxHtml(fragment, { allowExternal: false }).startsWith('<head><meta http-equiv="Content-Security-Policy"'));
});

test('neutralizeLinkTargets strips link and form targets so the frame never navigates', () => {
  const html = '<a href="/login" target="_self">x</a><AREA TARGET=_top href=/m><form target="f" action=/s></form>'
    + '<abbr target="keep">t</abbr><a href="/q?target=1">y</a><a data-x="a > b" target="_parent">z</a>';
  const out = neutralizeLinkTargets(html);
  assert.equal(out,
    '<a href="/login" data-blocked-target="_self">x</a><AREA data-blocked-target=_top href=/m><form data-blocked-target="f" action=/s></form>'
    + '<abbr target="keep">t</abbr><a href="/q?target=1">y</a><a data-x="a > b" data-blocked-target="_parent">z</a>');

  const built = buildSandboxHtml('<html><head><base target="_self"></head><a href="/a" target="_top">a</a></html>', { allowExternal: false });
  assert.ok(built.indexOf('<base target="_blank">') < built.indexOf('<base target="_self">'));
  assert.ok(built.includes('<a href="/a" data-blocked-target="_top">'));
});
