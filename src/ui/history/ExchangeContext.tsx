import { redactUrlsInText } from '../../core/export/redact';
import type { Exchange } from '../../shared/model';
import { useI18n } from '../i18n';
import { localizeHeaderProvenance } from '../i18n/historyHelpers';
import { getWireStatus } from '../lib/format';
import { expandMultilineSetCookieHeaders } from './raw';

const POLICY_HEADERS = new Set([
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
  'access-control-allow-origin', 'access-control-allow-credentials', 'access-control-allow-methods',
  'access-control-allow-headers', 'access-control-expose-headers', 'access-control-max-age',
  'cache-control', 'age', 'vary', 'etag', 'expires', 'last-modified',
]);

function cookieAttributes(value: string): string {
  const [, ...attributes] = value.split(';');
  return attributes.map(attr => attr.trim()).filter(attr =>
    /^(?:secure|httponly|partitioned|samesite=(?:strict|lax|none)|max-age=-?\d+)$/i.test(attr),
  ).join('; ');
}

export function ExchangeContext({ exchange }: { exchange: Exchange }) {
  const { t } = useI18n();
  const data = exchange.context;
  const unknown = t('common.unknown');
  const wire = getWireStatus(exchange);
  const cache = data?.cache ?? (exchange.flags.includes('from-service-worker') ? 'service-worker'
    : exchange.flags.includes('from-cache') ? 'browser' : undefined);
  const headers = expandMultilineSetCookieHeaders(exchange.responseHeaders ?? []);
  const facts = headers.flatMap(header => {
    const name = header.name.toLowerCase();
    if (name === 'set-cookie') return [{ name, value: cookieAttributes(header.value) || t('context.noCookieAttributes') }];
    if (POLICY_HEADERS.has(name)) return [{ name, value: redactUrlsInText(header.value).slice(0, 1024) }];
    return [];
  });

  return (
    <details className="exchange-context">
      <summary>{t('context.title')}</summary>
      <dl className="meta-dl">
        <dt>{t('context.source')}</dt><dd>{exchange.source === 'cdp' ? 'CDP' : 'webRequest'}</dd>
        <dt>{t('context.frame')}</dt><dd>{data?.frameId ?? unknown}</dd>
        <dt>{t('context.initiator')}</dt><dd>{[data?.initiatorType, data?.initiatorOrigin].filter(Boolean).join(' · ') || unknown}</dd>
        <dt>{t('context.httpStatus')}</dt><dd>{exchange.status ?? unknown}</dd>
        <dt>{t('context.networkStatus')}</dt><dd>{wire ?? unknown}</dd>
        <dt>{t('context.cache')}</dt><dd>{cache ? t(`context.cache.${cache}`) : unknown}</dd>
        <dt>{t('context.headers')}</dt><dd>{localizeHeaderProvenance(exchange.responseHeadersSource, t)}</dd>
      </dl>
      {facts.length ? (
        <table className="headers-table mono" aria-label={t('context.headers')}>
          <tbody>{facts.map((item, index) => (
            <tr key={index}><th scope="row">{item.name}</th><td>{item.value}</td></tr>
          ))}</tbody>
        </table>
      ) : <p className="muted">{t('context.noHeaders')}</p>}
    </details>
  );
}
