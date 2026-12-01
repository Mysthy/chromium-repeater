import { EditorView } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import { createRequestState } from './editorState';

export interface RequestEditorProps {
  /** Initial text. The editor owns the document afterwards; remount (key) to load another request. */
  initialRaw: string;
  onChange: (raw: string) => void;
  onSubmit: () => void;
  label: string;
}

export function RequestEditor({ initialRaw, onChange, onSubmit, label }: RequestEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  onChangeRef.current = onChange;
  onSubmitRef.current = onSubmit;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const view = new EditorView({
      parent,
      state: createRequestState({
        raw: initialRaw,
        label,
        onChange: raw => onChangeRef.current(raw),
        onSubmit: () => onSubmitRef.current(),
      }),
    });
    return () => view.destroy();
    // The document is seeded once per mount; the parent remounts the editor per Repeater tab.
  }, []);

  return <div className="repeater-editor" ref={hostRef} />;
}
