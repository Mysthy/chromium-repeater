import assert from 'node:assert/strict';
import { describe, expect, it } from 'vitest';
import type { ScanJobRequest, StreamEvent } from '../../core/execserver/protocol';
import { cancelJob, fetchHealth, streamJob, submitJob, type ExecEndpoint } from './client';

const ENDPOINT: ExecEndpoint = { url: 'http://127.0.0.1:8732/', token: 'secret-token' };

const encodeFrame = (id: number, event: StreamEvent): string => `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;

interface Call { url: string; init: RequestInit }

/** A fetch stub that records every call and returns queued responses (or one factory) in order. */
function fakeFetch(responses: Array<(call: Call) => Response | Promise<Response>>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { url: String(input), init: init ?? {} };
    calls.push(call);
    const factory = responses[Math.min(i, responses.length - 1)];
    i += 1;
    if (!factory) throw new Error('no fake response queued');
    return factory(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Build an SSE Response from text chunks. When `signal` is given the stream stays open and errors on abort. */
function sseResponse(chunks: string[], opts: { status?: number; keepOpenFor?: AbortSignal } = {}): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (opts.keepOpenFor) {
        if (opts.keepOpenFor.aborted) controller.error(new DOMException('aborted', 'AbortError'));
        else opts.keepOpenFor.addEventListener('abort', () => {
          try { controller.error(new DOMException('aborted', 'AbortError')); } catch { /* already closed */ }
        }, { once: true });
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, { status: opts.status ?? 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const authOf = (init: RequestInit): string | undefined =>
  (init.headers as Record<string, string> | undefined)?.Authorization;
const headerOf = (init: RequestInit, name: string): string | undefined =>
  (init.headers as Record<string, string> | undefined)?.[name];

describe('fetchHealth', () => {
  it('parses a valid health body and sends no auth', async () => {
    const { fetchImpl, calls } = fakeFetch([
      () => jsonResponse({ ok: true, version: '0.1.0', tools: [{ id: 'echo', title: 'echo', capabilities: ['fuzz'] }] }),
    ]);
    const health = await fetchHealth(ENDPOINT, { fetchImpl });
    assert.equal(health.version, '0.1.0');
    assert.equal(health.tools[0]!.id, 'echo');
    assert.equal(calls[0]!.url, 'http://127.0.0.1:8732/health');
    assert.equal(authOf(calls[0]!.init), undefined);
  });

  it('rejects on a non-200 with the server error message', async () => {
    const { fetchImpl } = fakeFetch([() => jsonResponse({ ok: false, error: 'boom' }, 500)]);
    await expect(fetchHealth(ENDPOINT, { fetchImpl })).rejects.toThrow('boom');
  });
});

describe('submitJob', () => {
  const request: ScanJobRequest = { v: 1, tool: 'echo', target: { method: 'GET', url: 'http://h/p?a=1', headers: [] } };

  it('POSTs the request with a bearer token and returns the job id', async () => {
    const { fetchImpl, calls } = fakeFetch([() => jsonResponse({ id: 'job-1' }, 201)]);
    const id = await submitJob(ENDPOINT, request, { fetchImpl });
    assert.equal(id, 'job-1');
    assert.equal(calls[0]!.url, 'http://127.0.0.1:8732/jobs');
    assert.equal(calls[0]!.init.method, 'POST');
    assert.equal(authOf(calls[0]!.init), 'Bearer secret-token');
    assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), request);
  });

  it('rejects when the server returns an error or no id', async () => {
    const bad = fakeFetch([() => jsonResponse({ ok: false, error: 'tool not available' }, 400)]);
    await expect(submitJob(ENDPOINT, request, { fetchImpl: bad.fetchImpl })).rejects.toThrow('tool not available');
    const noId = fakeFetch([() => jsonResponse({}, 201)]);
    await expect(submitJob(ENDPOINT, request, { fetchImpl: noId.fetchImpl })).rejects.toThrow(/job id/);
  });
});

describe('cancelJob', () => {
  it('returns true on an acknowledged cancel and false otherwise', async () => {
    const ok = fakeFetch([() => jsonResponse({ ok: true })]);
    assert.equal(await cancelJob(ENDPOINT, 'job-1', { fetchImpl: ok.fetchImpl }), true);
    assert.equal(ok.calls[0]!.url, 'http://127.0.0.1:8732/jobs/job-1/cancel');
    const gone = fakeFetch([() => jsonResponse({ ok: false }, 404)]);
    assert.equal(await cancelJob(ENDPOINT, 'job-1', { fetchImpl: gone.fetchImpl }), false);
  });
});

describe('streamJob', () => {
  const status: StreamEvent = { type: 'status', state: 'running' };
  const log: StreamEvent = { type: 'log', stream: 'stdout', line: 'working', at: 1 };
  const finding: StreamEvent = {
    type: 'finding',
    finding: { tool: 'sqlmap', ruleId: 'sqlmap-injectable', severity: 'high', title: 'injectable', param: 'q' },
  };
  const done: StreamEvent = { type: 'done', state: 'succeeded', exitCode: 0 };

  it('streams every event in order to the job completion and tracks the last id', async () => {
    const wire = encodeFrame(1, status) + encodeFrame(2, log) + encodeFrame(3, finding) + encodeFrame(4, done);
    const { fetchImpl, calls } = fakeFetch([() => sseResponse([': open\n\n', wire])]);
    const events: StreamEvent[] = [];
    const result = await streamJob(ENDPOINT, 'job-1', { onEvent: f => events.push(f.event), deps: { fetchImpl } });
    assert.deepEqual(events, [status, log, finding, done]);
    assert.deepEqual(result, { lastId: 4, done: true });
    assert.equal(headerOf(calls[0]!.init, 'Last-Event-ID'), undefined); // no resume on the first attempt
    assert.equal(authOf(calls[0]!.init), 'Bearer secret-token');
  });

  it('reconnects with Last-Event-ID when the stream drops before done', async () => {
    const { fetchImpl, calls } = fakeFetch([
      () => sseResponse([encodeFrame(1, status) + encodeFrame(2, log)]), // ends (closes) without a done frame
      () => sseResponse([encodeFrame(3, done)]),
    ]);
    const events: StreamEvent[] = [];
    const result = await streamJob(ENDPOINT, 'job-1', {
      onEvent: f => events.push(f.event), reconnectDelayMs: 0, deps: { fetchImpl },
    });
    assert.deepEqual(events, [status, log, done]);
    assert.equal(result.done, true);
    assert.equal(calls.length, 2);
    assert.equal(headerOf(calls[1]!.init, 'Last-Event-ID'), '2'); // resumes after the last id it saw
  });

  it('stops without reconnecting on a terminal 4xx (job gone / auth)', async () => {
    const { fetchImpl, calls } = fakeFetch([() => jsonResponse({ ok: false, error: 'unknown job' }, 404)]);
    let error: string | undefined;
    const result = await streamJob(ENDPOINT, 'job-x', {
      onEvent: () => {}, onError: e => { error = e; }, reconnectDelayMs: 0, deps: { fetchImpl },
    });
    assert.equal(error, 'unknown job');
    assert.equal(result.done, false);
    assert.equal(calls.length, 1);
  });

  it('ends cleanly (no error, done:false) when the caller aborts mid-stream', async () => {
    const controller = new AbortController();
    const { fetchImpl } = fakeFetch([
      call => sseResponse([encodeFrame(1, status)], { keepOpenFor: (call.init.signal ?? undefined) as AbortSignal | undefined }),
    ]);
    const events: StreamEvent[] = [];
    let error: string | undefined;
    const promise = streamJob(ENDPOINT, 'job-1', {
      onEvent: f => { events.push(f.event); if (f.event.type === 'status') controller.abort(); },
      onError: e => { error = e; },
      signal: controller.signal,
      reconnectDelayMs: 0,
      deps: { fetchImpl },
    });
    const result = await promise;
    assert.deepEqual(events, [status]);
    assert.equal(result.done, false);
    assert.equal(error, undefined);
  });

  it('gives up after exhausting reconnects and reports the drop', async () => {
    const { fetchImpl, calls } = fakeFetch([() => sseResponse([encodeFrame(1, status)])]); // always closes without done
    let error: string | undefined;
    const result = await streamJob(ENDPOINT, 'job-1', {
      onEvent: () => {}, onError: e => { error = e; }, maxReconnects: 2, reconnectDelayMs: 0, deps: { fetchImpl },
    });
    assert.equal(result.done, false);
    assert.match(error ?? '', /before the job finished/);
    assert.equal(calls.length, 3); // initial attempt + 2 reconnects
  });
});
