import type { BodyInfo, ExchangeFlag } from '../../shared/model';
import { formatBytes } from '../lib/format';
import type { HeaderProvenanceSource } from '../history/raw';
import type { MessageKey } from './index';

type Translator = (key: MessageKey, params?: Readonly<Record<string, string | number>>) => string;

export function localizeHeaderProvenance(source: HeaderProvenanceSource, t: Translator): string {
  switch (source) {
    case 'cdp-extra':
      return t('inspector.provenance.cdpExtra');
    case 'cdp':
      return t('inspector.provenance.cdp');
    case 'webRequest':
      return t('inspector.provenance.webRequest');
    default:
      return t('inspector.provenance.none');
  }
}

export function localizeBodyState(info: BodyInfo, t: Translator): string {
  switch (info.state) {
    case 'captured':
      return info.truncated
        ? t('inspector.body.capturedTruncated', { size: formatBytes(info.size) })
        : t('inspector.body.captured', { size: formatBytes(info.size) });
    case 'none':
      return info.reason || t('inspector.body.none');
    case 'pending':
      return info.reason || t('inspector.body.pending');
    case 'skipped-out-of-scope':
      return info.reason || t('inspector.body.skippedScope');
    case 'skipped-mime':
      return info.reason || t('inspector.body.skippedMime', { mime: info.mimeType || t('common.unknown') });
    case 'skipped-too-large':
      if (info.reason) return info.reason;
      return info.size !== undefined
        ? t('inspector.body.skippedLargeSize', { size: formatBytes(info.size) })
        : t('inspector.body.skippedLarge');
    case 'skipped-budget':
      return info.reason || t('inspector.body.skippedBudget');
    case 'unavailable-redirect':
      return info.reason || t('inspector.body.unavailRedirect');
    case 'unavailable-evicted':
      return info.reason || t('inspector.body.unavailEvicted');
    case 'unavailable-webrequest':
      return info.reason || t('inspector.body.unavailWebRequest');
    case 'unavailable-cache':
      return info.reason || t('inspector.body.unavailCache');
    case 'evicted-lru':
      return info.reason || t('inspector.body.evictedLru');
    case 'error':
      return info.reason
        ? t('inspector.body.errorReason', { reason: info.reason })
        : t('inspector.body.error');
  }
}

export function localizeFlagMeta(
  flag: ExchangeFlag,
  t: Translator,
): { label: string; tooltip: string } {
  return {
    label: t(`flag.${flag}.label`),
    tooltip: t(`flag.${flag}.tip`),
  };
}
