import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildSiteMap, collectEndpoints, type SiteRequest } from './tree';

const req = (url: string, method = 'GET', status?: number, inScope?: boolean): SiteRequest => {
  let host = '';
  try { host = new URL(url).host; } catch { host = url; }
  return { url, host, method, status, inScope };
};

test('buildSiteMap groups by origin and nests path segments', () => {
  const forest = buildSiteMap([
    req('https://a.example/'),
    req('https://a.example/api/v1/users', 'GET', 200),
    req('https://a.example/api/v1/users', 'POST', 201),
    req('https://a.example/api/v1/orders', 'GET', 200),
    req('https://b.example/login', 'POST', 302),
  ]);

  assert.deepEqual(forest.map(n => n.name), ['https://a.example', 'https://b.example']);
  const a = forest[0];
  assert.equal(a.kind, 'host');
  assert.equal(a.endpoints.length, 1); // the '/' request terminates at the host root
  assert.equal(a.subtreeCount, 4);
  assert.deepEqual(a.methods, ['GET', 'POST']);
  assert.deepEqual(a.statuses, [200, 201]);

  const api = a.children.find(c => c.name === '/api')!;
  const v1 = api.children.find(c => c.name === '/v1')!;
  assert.deepEqual(v1.children.map(c => c.name), ['/orders', '/users']); // sorted
  const users = v1.children.find(c => c.name === '/users')!;
  assert.equal(users.subtreeCount, 2);
  assert.deepEqual(users.methods, ['GET', 'POST']);
  assert.equal(users.id, 'https://a.example/api/v1/users');
});

test('trailing slashes and duplicate paths collapse to one node', () => {
  const forest = buildSiteMap([req('https://h/a/b'), req('https://h/a/b/'), req('https://h/a/b')]);
  const b = forest[0].children[0].children[0];
  assert.equal(b.name, '/b');
  assert.equal(b.endpoints.length, 3);
  assert.equal(forest[0].subtreeCount, 3);
});

test('query strings do not branch the tree', () => {
  const forest = buildSiteMap([req('https://h/s?q=1'), req('https://h/s?q=2')]);
  assert.equal(forest[0].children.length, 1);
  assert.equal(forest[0].children[0].name, '/s');
  assert.equal(forest[0].children[0].endpoints.length, 2);
});

test('scope flows up and unparsable URLs fall back to the host', () => {
  const forest = buildSiteMap([req('https://h/x', 'GET', 200, true), req('not a url', 'GET')]);
  const h = forest.find(n => n.origin === 'https://h')!;
  assert.equal(h.anyInScope, true);
  assert.ok(forest.some(n => n.origin === 'not a url'));
});

test('collectEndpoints gathers the whole subtree', () => {
  const forest = buildSiteMap([req('https://h/'), req('https://h/a'), req('https://h/a/b')]);
  assert.equal(collectEndpoints(forest[0]).length, 3);
});
