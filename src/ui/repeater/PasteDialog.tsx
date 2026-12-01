import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import type { RepeaterTab } from '../../shared/model';
import { useI18n } from '../i18n';
import { createTabFromPaste, formatHostPort, nextFocusIndex, pasteInto, type Scheme } from './model';

export type CreateResult = { ok: true } | { ok: false; error: string };

export interface PasteDialogProps {
  tabs: readonly RepeaterTab[];
  /** Resolves when the tab is stored. The dialog stays open, with the error shown, when it fails. */
  onCreate: (tab: RepeaterTab) => Promise<CreateResult>;
  onCancel: () => void;
}

const FOCUSABLE = 'textarea:not(:disabled), select:not(:disabled), input:not(:disabled), button:not(:disabled)';

export function PasteDialog({ tabs, onCreate, onCancel }: PasteDialogProps) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [scheme, setScheme] = useState<Scheme>('https');
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;

  useEffect(() => {
    mounted.current = true;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    areaRef.current?.focus();
    return () => {
      mounted.current = false;
      opener?.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !busyRef.current) cancelRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Tab and Shift+Tab cycle inside the dialog; the page behind it is not reachable while it is open.
  const trapFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null || el === document.activeElement);
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLElement);
    items[nextFocusIndex(items.length, current, event.shiftKey)].focus();
  };

  // The clipboard text is read from the event itself, so a lone CR survives (a textarea would fold it into LF).
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const clip = event.clipboardData?.getData('text/plain');
    if (clip === undefined) return;
    event.preventDefault();
    const area = event.currentTarget;
    const next = pasteInto(text, area.selectionStart, area.selectionEnd, clip);
    setText(next.text);
    setSubmitError(null);
    requestAnimationFrame(() => areaRef.current?.setSelectionRange(next.caret, next.caret));
  };

  const result = useMemo(
    () => createTabFromPaste({ text, scheme, tabs, now: Date.now(), id: 'preview' }),
    [text, scheme, tabs],
  );
  const touched = text.trim().length > 0;

  const create = async () => {
    if (busyRef.current) return;
    const final = createTabFromPaste({ text, scheme, tabs, now: Date.now(), id: crypto.randomUUID() });
    if (!final.ok) return;
    busyRef.current = true;
    setBusy(true);
    setSubmitError(null);
    let outcome: CreateResult;
    try {
      outcome = await onCreate(final.tab);
    } catch (err) {
      outcome = { ok: false, error: err instanceof Error && err.message ? err.message : t('repeater.paste.saveFailed') };
    }
    busyRef.current = false;
    if (!mounted.current) return;
    setBusy(false);
    if (!outcome.ok) {
      setSubmitError(outcome.error);
      requestAnimationFrame(() => areaRef.current?.focus());
    }
  };

  return (
    <div className="repeater-overlay" role="presentation" onMouseDown={e => e.target === e.currentTarget && !busy && onCancel()}>
      <div
        ref={dialogRef}
        className="repeater-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="paste-title"
        onKeyDown={trapFocus}
      >
        <h2 id="paste-title">{t('repeater.paste.title')}</h2>
        <p className="muted">
          {t('repeater.paste.desc')}
        </p>
        <textarea
          ref={areaRef}
          className="input mono repeater-paste-area"
          spellCheck={false}
          placeholder={'POST /api/login HTTP/1.1\nHost: example.com\nContent-Type: application/json\n\n{"user":"a"}'}
          value={text}
          aria-label={t('repeater.paste.areaAria')}
          disabled={busy}
          onPaste={onPaste}
          onChange={e => {
            setText(e.target.value);
            setSubmitError(null);
          }}
        />
        <div className="repeater-dialog-row">
          <label className="repeater-field">
            <span>{t('repeater.paste.schemeLabel')}</span>
            <select className="input" value={scheme} disabled={busy} onChange={e => setScheme(e.target.value as Scheme)}>
              <option value="https">https</option>
              <option value="http">http</option>
            </select>
          </label>
          <div className="repeater-paste-result" aria-live="polite">
            {!touched && <span className="muted">{t('repeater.paste.hint')}</span>}
            {touched && !result.ok && <span className="error-text">{result.error}</span>}
            {touched && result.ok && (
              <span>
                {t('repeater.destination')} <span className="mono">{result.tab.target.scheme}://{formatHostPort(result.tab.target)}</span>
                {result.warnings.length > 0 && (
                  <span className="repeater-warn-text"> · {result.warnings.join(' · ')}</span>
                )}
              </span>
            )}
          </div>
        </div>
        {submitError && (
          <div className="repeater-banner repeater-banner-danger" role="alert">
            {t('repeater.paste.submitErr', { error: submitError })}
          </div>
        )}
        <div className="repeater-dialog-actions">
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>{t('common.cancel')}</button>
          <button type="button" className="btn btn-primary" disabled={!result.ok || busy} onClick={() => void create()}>
            {busy ? t('repeater.paste.creating') : t('repeater.paste.create')}
          </button>
        </div>
      </div>
    </div>
  );
}
