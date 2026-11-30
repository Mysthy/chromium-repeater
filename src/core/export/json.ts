import { bodyMime, exportContent, exportMetadata, type ExportEntry, type ExportOptions } from './har';
export type { ExportEntry, ExportOptions } from './har';

export async function* exportJson(entries: AsyncIterable<ExportEntry>, opts: ExportOptions): AsyncGenerator<string> {
  yield '{"format":"chromium-repeater/v1","entries":[';
  let separator = '';
  for await (const input of entries) {
    const e = exportMetadata(input.exchange, opts);
    yield separator + JSON.stringify({
      ...e,
      requestBody: { ...e.requestBody, ...exportContent(e.requestBody, input.requestBody, bodyMime(e, 'request'), opts) },
      responseBody: { ...e.responseBody, ...exportContent(e.responseBody, input.responseBody, bodyMime(e, 'response'), opts) },
    });
    separator = ',';
  }
  yield ']}';
}
