import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { ActiveBaseRequest } from '../scanner/active';
import {
  buildScanJobRequest,
  decodeSseFrames,
  execFindingToFinding,
  execFindingToRow,
  execTargetFromBase,
  focusFromPoints,
  isExecFinding,
  isStreamEvent,
  parseHealthResponse,
  type ExecFinding,
  type StreamEvent,
} from './protocol';

/** The server's exact frame format (server/src/protocol.ts encodeSseFrame), inlined so the decoder is tested as its inverse. */
function encodeSseFrame(id: number, event: StreamEvent): string {
  return `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
}

const baseRequest = (over: Partial<ActiveBaseRequest> = {}): ActiveBaseRequest => ({
  method: 'POST',
  url: 'https://target.example/search?q=hello&page=2',
  headers: [
    { name: 'Host', value: 'target.example' },
    { name: 'Content-Type', value: 'application/x-www-form-urlencoded' },
    { name: 'Content-Length', value: '13' },
  ],
  body: 'user=admin&id=7',
  ...over,
});

describe('execTargetFromBase', () => {
  it('copies method/url/body and drops the recomputed Content-Length header', () => {
    const target = execTargetFromBase(baseRequest());
    assert.equal(target.method, 'POST');
    assert.equal(target.url, 'https://target.example/search?q=hello&page=2');
    assert.equal(target.body, 'user=admin&id=7');
    assert.deepEqual(target.headers.map(h => h.name), ['Host', 'Content-Type']);
  });

  it('omits an empty body', () => {
    const target = execTargetFromBase(baseRequest({ body: '' }));
    assert.equal(target.body, undefined);
    const noBody = execTargetFromBase({ method: 'GET', url: 'https://h/p?a=1', headers: [] });
    assert.equal(noBody.body, undefined);
  });
});

describe('buildScanJobRequest', () => {
  it('derives focus from every query and urlencoded-body parameter when none is given', () => {
    const req = buildScanJobRequest({ tool: 'sqlmap', base: baseRequest() });
    assert.equal(req.v, 1);
    assert.equal(req.tool, 'sqlmap');
    assert.deepEqual(req.focus, [
      { location: 'query', name: 'q' },
      { location: 'query', name: 'page' },
      { location: 'body', name: 'user' },
      { location: 'body', name: 'id' },
    ]);
    assert.equal(req.options, undefined);
  });

  it('uses only the explicitly chosen focus points, dropping their baseline values', () => {
    const req = buildScanJobRequest({
      tool: 'sqlmap',
      base: baseRequest(),
      focus: [{ location: 'body', name: 'id', value: '7' }],
    });
    assert.deepEqual(req.focus, [{ location: 'body', name: 'id' }]);
  });

  it('omits focus entirely when an empty focus array is passed (let the tool decide)', () => {
    const req = buildScanJobRequest({ tool: 'sqlmap', base: baseRequest(), focus: [] });
    assert.equal('focus' in req, false);
  });

  it('includes options only when non-empty and copies them', () => {
    const options = { level: 2, risk: 1 };
    const req = buildScanJobRequest({ tool: 'sqlmap', base: baseRequest(), focus: [], options });
    assert.deepEqual(req.options, { level: 2, risk: 1 });
    assert.notEqual(req.options, options); // defensive copy
    assert.equal(buildScanJobRequest({ tool: 'sqlmap', base: baseRequest(), options: {} }).options, undefined);
  });
});

describe('focusFromPoints', () => {
  it('maps injection points to focus and discards the value', () => {
    assert.deepEqual(
      focusFromPoints([{ location: 'query', name: 'q', value: 'x' }]),
      [{ location: 'query', name: 'q' }],
    );
  });
});

describe('decodeSseFrames', () => {
  const statusEvent: StreamEvent = { type: 'status', state: 'running' };
  const logEvent: StreamEvent = { type: 'log', stream: 'stdout', line: 'parameter q is injectable', at: 123 };
  const doneEvent: StreamEvent = { type: 'done', state: 'succeeded', exitCode: 0 };

  it('is the inverse of the server encodeSseFrame for a sequence of events', () => {
    const wire = encodeSseFrame(1, statusEvent) + encodeSseFrame(2, logEvent) + encodeSseFrame(3, doneEvent);
    const { frames, rest } = decodeSseFrames(wire);
    assert.equal(rest, '');
    assert.deepEqual(frames, [
      { id: 1, event: statusEvent },
      { id: 2, event: logEvent },
      { id: 3, event: doneEvent },
    ]);
  });

  it('skips the server keep-alive comment frames (": open", ": ping")', () => {
    const wire = ': open\n\n' + encodeSseFrame(1, statusEvent) + ': ping\n\n' + encodeSseFrame(2, doneEvent);
    const { frames } = decodeSseFrames(wire);
    assert.deepEqual(frames, [{ id: 1, event: statusEvent }, { id: 2, event: doneEvent }]);
  });

  it('returns a trailing partial frame as rest and decodes it once completed by the next chunk', () => {
    const full = encodeSseFrame(1, statusEvent) + encodeSseFrame(2, logEvent);
    const splitAt = full.length - 10;
    const first = decodeSseFrames(full.slice(0, splitAt));
    assert.deepEqual(first.frames, [{ id: 1, event: statusEvent }]);
    assert.notEqual(first.rest, '');
    const second = decodeSseFrames(first.rest + full.slice(splitAt));
    assert.deepEqual(second.frames, [{ id: 2, event: logEvent }]);
    assert.equal(second.rest, '');
  });

  it('normalizes CRLF framing from a proxy', () => {
    const wire = `id: 5\r\ndata: ${JSON.stringify(statusEvent)}\r\n\r\n`;
    const { frames } = decodeSseFrames(wire);
    assert.deepEqual(frames, [{ id: 5, event: statusEvent }]);
  });

  it('drops frames whose data is not JSON or not a StreamEvent, keeping the valid ones', () => {
    const wire =
      'id: 1\ndata: not-json\n\n'
      + 'id: 2\ndata: {"type":"bogus"}\n\n'
      + encodeSseFrame(3, doneEvent);
    const { frames } = decodeSseFrames(wire);
    assert.deepEqual(frames, [{ id: 3, event: doneEvent }]);
  });

  it('decodes a frame with no id line (event without id)', () => {
    const { frames } = decodeSseFrames(`data: ${JSON.stringify(statusEvent)}\n\n`);
    assert.deepEqual(frames, [{ event: statusEvent }]);
  });
});

describe('isStreamEvent / isExecFinding', () => {
  it('accepts well-formed events and rejects malformed ones', () => {
    assert.equal(isStreamEvent({ type: 'status', state: 'queued' }), true);
    assert.equal(isStreamEvent({ type: 'log', stream: 'stderr', line: '', at: 0 }), true);
    assert.equal(isStreamEvent({ type: 'done', state: 'failed' }), true);
    assert.equal(isStreamEvent({ type: 'status', state: 'nope' }), false);
    assert.equal(isStreamEvent({ type: 'log', stream: 'other', line: 'x', at: 1 }), false);
    assert.equal(isStreamEvent({ type: 'finding', finding: { tool: 't' } }), false);
    assert.equal(isStreamEvent(null), false);
    assert.equal(isStreamEvent([{ type: 'status', state: 'queued' }]), false);
  });

  it('validates an ExecFinding carried in a finding frame', () => {
    const finding: ExecFinding = { tool: 'sqlmap', ruleId: 'sqlmap-injectable', severity: 'high', title: 'Injectable' };
    assert.equal(isExecFinding(finding), true);
    assert.equal(isStreamEvent({ type: 'finding', finding }), true);
    assert.equal(isExecFinding({ ...finding, severity: 'critical' }), false);
    assert.equal(isExecFinding({ ...finding, param: 7 }), false);
  });
});

describe('parseHealthResponse', () => {
  it('accepts a well-formed health body with its tool list', () => {
    const res = parseHealthResponse({
      ok: true,
      version: '0.1.0',
      tools: [{ id: 'sqlmap', title: 'sqlmap', version: '1.8', capabilities: ['sqli'] }],
    });
    assert.equal(res.ok, true);
    assert.ok(res.ok && res.value.tools[0]!.id === 'sqlmap');
  });

  it('rejects a non-ok body, a missing version, and a malformed tool list', () => {
    assert.equal(parseHealthResponse({ ok: false, version: '1', tools: [] }).ok, false);
    assert.equal(parseHealthResponse({ ok: true, tools: [] }).ok, false);
    assert.equal(parseHealthResponse({ ok: true, version: '1', tools: [{ id: 'x' }] }).ok, false);
    assert.equal(parseHealthResponse({ ok: true, version: '1', tools: [{ id: 'x', title: 't', capabilities: ['nope'] }] }).ok, false);
    assert.equal(parseHealthResponse('nope').ok, false);
  });
});

describe('execFindingToFinding / execFindingToRow', () => {
  const finding: ExecFinding = {
    tool: 'sqlmap',
    ruleId: 'sqlmap-injectable',
    severity: 'high',
    title: 'Parameter q is injectable',
    param: 'q',
    dbms: 'MySQL',
    technique: 'B',
    evidence: "q=hello'",
  };

  it('maps the tool ruleId to the marker and collapses coordinates into one evidence string', () => {
    const mapped = execFindingToFinding(finding);
    assert.deepEqual(mapped, {
      ruleId: 'exec-finding',
      severity: 'high',
      marker: 'sqlmap-injectable',
      evidence: "q · MySQL · B · q=hello'",
    });
  });

  it('omits evidence when the finding carries no coordinates', () => {
    const mapped = execFindingToFinding({ tool: 'nuclei', ruleId: 'cve-x', severity: 'info', title: 'Template hit' });
    assert.equal('evidence' in mapped, false);
  });

  it('builds a Scanner-panel row with the tool title and request coordinates', () => {
    const row = execFindingToRow(finding, { method: 'GET', url: 'https://target.example/search?q=hello' });
    assert.equal(row.tool, 'sqlmap');
    assert.equal(row.title, 'Parameter q is injectable');
    assert.equal(row.method, 'GET');
    assert.equal(row.url, 'https://target.example/search?q=hello');
    assert.equal(row.severity, 'high');
    assert.equal(row.marker, 'sqlmap-injectable');
  });
});
