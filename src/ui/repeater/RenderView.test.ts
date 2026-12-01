import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'vitest';
import { utf8Encode } from '../../core/bytes';
import type { RepeaterRun } from '../../shared/model';
import { I18nProvider } from '../i18n';
import { RenderView } from './RenderView';

function makeRun(overrides: Partial<RepeaterRun> = {}): RepeaterRun {
  return {
    id: 'run-1',
    tabId: 'tab-1',
    createdAt: 1700000000000,
    startedAt: 1700000000000,
    endedAt: 1700000000050,
    status: 'completed',
    method: 'GET',
    url: 'https://example.com/demo',
    requestRaw: 'GET /demo HTTP/1.1\r\nHost: example.com\r\n\r\n',
    lintIssues: [],
    response: {
      status: 200,
      statusText: 'OK',
      headersSource: 'webRequest',
      headers: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
      bodyState: 'captured',
      body: utf8Encode('<!doctype html><html><head></head><body><h1>Hello</h1></body></html>'),
    },
    ...overrides,
  };
}

function renderMarkup(language: 'en' | 'ru', run: RepeaterRun): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      language,
      onChangeLanguage: () => {},
      children: createElement(RenderView, { run, onShowResponse: () => {} }),
    }),
  );
}

test('RenderView renders sandboxed iframe with offline CSP and RU labels for HTML response', () => {
  const html = renderMarkup('ru', makeRun());
  assert.ok(html.includes('<iframe'));
  assert.ok(html.includes('class="repeater-render-frame"'));
  assert.ok(html.includes('sandbox=""'));
  assert.ok(html.includes('referrerPolicy="no-referrer"') || html.includes('referrerpolicy="no-referrer"'));
  assert.ok(html.includes('Content-Security-Policy'));
  assert.ok(html.includes('Песочница · JS выкл.'));
  assert.ok(html.includes('Подгружать внешние CSS и изображения'));
  assert.ok(html.includes('<h1>Hello</h1>') || html.includes('&lt;h1&gt;Hello&lt;/h1&gt;'));
});

test('RenderView renders unsupported preview card with Open in Response and Render as HTML for JSON text', () => {
  const html = renderMarkup(
    'en',
    makeRun({
      response: {
        status: 200,
        statusText: 'OK',
        headersSource: 'webRequest',
        headers: [{ name: 'Content-Type', value: 'application/json' }],
        bodyState: 'captured',
        body: utf8Encode('{"ok":true}'),
      },
    }),
  );
  assert.ok(html.includes('Preview unavailable for application/json'));
  assert.ok(html.includes('Open in Response'));
  assert.ok(html.includes('Render as HTML'));
  assert.ok(!html.includes('<iframe'));
});

test('RenderView shows unavailable body message when response body is absent', () => {
  const html = renderMarkup(
    'ru',
    makeRun({
      response: {
        status: 302,
        statusText: 'Found',
        headersSource: 'webRequest',
        headers: [{ name: 'Location', value: 'https://example.com/next' }],
        bodyState: 'unavailable-redirect',
      },
    }),
  );
  assert.ok(html.includes('Тело этого ответа недоступно.'));
  assert.ok(!html.includes('<iframe'));
});

test('RenderView renders SVG via opaque-origin base64 data URI instead of blob URL', () => {
  const html = renderMarkup(
    'en',
    makeRun({
      response: {
        status: 200,
        statusText: 'OK',
        headersSource: 'webRequest',
        headers: [{ name: 'Content-Type', value: 'image/svg+xml' }],
        bodyState: 'captured',
        body: utf8Encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      },
    }),
  );
  assert.ok(html.includes('src="data:image/svg+xml;base64,'));
  assert.ok(!html.includes('blob:'));
});
