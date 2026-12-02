import { exportHar, type ExportEntry } from '../../core/export/har';
import { exportJson } from '../../core/export/json';
import { openDb, type Database } from '../../shared/db';

export type ExportFormat = 'har' | 'json';

export const EXPORT_BLOB_FOLD_BYTES = 8 * 1024 * 1024;

export async function* streamEntriesFromDb(
  ids: readonly string[],
  includeBodies: boolean,
  onStep?: (done: number, total: number) => void,
  providedDb?: Database,
): AsyncGenerator<ExportEntry> {
  const db = providedDb ?? await openDb();
  const total = ids.length;
  try {
    for (let i = 0; i < total; i++) {
      const exchange = await db.get('exchanges', ids[i]);
      if (exchange) {
        let requestBody: Uint8Array | undefined;
        let responseBody: Uint8Array | undefined;
        if (includeBodies) {
          const reqId = exchange.requestBody.state === 'captured' ? exchange.requestBody.bodyId : undefined;
          const resId = exchange.responseBody.state === 'captured' ? exchange.responseBody.bodyId : undefined;
          const [reqRecord, resRecord] = await Promise.all([
            reqId ? db.get('bodies', reqId) : Promise.resolve(undefined),
            resId ? db.get('bodies', resId) : Promise.resolve(undefined),
          ]);
          requestBody = reqRecord?.data;
          responseBody = resRecord?.data;
        }
        yield { exchange, requestBody, responseBody };
      }
      onStep?.(i + 1, total);
    }
  } finally {
    if (!providedDb) {
      db.close();
    }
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

export interface BuildExportBlobOptions {
  format: ExportFormat;
  ids: readonly string[];
  redact?: boolean;
  includeBodies?: boolean;
  onProgress?: (done: number, total: number) => void;
  db?: Database;
  foldThresholdBytes?: number;
}

export async function buildExportBlob(options: BuildExportBlobOptions): Promise<Blob> {
  const {
    format,
    ids,
    redact = true,
    includeBodies = false,
    onProgress,
    db,
    foldThresholdBytes = EXPORT_BLOB_FOLD_BYTES,
  } = options;
  const threshold = Math.max(1, Math.trunc(foldThresholdBytes));
  const entries = streamEntriesFromDb(ids, includeBodies, onProgress, db);
  const exportOpts = {
    redact,
    includeBodies,
    creator: { name: 'Chromium Repeater', version: extensionVersion() },
  };
  const generator = format === 'har' ? exportHar(entries, exportOpts) : exportJson(entries, exportOpts);

  const blobParts: Blob[] = [];
  let pending: string[] = [];
  let pendingChars = 0;

  const foldPending = () => {
    if (pending.length === 0) return;
    blobParts.push(new Blob(pending));
    pending = [];
    pendingChars = 0;
  };

  for await (const chunk of generator) {
    pending.push(chunk);
    pendingChars += chunk.length;
    if (pendingChars >= threshold) {
      foldPending();
    }
  }
  foldPending();

  return new Blob(blobParts, { type: 'application/json;charset=utf-8' });
}

export async function exportFilteredHistory(options: {
  format: ExportFormat;
  ids: readonly string[];
  redact?: boolean;
  includeBodies?: boolean;
  onProgress?: (done: number, total: number) => void;
  db?: Database;
}): Promise<number> {
  const blob = await buildExportBlob(options);
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = buildExportFilename(options.format);
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
  }
  return blob.size;
}
