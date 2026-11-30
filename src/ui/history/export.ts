import { exportHar, type ExportEntry } from '../../core/export/har';
import { exportJson } from '../../core/export/json';
import { openDb } from '../../shared/db';

export type ExportFormat = 'har' | 'json';

export async function* streamEntriesFromDb(
  ids: readonly string[],
  includeBodies: boolean,
  onStep?: (done: number, total: number) => void,
): AsyncGenerator<ExportEntry> {
  const db = await openDb();
  const total = ids.length;
  try {
    for (let i = 0; i < total; i++) {
      const exchange = await db.get('exchanges', ids[i]);
      if (exchange) {
        let requestBody: Uint8Array | undefined;
        let responseBody: Uint8Array | undefined;
        if (includeBodies) {
          if (exchange.requestBody.state === 'captured' && exchange.requestBody.bodyId) {
            requestBody = (await db.get('bodies', exchange.requestBody.bodyId))?.data;
          }
          if (exchange.responseBody.state === 'captured' && exchange.responseBody.bodyId) {
            responseBody = (await db.get('bodies', exchange.responseBody.bodyId))?.data;
          }
        }
        yield { exchange, requestBody, responseBody };
      }
      onStep?.(i + 1, total);
    }
  } finally {
    db.close();
  }
}

function extensionVersion(): string {
  try {
    return typeof chrome !== 'undefined' && chrome.runtime?.getManifest
      ? chrome.runtime.getManifest().version
      : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function buildExportFilename(format: ExportFormat): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `chromium-repeater-${stamp}.${format}`;
}

export async function exportFilteredHistory(options: {
  format: ExportFormat;
  ids: readonly string[];
  redact: boolean;
  includeBodies: boolean;
  onProgress?: (done: number, total: number) => void;
}): Promise<number> {
  const { format, ids, redact, includeBodies, onProgress } = options;
  const entries = streamEntriesFromDb(ids, includeBodies, onProgress);
  const exportOpts = {
    redact,
    includeBodies,
    creator: { name: 'Chromium Repeater', version: extensionVersion() },
  };
  const generator = format === 'har' ? exportHar(entries, exportOpts) : exportJson(entries, exportOpts);
  const chunks: string[] = [];
  for await (const chunk of generator) {
    chunks.push(chunk);
  }
  const blob = new Blob(chunks, { type: 'application/json;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = buildExportFilename(format);
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
  }
  return blob.size;
}
