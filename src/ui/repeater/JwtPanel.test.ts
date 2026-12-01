import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'vitest';
import { signJwt } from '../../core/jwt';
import { I18nProvider } from '../i18n';
import { JwtPanel } from './JwtPanel';

function renderJwtPanel(language: 'en' | 'ru', raw: string): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      language,
      onChangeLanguage: () => {},
      children: createElement(JwtPanel, { raw, onApplyRaw: () => {} }),
    }),
  );
}

test('JwtPanel auto-detects JWT in Authorization header and displays Update in request action', async () => {
  const token = await signJwt({
    header: { alg: 'HS256', typ: 'JWT' },
    payload: { sub: 'alice', role: 'admin', exp: 1999999999 },
    alg: 'HS256',
    secret: 'dev',
  });
  const raw = `GET /me HTTP/1.1\r\nHost: example.com\r\nAuthorization: Bearer ${token}\r\n\r\n`;
  const html = renderJwtPanel('ru', raw);
  assert.ok(html.includes('Authorization (HS256)'));
  assert.ok(html.includes('&quot;sub&quot;: &quot;alice&quot;'));
  assert.ok(html.includes('Обновить в запросе (Authorization)'));
});

test('JwtPanel shows new-token builder and placement selector when no JWT is present', () => {
  const html = renderJwtPanel('en', 'GET / HTTP/1.1\r\nHost: example.com\r\n\r\n');
  assert.ok(html.includes('No JWT found in this request'));
  assert.ok(html.includes('Authorization: Bearer'));
  assert.ok(html.includes('Add / Inject into request'));
});
