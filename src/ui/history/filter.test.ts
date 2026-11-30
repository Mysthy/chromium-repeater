import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { toSummary } from '../../shared/model';
import { exchange } from '../../test/exchange';
import {
  DEFAULT_HISTORY_FILTER,
  filterExchanges,
  getMimeCategory,
  getStatusClass,
  isFilterActive,
  matchesFilter,
} from './filter';

describe('getMimeCategory', () => {
  test('classifies standard, vendor, parameterized, and unknown MIME types', () => {
    assert.equal(getMimeCategory('text/html; charset=utf-8'), 'html');
    assert.equal(getMimeCategory('application/xhtml+xml'), 'html');
    assert.equal(getMimeCategory('application/javascript'), 'script');
    assert.equal(getMimeCategory('text/javascript; charset=utf-8'), 'script');
    assert.equal(getMimeCategory('text/css'), 'css');
    assert.equal(getMimeCategory('application/json; charset=utf-8'), 'json');
    assert.equal(getMimeCategory('application/problem+json'), 'json');
    assert.equal(getMimeCategory('application/xml'), 'xml');
    assert.equal(getMimeCategory('application/atom+xml'), 'xml');
    assert.equal(getMimeCategory('image/png'), 'image');
    assert.equal(getMimeCategory('image/svg+xml'), 'image');
    assert.equal(getMimeCategory('font/woff2'), 'font');
    assert.equal(getMimeCategory('application/x-font-ttf'), 'font');
    assert.equal(getMimeCategory('audio/mpeg'), 'media');
    assert.equal(getMimeCategory('video/mp4'), 'media');
    assert.equal(getMimeCategory('text/plain'), 'other');
    assert.equal(getMimeCategory('application/octet-stream'), 'other');
    assert.equal(getMimeCategory(undefined), 'other');
    assert.equal(getMimeCategory(''), 'other');
  });
});

describe('getStatusClass', () => {
  test('classifies 1xx..5xx, failed, and none', () => {
    assert.equal(getStatusClass({ status: 101, flags: [] }), '1xx');
    assert.equal(getStatusClass({ status: 200, flags: [] }), '2xx');
    assert.equal(getStatusClass({ status: 304, flags: ['not-modified'] }), '3xx');
    assert.equal(getStatusClass({ status: 404, flags: [] }), '4xx');
    assert.equal(getStatusClass({ status: 503, flags: [] }), '5xx');
    assert.equal(getStatusClass({ status: undefined, flags: [] }), 'none');
    assert.equal(getStatusClass({ status: 0, flags: [] }), 'none');
    assert.equal(getStatusClass({ status: undefined, flags: ['failed'] }), 'failed');
    assert.equal(getStatusClass({ status: 200, flags: [], error: 'net::ERR_ABORTED' }), 'failed');
  });
});

describe('HistoryFilter predicates', () => {
  const apiPost = toSummary(exchange({
    id: '1',
    method: 'POST',
    url: 'https://api.example.test/v1/items',
    host: 'api.example.test',
    status: 201,
    mimeType: 'application/json; charset=utf-8',
    source: 'cdp',
    flags: ['from-cache'],
    inScope: true,
  }));

  const imgGet = toSummary(exchange({
    id: '2',
    method: 'GET',
    url: 'https://cdn.other.test/logo.png',
    host: 'cdn.other.test',
    status: 302,
    mimeType: 'image/png',
    source: 'webRequest',
    flags: ['redirect'],
    inScope: false,
  }));

  const failedReq = toSummary(exchange({
    id: '3',
    method: 'DELETE',
    url: 'https://api.example.test/v1/items/9',
    host: 'api.example.test',
    status: undefined,
    error: 'net::ERR_CONNECTION_REFUSED',
    source: 'cdp',
    flags: ['failed'],
    inScope: true,
  }));

  const gapRow = toSummary(exchange({
    id: 'gap:r:200',
    kind: 'capture-gap',
    source: 'cdp',
    inScope: false,
    method: '',
    url: '',
    host: '',
    status: undefined,
    gap: { reason: 'service worker restarted', from: 200, to: 250 },
  }));

  test('default filter is inactive and passes all rows including capture gaps', () => {
    assert.equal(isFilterActive(DEFAULT_HISTORY_FILTER), false);
    const out = filterExchanges([apiPost, imgGet, failedReq, gapRow], DEFAULT_HISTORY_FILTER);
    assert.deepEqual(out.map(r => r.id), ['1', '2', '3', 'gap:r:200']);
  });

  test('inScopeOnly filters exchanges while preserving capture-gap markers', () => {
    const filter = { ...DEFAULT_HISTORY_FILTER, inScopeOnly: true };
    assert.equal(isFilterActive(filter), true);
    const out = filterExchanges([apiPost, imgGet, failedReq, gapRow], filter);
    assert.deepEqual(out.map(r => r.id), ['1', '3', 'gap:r:200']);
  });

  test('filters by hostContains, methods, statusClasses, mimeCategories, sources, and flags', () => {
    assert.equal(matchesFilter(apiPost, { ...DEFAULT_HISTORY_FILTER, hostContains: 'EXAMPLE' }), true);
    assert.equal(matchesFilter(imgGet, { ...DEFAULT_HISTORY_FILTER, hostContains: 'EXAMPLE' }), false);

    assert.equal(matchesFilter(apiPost, { ...DEFAULT_HISTORY_FILTER, methods: ['post'] }), true);
    assert.equal(matchesFilter(imgGet, { ...DEFAULT_HISTORY_FILTER, methods: ['POST'] }), false);

    assert.equal(matchesFilter(failedReq, { ...DEFAULT_HISTORY_FILTER, statusClasses: ['failed'] }), true);
    assert.equal(matchesFilter(apiPost, { ...DEFAULT_HISTORY_FILTER, statusClasses: ['failed'] }), false);

    assert.equal(matchesFilter(apiPost, { ...DEFAULT_HISTORY_FILTER, mimeCategories: ['json'] }), true);
    assert.equal(matchesFilter(imgGet, { ...DEFAULT_HISTORY_FILTER, mimeCategories: ['image'] }), true);

    assert.equal(matchesFilter(imgGet, { ...DEFAULT_HISTORY_FILTER, sources: ['webRequest'] }), true);
    assert.equal(matchesFilter(gapRow, { ...DEFAULT_HISTORY_FILTER, sources: ['webRequest'] }), false);
    assert.equal(matchesFilter(gapRow, { ...DEFAULT_HISTORY_FILTER, sources: ['cdp'] }), true);

    assert.equal(matchesFilter(imgGet, { ...DEFAULT_HISTORY_FILTER, flags: ['redirect', 'popup'] }), true);
    assert.equal(matchesFilter(apiPost, { ...DEFAULT_HISTORY_FILTER, flags: ['redirect', 'popup'] }), false);
  });

  test('searchMatchIds filters exchanges by matching IDs and hides capture-gap rows', () => {
    const filter = { ...DEFAULT_HISTORY_FILTER, searchMatchIds: new Set(['2']) };
    const out = filterExchanges([apiPost, imgGet, failedReq, gapRow], filter);
    assert.deepEqual(out.map(r => r.id), ['2']);
  });
});
