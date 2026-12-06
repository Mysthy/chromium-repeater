import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Header } from '../http/types';
import {
  analyzeProbeResponse, deriveInjectionPoints, generateProbes,
  type ActiveBaseRequest, type Probe, type ProbeKind, type ProbeResponse,
} from './active';

const base = (over: Partial<ActiveBaseRequest> = {}): ActiveBaseRequest => ({
  method: 'GET', url: 'https://app.example/search?q=hi&page=2', headers: [], ...over,
});

const probeOf = (kind: ProbeKind, probes: Probe[]): Probe => {
  const p = probes.find(x => x.kind === kind);
  assert.ok(p, 'expected a ' + kind + ' probe');
  return p;
};

const resp = (over: Partial<ProbeResponse> = {}): ProbeResponse =>
  ({ status: 200, headers: [], body: '', ...over });

test('derives query injection points, deduped', () => {
  const points = deriveInjectionPoints(base());
  assert.deepEqual(points.map(p => p.name), ['q', 'page']);
  assert.equal(points[0].location, 'query');
  assert.equal(points[0].value, 'hi');
});

test('derives urlencoded body points but ignores multi-line / non-form bodies', () => {
  const form = deriveInjectionPoints(base({ method: 'POST', url: 'https://app.example/x', body: 'user=a&next=/home' }));
  assert.deepEqual(form.map(p => `${p.location}:${p.name}`), ['body:user', 'body:next']);

  assert.deepEqual(deriveInjectionPoints(base({ url: 'https://app.example/x', body: '{"a":1}' })), []);
  assert.deepEqual(deriveInjectionPoints(base({ url: 'https://app.example/x', body: 'line1\nline2' })), []);
});

test('generates xss + sqli for every point and open-redirect only for redirect-ish params', () => {
  const points = deriveInjectionPoints(base({ url: 'https://app.example/go?q=hi&next=/home' }));
  const probes = generateProbes(base({ url: 'https://app.example/go?q=hi&next=/home' }), points, { token: 'Tok-EN' });
  const byName = (n: string) => probes.filter(p => p.point.name === n).map(p => p.kind).sort();
  assert.deepEqual(byName('q'), ['error-sqli', 'reflected-xss']);
  assert.deepEqual(byName('next'), ['error-sqli', 'open-redirect', 'reflected-xss']);
  // Markers are unique and DNS/HTML safe (lowercase alnum).
  const markers = probes.map(p => p.marker);
  assert.equal(new Set(markers).size, markers.length);
  assert.ok(markers.every(m => /^[a-z0-9]+$/.test(m)));
});

test('honors the probe cap', () => {
  const points = deriveInjectionPoints(base({ url: 'https://app.example/x?a=1&b=2&c=3&d=4' }));
  const probes = generateProbes(base({ url: 'https://app.example/x?a=1&b=2&c=3&d=4' }), points, { token: 't', maxProbes: 3 });
  assert.equal(probes.length, 3);
});

test('xss payload injects a breakout marker into the crafted query', () => {
  const [xss] = generateProbes(base(), [{ location: 'query', name: 'q', value: 'hi' }], { token: 'tok' });
  const sent = new URL(xss.request.url).searchParams.get('q');
  assert.ok(sent?.includes(xss.marker));
  // The sent value carries the angle-bracket breakout (URL-encoded on the wire, decoded server-side).
  assert.ok(sent?.includes(`<${xss.marker}>`));
});

test('analyzes reflected XSS: unescaped is high, encoded-only is low, absent is nothing', () => {
  const [xss] = generateProbes(base(), [{ location: 'query', name: 'q', value: 'hi' }], { token: 'tok' });
  const unescaped = analyzeProbeResponse(xss, resp({ body: `<p><${xss.marker}></p>` }));
  assert.deepEqual(unescaped, [{ ruleId: 'active-xss', severity: 'high', marker: 'xss-unescaped', evidence: 'q' }]);

  const encoded = analyzeProbeResponse(xss, resp({ body: `&lt;${xss.marker}&gt; shown` }));
  assert.deepEqual(encoded, [{ ruleId: 'active-xss', severity: 'low', marker: 'xss-reflected', evidence: 'q' }]);

  assert.deepEqual(analyzeProbeResponse(xss, resp({ body: 'nothing here' })), []);
});

test('analyzes error-based SQLi from a DB signature in the body', () => {
  const probes = generateProbes(base(), [{ location: 'query', name: 'q', value: 'hi' }], { token: 'tok' });
  const sqli = probeOf('error-sqli', probes);
  assert.equal(new URL(sqli.request.url).searchParams.get('q'), "hi'");
  const found = analyzeProbeResponse(sqli, resp({ body: 'Error: You have an error in your SQL syntax near ...' }));
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'high');
  assert.equal(found[0].ruleId, 'active-sqli');
  assert.ok(found[0].evidence?.startsWith('q · '));

  assert.deepEqual(analyzeProbeResponse(sqli, resp({ body: 'all good' })), []);
});

test('analyzes open redirect only when a 3xx Location points at the marker host', () => {
  const probes = generateProbes(base({ url: 'https://app.example/go?next=/home' }),
    [{ location: 'query', name: 'next', value: '/home' }], { token: 'tok' });
  const redir = probeOf('open-redirect', probes);
  const loc: Header[] = [{ name: 'Location', value: `https://${redir.marker}.example.net/` }];

  const hit = analyzeProbeResponse(redir, resp({ status: 302, headers: loc }));
  assert.deepEqual(hit, [{ ruleId: 'active-open-redirect', severity: 'high', marker: 'redirect-location', evidence: 'next' }]);

  // A 200 with the same Location is not a redirect; a 3xx elsewhere is not our marker.
  assert.deepEqual(analyzeProbeResponse(redir, resp({ status: 200, headers: loc })), []);
  assert.deepEqual(analyzeProbeResponse(redir, resp({ status: 302,
    headers: [{ name: 'Location', value: 'https://app.example/home' }] })), []);
});

test('injects into a urlencoded body point without disturbing siblings', () => {
  const b = base({ method: 'POST', url: 'https://app.example/x', body: 'user=alice&q=hi' });
  const probes = generateProbes(b, [{ location: 'body', name: 'q', value: 'hi' }], { token: 'tok' });
  const sqli = probeOf('error-sqli', probes);
  assert.ok(sqli.request.body?.startsWith('user=alice&q='));
  assert.ok(sqli.request.body?.includes(encodeURIComponent("hi'")));
});
