import { describe, expect, it } from 'vitest';
import { buildOverrideRule, DNR_RULE_SCOPE_NOTE, buildRegexFilter, escapeRegex, isDnrMethod, RULE_ID_BASE, RuleIdAllocator } from './dnr';

describe('escapeRegex / buildRegexFilter', () => {
  it('escapes every RE2 metacharacter listed in the spec', () => {
    for (const ch of '?*+()[]{}|^$.\\') expect(escapeRegex(ch)).toBe('\\' + ch);
    expect(escapeRegex('plain-/:=&%#~_')).toBe('plain-/:=&%#~_');
  });

  it('matches exactly one literal URL, including metacharacters and Unicode', () => {
    const url = 'https://host.test/аб?*+()[]{}|^$.\\foo';
    expect(escapeRegex(url)).toBe('https://host\\.test/аб\\?\\*\\+\\(\\)\\[\\]\\{\\}\\|\\^\\$\\.\\\\foo');
    const re = new RegExp(buildRegexFilter(url));
    expect(re.test(url)).toBe(true);
    for (const other of ['x' + url, url + 'x', url.toUpperCase(), url.replace('host', 'hosx')]) expect(re.test(other)).toBe(false);
  });

  it('anchors both ends', () => {
    const filter = buildRegexFilter('https://a.test/');
    expect(filter.startsWith('^')).toBe(true);
    expect(filter.endsWith('$')).toBe(true);
    expect(new RegExp(filter).test('https://a.test/')).toBe(true);
    expect(new RegExp(filter).test('https://a.test/more')).toBe(false);
    expect(new RegExp(filter).test('https://aXtest/')).toBe(false);
  });
});

describe('buildOverrideRule', () => {
  const rule = buildOverrideRule({
    id: 100007, url: 'https://host.test/a?b=1', method: 'POST', extensionId: 'abcdef',
    set: [{ name: 'Cookie', value: 'a=1; b=2' }, { name: 'User-Agent', value: 'x/1' }], remove: ['origin'],
  });

  it('limits the initiator domain, tab, resource type, method and literal URL', () => {
    expect(rule).toEqual({
      id: 100007,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Cookie', operation: 'set', value: 'a=1; b=2' },
          { header: 'User-Agent', operation: 'set', value: 'x/1' },
          { header: 'origin', operation: 'remove' },
        ],
      },
      condition: {
        regexFilter: '^https://host\\.test/a\\?b=1$',
        isUrlFilterCaseSensitive: true,
        tabIds: [-1],
        initiatorDomains: ['abcdef'],
        requestMethods: ['post'],
        resourceTypes: ['xmlhttprequest', 'other'],
      },
    });
  });

  it('knows which methods declarativeNetRequest can match', () => {
    for (const m of ['GET', 'post', 'Patch', 'OPTIONS', 'HEAD', 'DELETE', 'PUT', 'CONNECT']) expect(isDnrMethod(m)).toBe(true);
    for (const m of ['PURGE', 'PROPFIND', 'TRACE', 'LINK']) expect(isDnrMethod(m)).toBe(false);
  });
});

describe('documented scope of the temporary rule', () => {
  it('exports the explanation and keeps initiatorDomains = [extension id] with tabIds [-1]', () => {
    expect(DNR_RULE_SCOPE_NOTE).toMatch(/send window.*non-tab requests/);
    expect(DNR_RULE_SCOPE_NOTE).toMatch(/initiator hostname.*extension ID.*subdomains.*across schemes/);
    const rule = buildOverrideRule({ id: 1, url: 'https://h.test/', method: 'GET', extensionId: 'ext', set: [], remove: ['origin'] });
    expect(rule.condition).toMatchObject({ initiatorDomains: ['ext'], tabIds: [-1] });
  });
});

describe('RuleIdAllocator', () => {
  it('hands out unique ids from the reserved range and reuses released ones only after a full cycle', () => {
    const ids = new RuleIdAllocator();
    const a = ids.acquire();
    const b = ids.acquire();
    expect(a).toBe(RULE_ID_BASE);
    expect(b).toBe(RULE_ID_BASE + 1);
    ids.release(a);
    expect(ids.acquire()).toBe(RULE_ID_BASE + 2);
  });
});
