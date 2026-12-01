import { expect, it } from 'vitest';
import { buildOverrideRule } from './dnr';
import { canonicalMethod, canonicalUrl, requestKey } from './key';

it('canonicalizes method case and URL (host case, default port, dot segments) and drops the fragment', () => {
  expect(canonicalMethod('get')).toBe('GET');
  expect(canonicalUrl('HTTPS://Host.test:443/a/../b?q=1#frag')).toBe('https://host.test/b?q=1');
  expect(canonicalUrl('not a url')).toBe('not a url');
  expect(requestKey('get', 'https://host.test/a#x')).toBe(requestKey('GET', 'https://host.test/a'));
  expect(requestKey('GET', 'https://host.test/a')).not.toBe(requestKey('POST', 'https://host.test/a'));
});

it('the DNR requestMethods condition derives from the same canonical method', () => {
  const rule = buildOverrideRule({ id: 1, url: 'https://host.test/', method: 'Get', set: [], remove: ['origin'], extensionId: 'e' });
  expect((rule.condition as { requestMethods: string[] }).requestMethods).toEqual(['get']);
});
