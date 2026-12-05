import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { STRUCTURE_BYTES, type StructureResult, type StructureWorkerMessage } from './structure';

export function StructureView({ bytes, mime, truncated }: {
  bytes: Uint8Array;
  mime: string;
  truncated: boolean;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<{ input: Uint8Array; mime: string; truncated: boolean; result: StructureResult | 'error' }>();
  useEffect(() => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./structure.worker.ts', import.meta.url), { type: 'module' });
    } catch (error) {
      console.error('[history-structure] failed to start worker', error);
      setState({ input: bytes, mime, truncated, result: 'error' });
      return;
    }
    const stop = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };
    const finish = (result: StructureResult | 'error') => {
      window.clearTimeout(timeout);
      stop();
      setState({ input: bytes, mime, truncated, result });
    };
    const timeout = window.setTimeout(() => {
      console.error('[history-structure] worker timed out after 4000 ms');
      finish('error');
    }, 4000);
    worker.onmessage = (event: MessageEvent<StructureWorkerMessage>) => {
      if (event.data.type === 'ready') return finish(event.data.result);
      console.error('[history-structure] worker reported an error', event.data.reason);
      finish('error');
    };
    worker.onerror = event => {
      console.error('[history-structure] worker crashed', event.message);
      finish('error');
    };
    const slice = bytes.slice(0, STRUCTURE_BYTES);
    worker.postMessage({ bytes: slice, mime, truncated: truncated || slice.length < bytes.length }, [slice.buffer]);
    return () => {
      window.clearTimeout(timeout);
      stop();
    };
  }, [bytes, mime, truncated]);
  const result = state?.input === bytes && state.mime === mime && state.truncated === truncated ? state.result : undefined;
  if (!result || result === 'error') {
    return <p role="status" className="muted repeater-pad">{t(result ? 'structure.error' : 'structure.loading')}</p>;
  }
  if (result.state === 'unsupported') return <p className="muted repeater-pad">{t('structure.unsupported')}</p>;
  return (
    <>
      {result.state === 'partial' && <p role="status" className="muted repeater-pad">{t('structure.partial')}</p>}
      <table className="headers-table mono">
        <thead><tr><th>{t('structure.field')}</th><th>{t('structure.type')}</th>
          <th>{t(`structure.offset.${result.unit}`)}</th></tr></thead>
        <tbody>{result.fields.map(field => (
          <tr key={field.start}>
            <td style={{ paddingInlineStart: 8 + (field.depth ?? 0) * 7 }}>{field.name || '—'}</td>
            <td>{t(`structure.kind.${field.kind}`)}</td>
            <td>{field.start}–{field.end}</td>
          </tr>
        ))}</tbody>
      </table>
    </>
  );
}
