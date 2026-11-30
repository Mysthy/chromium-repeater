import type { CaptureSource, ExchangeFlag, ExchangeSummary } from '../../shared/model';

export type MimeCategory = 'html' | 'script' | 'css' | 'json' | 'xml' | 'image' | 'font' | 'media' | 'other';

export type StatusClass = '1xx' | '2xx' | '3xx' | '4xx' | '5xx' | 'failed' | 'none';

export const ALL_MIME_CATEGORIES: readonly MimeCategory[] = [
  'html', 'script', 'css', 'json', 'xml', 'image', 'font', 'media', 'other',
];

export const ALL_STATUS_CLASSES: readonly StatusClass[] = [
  '1xx', '2xx', '3xx', '4xx', '5xx', 'failed', 'none',
];

export const COMMON_METHODS: readonly string[] = [
  'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
];

export const ALL_FLAGS: readonly ExchangeFlag[] = [
  'ambiguous-collector', 'redirect', 'not-modified', 'from-cache',
  'from-service-worker', 'popup', 'child-target', 'failed', 'incomplete',
];

export interface HistoryFilter {
  inScopeOnly: boolean;
  hostContains: string;
  methods: string[];
  statusClasses: StatusClass[];
  mimeCategories: MimeCategory[];
  sources: CaptureSource[];
  flags: ExchangeFlag[];
  searchMatchIds?: ReadonlySet<string> | null;
}

export const DEFAULT_HISTORY_FILTER: HistoryFilter = {
  inScopeOnly: false,
  hostContains: '',
  methods: [],
  statusClasses: [],
  mimeCategories: [],
  sources: [],
  flags: [],
  searchMatchIds: null,
};

export function getMimeCategory(mimeType: string | undefined): MimeCategory {
  if (!mimeType) return 'other';
  const type = mimeType.split(';', 1)[0].trim().toLowerCase();
  if (!type) return 'other';

  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html';
  if (
    type === 'text/javascript'
    || type === 'application/javascript'
    || type === 'application/x-javascript'
    || type === 'text/ecmascript'
    || type === 'application/ecmascript'
    || type === 'application/mjs'
    || type.endsWith('+javascript')
  ) {
    return 'script';
  }
  if (type === 'text/css') return 'css';
  if (type === 'application/json' || type === 'text/json' || type.endsWith('+json')) return 'json';
  if (type.startsWith('image/')) return 'image';
  if (
    type.startsWith('font/')
    || type.startsWith('application/font-')
    || type.startsWith('application/x-font-')
    || type === 'application/vnd.ms-fontobject'
  ) {
    return 'font';
  }
  if (type.startsWith('audio/') || type.startsWith('video/')) return 'media';
  if (type === 'application/xml' || type === 'text/xml' || type.endsWith('+xml')) return 'xml';

  return 'other';
}

export function getStatusClass(
  summary: Pick<ExchangeSummary, 'status' | 'flags' | 'error'>,
): StatusClass {
  if (summary.flags.includes('failed') || Boolean(summary.error)) return 'failed';
  const code = summary.status;
  if (code === undefined || !Number.isFinite(code) || code < 100 || code >= 600) return 'none';
  if (code < 200) return '1xx';
  if (code < 300) return '2xx';
  if (code < 400) return '3xx';
  if (code < 500) return '4xx';
  return '5xx';
}

export function isFilterActive(filter: HistoryFilter): boolean {
  return filter.inScopeOnly
    || filter.hostContains.trim().length > 0
    || filter.methods.length > 0
    || filter.statusClasses.length > 0
    || filter.mimeCategories.length > 0
    || filter.sources.length > 0
    || filter.flags.length > 0
    || filter.searchMatchIds != null;
}

export function matchesFilter(row: ExchangeSummary, filter: HistoryFilter): boolean {
  if (row.kind === 'capture-gap') {
    if (filter.searchMatchIds != null) return false;
    if (filter.sources.length > 0 && !filter.sources.includes(row.source)) return false;
    if (
      filter.hostContains.trim().length > 0
      || filter.methods.length > 0
      || filter.statusClasses.length > 0
      || filter.mimeCategories.length > 0
      || filter.flags.length > 0
    ) {
      return false;
    }
    return true;
  }

  if (filter.inScopeOnly && !row.inScope) return false;

  const hostNeedle = filter.hostContains.trim().toLowerCase();
  if (hostNeedle) {
    let host = row.host.toLowerCase();
    if (!host && row.url) {
      try {
        host = new URL(row.url).host.toLowerCase();
      } catch {
        host = '';
      }
    }
    if (!host.includes(hostNeedle)) return false;
  }

  if (filter.methods.length > 0) {
    const rowMethod = row.method.toUpperCase();
    if (!filter.methods.some(m => m.toUpperCase() === rowMethod)) return false;
  }

  if (filter.statusClasses.length > 0) {
    if (!filter.statusClasses.includes(getStatusClass(row))) return false;
  }

  if (filter.mimeCategories.length > 0) {
    if (!filter.mimeCategories.includes(getMimeCategory(row.mimeType))) return false;
  }

  if (filter.sources.length > 0) {
    if (!filter.sources.includes(row.source)) return false;
  }

  if (filter.flags.length > 0) {
    if (!filter.flags.some(f => row.flags.includes(f))) return false;
  }

  if (filter.searchMatchIds != null) {
    if (!filter.searchMatchIds.has(row.id)) return false;
  }

  return true;
}

export function filterExchanges(rows: readonly ExchangeSummary[], filter: HistoryFilter): ExchangeSummary[] {
  if (!isFilterActive(filter)) return rows.slice();
  return rows.filter(row => matchesFilter(row, filter));
}
