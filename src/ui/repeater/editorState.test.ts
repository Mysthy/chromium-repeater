import { describe, expect, it, vi } from 'vitest';
import { createRequestState, isRepeatedSubmitKey } from './editorState';

const state = (raw: string) => createRequestState({ raw, label: 'test', onChange: vi.fn(), onSubmit: vi.fn() });
const insertAt = (raw: string, at: number, text: string) => raw.slice(0, at) + text + raw.slice(at);
/** Editor positions count a line break as one character, so CRLF text needs its offsets translated. */
const docPos = (raw: string, index: number) => index - (raw.slice(0, index).split('\r\n').length - 1);

describe('request editor document', () => {
  // A lone LF and a lone CR inside a CRLF request: invisible in a plain textarea, and different on the wire.
  const crlfWithLoneBreaks = 'POST /x HTTP/1.1\r\nHost: a.test\r\nX-Odd: one\ntwo\rthree\r\n\r\nbody\nline2\rline3';

  it('keeps raw text byte-identical from seed through an edit to sliceDoc', () => {
    const initial = state(crlfWithLoneBreaks);
    expect(initial.sliceDoc()).toBe(crlfWithLoneBreaks);
    // lines are split only on CRLF; the lone breaks are characters inside a line
    expect(initial.doc.lines).toBe(5);
    expect(initial.doc.line(3).text).toBe('X-Odd: one\ntwo\rthree');
    const at = crlfWithLoneBreaks.indexOf('two');
    const edited = initial.update({ changes: { from: docPos(crlfWithLoneBreaks, at), insert: 'Z' } }).state;
    expect(edited.sliceDoc()).toBe(insertAt(crlfWithLoneBreaks, at, 'Z'));
    // deleting the character after a lone CR does not disturb the other breaks either
    const text = edited.sliceDoc();
    const p = text.indexOf('\rthree') + 1;
    const removed = edited.update({ changes: { from: docPos(text, p), to: docPos(text, p) + 1 } }).state;
    expect(removed.sliceDoc()).toBe(text.slice(0, p) + text.slice(p + 1));
  });

  it('handles an LF-only document that contains lone CR characters', () => {
    const raw = 'GET / HTTP/1.1\nHost: a.test\nX: a\rb\n\n';
    const s = state(raw);
    expect(s.doc.lines).toBe(5);
    expect(s.sliceDoc()).toBe(raw);
    expect(s.update({ changes: { from: raw.length, insert: 'tail\rx' } }).state.sliceDoc()).toBe(`${raw}tail\rx`);
  });

  it('inserts new lines with the separator the document already uses', () => {
    const s = state('a\r\nb');
    expect(s.update({ changes: { from: 1, insert: s.lineBreak } }).state.sliceDoc()).toBe('a\r\n\r\nb');
    expect(s.lineBreak).toBe('\r\n');
    expect(state('a\nb').lineBreak).toBe('\n');
  });

  it('round-trips arbitrary mixes of breaks', () => {
    const samples = ['', '\r', '\n', '\r\n', '\r\r\n\n', 'a\r\n\n\rb\r\n', 'x\n\ny\r\rz'];
    for (const raw of samples) expect(state(raw).sliceDoc()).toBe(raw);
  });
});

describe('isRepeatedSubmitKey', () => {
  const key = (over: Partial<KeyboardEvent>) => ({ key: 'Enter', ctrlKey: true, metaKey: false, repeat: false, ...over });
  it('flags only auto-repeated Ctrl/Cmd+Enter', () => {
    expect(isRepeatedSubmitKey(key({ repeat: true }))).toBe(true);
    expect(isRepeatedSubmitKey(key({ repeat: true, ctrlKey: false, metaKey: true }))).toBe(true);
    expect(isRepeatedSubmitKey(key({ repeat: false }))).toBe(false);
    expect(isRepeatedSubmitKey(key({ repeat: true, ctrlKey: false }))).toBe(false);
    expect(isRepeatedSubmitKey(key({ repeat: true, key: 'a' }))).toBe(false);
  });
});
