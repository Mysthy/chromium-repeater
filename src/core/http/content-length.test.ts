import assert from 'node:assert/strict';
import { test } from 'vitest';
import { syncContentLength } from './content-length';

test('rewrites a single Content-Length to the UTF-8 body length', () => {
  const raw = 'POST /login HTTP/1.1\r\nHost: a.test\r\nContent-Length: 3\r\n\r\npassword=héllo';
  assert.equal(syncContentLength(raw), 'POST /login HTTP/1.1\r\nHost: a.test\r\nContent-Length: 15\r\n\r\npassword=héllo');
});

test('leaves requests without, or with duplicate, Content-Length untouched', () => {
  const none = 'GET / HTTP/1.1\r\nHost: a.test\r\n\r\n';
  assert.equal(syncContentLength(none), none);
  const dup = 'POST / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nabc';
  assert.equal(syncContentLength(dup), dup);
});

test('handles LF-only line endings', () => {
  assert.equal(syncContentLength('POST / HTTP/1.1\nContent-Length: 0\n\nabcd'), 'POST / HTTP/1.1\nContent-Length: 4\n\nabcd');
});
