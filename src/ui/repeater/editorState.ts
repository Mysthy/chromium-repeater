import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { EditorState, Prec, RangeSetBuilder, type Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { lineSeparatorFor } from './model';

const methodMark = Decoration.mark({ class: 'cm-http-method' });
const targetMark = Decoration.mark({ class: 'cm-http-target' });
const versionMark = Decoration.mark({ class: 'cm-http-version' });
const headerNameMark = Decoration.mark({ class: 'cm-http-header-name' });
const headerValueMark = Decoration.mark({ class: 'cm-http-header-value' });

/** Highlights the request line and header names; everything after the first blank line is the body. */
function buildDecorations(state: EditorState): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = state.doc;
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    if (n === 1) {
      const m = /^(\S+)([ \t]+)(\S+)([ \t]+)(HTTP\/\d(?:\.\d)?)[ \t]*$/.exec(line.text);
      if (m) {
        let at = line.from;
        builder.add(at, at + m[1].length, methodMark);
        at += m[1].length + m[2].length;
        builder.add(at, at + m[3].length, targetMark);
        at += m[3].length + m[4].length;
        builder.add(at, at + m[5].length, versionMark);
      }
      continue;
    }
    if (line.text === '') break;
    const colon = line.text.indexOf(':');
    if (colon > 0 && !/^[ \t]/.test(line.text)) {
      builder.add(line.from, line.from + colon, headerNameMark);
      if (colon + 1 < line.text.length) builder.add(line.from + colon + 1, line.to, headerValueMark);
    }
  }
  return builder.finish();
}

const httpHighlight = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view.state);
    }
    update(update: ViewUpdate) {
      if (update.docChanged) this.decorations = buildDecorations(update.state);
    }
  },
  { decorations: plugin => plugin.decorations },
);

export const editorTheme = EditorView.theme(
  {
    '&': { height: '100%', backgroundColor: 'var(--bg-0)', color: 'var(--text)', fontSize: '12px' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.55', overflow: 'auto' },
    '.cm-content': { caretColor: 'var(--accent)', padding: '8px 0' },
    '.cm-cursor': { borderLeftColor: 'var(--accent)' },
    '.cm-gutters': {
      backgroundColor: 'var(--bg-1)',
      color: 'var(--text-muted)',
      borderRight: '1px solid var(--border)',
      borderTop: 'none',
      borderBottom: 'none',
      borderLeft: 'none',
    },
    '.cm-activeLine': { backgroundColor: 'var(--cm-active-line)' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
      backgroundColor: 'var(--cm-selection) !important',
    },
    // A lone LF or CR inside a CRLF request is shown as a visible control picture.
    '.cm-specialChar': { color: 'var(--danger-text)', fontWeight: '700' },
    '.cm-http-method': { color: 'var(--accent)', fontWeight: '700' },
    '.cm-http-target': { color: 'var(--info)' },
    '.cm-http-version': { color: 'var(--text-muted)' },
    '.cm-http-header-name': { color: 'var(--header-key)' },
    '.cm-http-header-value': { color: 'var(--text)' },
  },
);

/** Ctrl/Cmd+Enter that the OS repeats while the keys are held: it must not send again. */
export function isRepeatedSubmitKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'repeat'>): boolean {
  return event.key === 'Enter' && (event.ctrlKey || event.metaKey) && event.repeat;
}

export interface RequestStateOptions {
  raw: string;
  label: string;
  onChange: (raw: string) => void;
  onSubmit: () => void;
}

/**
 * Editor state for a raw request. The document is split only on the separator the stored text already uses, so any
 * other line break (a lone LF or CR inside a CRLF request) stays an ordinary, visible character and `sliceDoc()`
 * returns exactly the bytes that were loaded.
 */
export function createRequestState({ raw, label, onChange, onSubmit }: RequestStateOptions): EditorState {
  const separator = lineSeparatorFor(raw);
  const extensions: Extension[] = [
    EditorState.lineSeparator.of(separator),
    // Pasted text uses the document's line break, so it never carries a stray lone LF or CR.
    EditorView.clipboardInputFilter.of(text => text.replace(/\r\n|\r|\n/g, separator)),
    Prec.highest(
      EditorView.domEventHandlers({
        keydown(event) {
          if (!isRepeatedSubmitKey(event)) return false;
          event.preventDefault();
          return true;
        },
      }),
    ),
    lineNumbers(),
    highlightSpecialChars(),
    history(),
    EditorView.lineWrapping,
    httpHighlight,
    editorTheme,
    EditorView.contentAttributes.of({ 'aria-label': label, spellcheck: 'false' }),
    keymap.of([
      {
        key: 'Mod-Enter',
        run: () => {
          onSubmit();
          return true;
        },
      },
      ...defaultKeymap,
      ...historyKeymap,
    ]),
    EditorView.updateListener.of(update => {
      // sliceDoc joins lines with the document's line separator, so CRLF text stays CRLF.
      if (update.docChanged) onChange(update.state.sliceDoc());
    }),
  ];
  return EditorState.create({ doc: raw, extensions });
}
