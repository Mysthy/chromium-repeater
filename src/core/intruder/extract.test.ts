import assert from 'node:assert/strict';
import { test } from 'vitest';
import { runGrepExtract, runGrepMatch } from './extract';

const body = 'HTTP/1.1 200 OK\r\nX-Token: abc123\r\n\r\n<input name="csrf" value="TOK-42">Welcome admin';

test('runGrepMatch: substring (case), regex, and invalid regex', () => {
  const result = runGrepMatch(body, [
    { id: 'admin', pattern: 'ADMIN' },
    { id: 'admin-cs', pattern: 'ADMIN', caseSensitive: true },
    { id: 'token', pattern: 'TOK-\\d+', isRegex: true },
    { id: 'bad', pattern: '(', isRegex: true },
  ]);
  assert.deepEqual(result, { admin: true, 'admin-cs': false, token: true, bad: false });
});

test('runGrepExtract: between delimiters and regex group', () => {
  const result = runGrepExtract(body, [
    { id: 'csrf', mode: 'between', start: 'value="', end: '"' },
    { id: 'header', mode: 'regex', pattern: 'X-Token: (\\S+)' },
    { id: 'whole', mode: 'regex', pattern: 'TOK-\\d+', group: 0 },
    { id: 'miss', mode: 'between', start: 'nope', end: '"' },
  ]);
  assert.deepEqual(result, { csrf: 'TOK-42', header: 'abc123', whole: 'TOK-42', miss: null });
});

test('between with empty delimiters takes from start / to end', () => {
  assert.deepEqual(runGrepExtract('abcEND', [{ id: 'x', mode: 'between', start: '', end: 'END' }]), { x: 'abc' });
});
