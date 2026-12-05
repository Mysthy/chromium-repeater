import { expect, test } from 'vitest';
import { utf8Encode } from '../../core/bytes';
import { inspectStructure, parseStructureRequest } from './structure';

test('preserves duplicate names and source offsets in JSON objects', () => {
  const input = '{"item":"secret","item":[false,12]}';
  const result = inspectStructure(utf8Encode(input), 'application/json; charset=utf-8', false);
  expect(result.state).toBe('complete');
  const entries = result.fields.filter(f => f.name === 'item');
  expect(entries.map(f => input.slice(f.start, f.end))).toEqual(['"secret"', '[false,12]']);
  expect(JSON.stringify(result)).not.toContain('secret');
});

test('preserves duplicate encoded form keys, excluding the original values', () => {
  const result = inspectStructure(utf8Encode('a=first&%61=second'), 'application/x-www-form-urlencoded', false);
  expect(result.fields.map(({ name, start, end }) => [name, start, end])).toEqual([['a', 0, 7], ['a', 8, 18]]);
});

test('returns byte offsets for multipart parts and detects a missing closing boundary', () => {
  const first = '--sample\r\nContent-Disposition: form-data; name="item"; filename="private"\r\n\r\n';
  const body = first + 'öX\r\n--sample--\r\n';
  const mime = 'multipart/form-data; boundary="sample"';
  const complete = inspectStructure(utf8Encode(body), mime, false);
  expect(complete).toMatchObject({ state: 'complete', unit: 'bytes',
    fields: [{ name: 'item', kind: 'file', start: first.length, end: first.length + 3 }] });
  expect(JSON.stringify(complete)).not.toContain('private');
  expect(inspectStructure(utf8Encode(first + 'öX'), mime, true).state).toBe('partial');
});

test('bounded JSON parsing yields a partial result on deeply nested input', () => {
  const data = utf8Encode('['.repeat(120) + '1' + ']'.repeat(120));
  expect(inspectStructure(data, 'application/json', false).state).toBe('partial');
});

test('accepts only well-formed structure worker requests', () => {
  const bytes = utf8Encode('{}');
  expect(parseStructureRequest({ bytes, mime: 'application/json', truncated: false }))
    .toEqual({ bytes, mime: 'application/json', truncated: false });
  expect(parseStructureRequest(null)).toBeUndefined();
  expect(parseStructureRequest('{}')).toBeUndefined();
  expect(parseStructureRequest({ bytes: [1, 2], mime: 'application/json', truncated: false })).toBeUndefined();
  expect(parseStructureRequest({ bytes, mime: 7, truncated: false })).toBeUndefined();
  expect(parseStructureRequest({ bytes, mime: 'text/plain' })).toBeUndefined();
});
