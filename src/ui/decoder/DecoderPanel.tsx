import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hexdump, utf8Decode, utf8Encode } from '../../core/bytes';
import { CODECS, runPipeline, smartDecode, type CodecId, type Direction, type PipelineStep, type StageResult }
  from '../../core/decoder/transforms';
import { useI18n, type MessageKey } from '../i18n';
import '../styles/decoder.css';

type View = 'text' | 'hex';

const GROUPS: { kind: 'text' | 'binary' | 'hash'; ids: CodecId[] }[] = [
  { kind: 'text', ids: CODECS.filter(c => c.kind === 'text').map(c => c.id) },
  { kind: 'binary', ids: CODECS.filter(c => c.kind === 'binary').map(c => c.id) },
  { kind: 'hash', ids: CODECS.filter(c => c.kind === 'hash').map(c => c.id) },
];
const IS_HASH = new Set(CODECS.filter(c => c.kind === 'hash').map(c => c.id));

const RENDER_CAP = 256 * 1024;

function render(bytes: Uint8Array, view: View): string {
  // Rendering is capped: a large stage output would otherwise freeze the UI thread.
  const shown = bytes.length > RENDER_CAP ? bytes.subarray(0, RENDER_CAP) : bytes;
  const text = view === 'hex' ? hexdump(shown) : utf8Decode(shown);
  return bytes.length > RENDER_CAP ? text + '\n… (' + (bytes.length - RENDER_CAP) + ' more bytes not shown)' : text;
}

export function DecoderPanel() {
  const { t } = useI18n();
  const [input, setInput] = useState('');
  const [steps, setSteps] = useState<PipelineStep[]>([]);
  const [results, setResults] = useState<StageResult[]>([]);
  const [view, setView] = useState<View>('text');
  const [smartNote, setSmartNote] = useState(false);
  const [copied, setCopied] = useState<number | null>(null);
  const runId = useRef(0);

  const inputBytes = useMemo(() => utf8Encode(input), [input]);

  useEffect(() => {
    const id = ++runId.current;
    void runPipeline(inputBytes, steps).then(next => {
      if (runId.current === id) setResults(next);
    });
  }, [inputBytes, steps]);

  const codecLabel = useCallback((id: CodecId) => t(`decoder.codec.${id}` as MessageKey), [t]);

  const addStep = () => setSteps(prev => [...prev, { codec: 'base64', direction: 'decode' }]);
  const clear = () => { setSteps([]); setSmartNote(false); };
  const updateStep = (index: number, patch: Partial<PipelineStep>) =>
    setSteps(prev => prev.map((s, i) => {
      if (i !== index) return s;
      const next = { ...s, ...patch };
      // Hashes are one-way: keep the stored direction in step with what the (disabled) selector shows.
      return IS_HASH.has(next.codec) ? { ...next, direction: 'encode' } : next;
    }));
  const removeStep = (index: number) => setSteps(prev => prev.filter((_, i) => i !== index));

  const lastBytes = steps.length === 0 ? inputBytes : results[results.length - 1]?.bytes ?? null;
  const smart = async () => {
    if (!lastBytes) return;
    const hit = await smartDecode(lastBytes);
    if (hit) { setSteps(prev => [...prev, { codec: hit.codec, direction: 'decode' }]); setSmartNote(false); }
    else setSmartNote(true);
  };

  const copy = (index: number, textValue: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(textValue).then(() => {
      setCopied(index);
      setTimeout(() => setCopied(c => (c === index ? null : c)), 1200);
    }).catch(() => undefined);
  };

  return (
    <div className="decoder-layout">
      <section className="decoder-panel">
        <header className="decoder-panel-head">
          <span className="decoder-panel-title">{t('decoder.input.title')}</span>
          <span className="decoder-bytes mono">{t('decoder.bytes', { count: inputBytes.length })}</span>
        </header>
        <textarea
          className="decoder-area mono"
          value={input}
          spellCheck={false}
          placeholder={t('decoder.input.placeholder')}
          onChange={e => setInput(e.target.value)}
          aria-label={t('decoder.input.title')}
        />
      </section>

      <div className="decoder-toolbar">
        <button type="button" className="btn btn-sm btn-primary" onClick={addStep}>{t('decoder.addStep')}</button>
        <button type="button" className="btn btn-sm" onClick={smart} disabled={!lastBytes}>{t('decoder.smartDecode')}</button>
        {steps.length > 0 && <button type="button" className="btn btn-sm" onClick={clear}>{t('decoder.clear')}</button>}
        <div className="decoder-view-toggle" role="group">
          {(['text', 'hex'] as const).map(v => (
            <button
              key={v}
              type="button"
              className={`decoder-view-btn ${view === v ? 'is-active' : ''}`}
              aria-pressed={view === v}
              onClick={() => setView(v)}
            >
              {t(`decoder.view.${v}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>

      {smartNote && <p className="decoder-note" role="status">{t('decoder.smartNone')}</p>}

      {steps.length === 0
        ? <p className="empty-note decoder-empty">{t('decoder.empty')}</p>
        : steps.map((step, i) => {
            const result = results[i];
            const stageNo = i + 1;
            const isHash = IS_HASH.has(step.codec);
            const effectiveDir: Direction = isHash ? 'encode' : step.direction;
            const outText = result?.bytes ? render(result.bytes, view) : '';
            return (
              <section className="decoder-panel decoder-stage" key={i}>
                <header className="decoder-panel-head">
                  <span className="decoder-stage-no mono">{t('decoder.stage', { n: stageNo })}</span>
                  <select
                    className="decoder-select"
                    aria-label={t('decoder.dirAria', { n: stageNo })}
                    value={effectiveDir}
                    disabled={isHash}
                    onChange={e => updateStep(i, { direction: e.target.value as Direction })}
                  >
                    <option value="encode">{t('decoder.dir.encode')}</option>
                    <option value="decode">{t('decoder.dir.decode')}</option>
                  </select>
                  <select
                    className="decoder-select"
                    aria-label={t('decoder.codecAria', { n: stageNo })}
                    value={step.codec}
                    onChange={e => updateStep(i, { codec: e.target.value as CodecId })}
                  >
                    {GROUPS.map(group => (
                      <optgroup key={group.kind} label={t(`decoder.group.${group.kind}` as MessageKey)}>
                        {group.ids.map(id => <option key={id} value={id}>{codecLabel(id)}</option>)}
                      </optgroup>
                    ))}
                  </select>
                  <span className="decoder-spacer" />
                  {result?.bytes && (
                    <>
                      <span className="decoder-bytes mono">{t('decoder.bytes', { count: result.bytes.length })}</span>
                      <button type="button" className="btn btn-xs" onClick={() => copy(i, outText)}>
                        {copied === i ? t('decoder.copied') : t('decoder.copy')}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    aria-label={t('decoder.removeStage', { n: stageNo })}
                    onClick={() => removeStep(i)}
                  >
                    ×
                  </button>
                </header>
                {result?.error
                  ? <p className="decoder-stage-error" role="alert">{result.error}</p>
                  : <textarea className="decoder-area decoder-out mono" value={outText} readOnly spellCheck={false} />}
              </section>
            );
          })}
    </div>
  );
}
