import { useEffect, useMemo, useState } from 'react';
import { base64Encode, isProbablyText } from '../../core/bytes';
import { getHeader } from '../../core/http/headers';
import type { RepeaterRun } from '../../shared/model';
import { useI18n } from '../i18n';
import { localizeRunStatus } from '../i18n/repeaterHelpers';
import { formatBytes, formatDateTime, formatDuration } from '../lib/format';
import { statusLine } from './model';
import {
  RENDER_MAX_BYTES,
  buildSandboxHtml,
  classifyRenderBody,
  decodeBodyText,
  isSafeRasterImageMime,
  safeBaseHref,
} from './renderModel';
import { StatusBadge } from './ResponseView';

export interface RenderViewProps {
  run: RepeaterRun;
  onShowResponse: () => void;
}

function ImagePreview({ bytes, mime }: { bytes: Uint8Array; mime: string }) {
  const { t } = useI18n();
  const isSvg = mime === 'image/svg+xml';
  const isRaster = isSafeRasterImageMime(mime);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [dims, setDims] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);

  const svgDataUrl = useMemo(() => {
    if (!isSvg || bytes.length > RENDER_MAX_BYTES) return null;
    return `data:image/svg+xml;base64,${base64Encode(bytes)}`;
  }, [bytes, isSvg]);

  useEffect(() => {
    setDims(null);
    if (!isSvg && !isRaster) {
      setBlobUrl(null);
      setFailed(true);
      return;
    }
    setFailed(false);
    if (isSvg) {
      setBlobUrl(null);
      return;
    }
    const copy = bytes.slice(0, bytes.length);
    const objectUrl = URL.createObjectURL(new Blob([copy], { type: mime }));
    setBlobUrl(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [bytes, mime, isSvg, isRaster]);

  const imgSrc = isSvg ? svgDataUrl : blobUrl;

  if (failed) {
    return (
      <div className="repeater-banner repeater-banner-warn" role="alert">
        {t('repeater.render.imgError')}
      </div>
    );
  }

  return (
    <div className="repeater-render-image-stage">
      {dims && (
        <span className="badge badge-muted mono repeater-render-dims">
          {t('repeater.render.imgDims', { width: dims.width, height: dims.height })}
        </span>
      )}
      {imgSrc && (
        <img
          src={imgSrc}
          alt={t('repeater.render.frameTitle')}
          className="repeater-render-image"
          onLoad={e => {
            setDims({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight });
          }}
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
}

function RenderBody({
  run,
  bytes,
  contentType,
  truncated,
  onShowResponse,
}: {
  run: RepeaterRun;
  bytes: Uint8Array;
  contentType: string;
  truncated?: boolean;
  onShowResponse: () => void;
}) {
  const { t } = useI18n();
  const [allowExternal, setAllowExternal] = useState(false);
  const [forceHtml, setForceHtml] = useState(false);

  const classified = useMemo(() => classifyRenderBody(contentType, bytes), [contentType, bytes]);
  const effectiveKind = forceHtml ? 'html' : classified.kind;
  const isSvg = effectiveKind === 'image' && classified.mime === 'image/svg+xml';
  const capped = (effectiveKind === 'html' || isSvg) && bytes.length > RENDER_MAX_BYTES;
  const canForceHtml = effectiveKind === 'unsupported' && isProbablyText(bytes.subarray(0, 65536));

  const srcDoc = useMemo(() => {
    if (effectiveKind !== 'html') return '';
    const slice = bytes.length > RENDER_MAX_BYTES ? bytes.subarray(0, RENDER_MAX_BYTES) : bytes;
    const decoded = decodeBodyText(slice, contentType);
    return buildSandboxHtml(decoded, { baseUrl: run.url, allowExternal });
  }, [effectiveKind, bytes, contentType, run.url, allowExternal]);

  const baseOrigin = useMemo(() => {
    const href = safeBaseHref(run.url);
    return href ? new URL(href).origin : run.url;
  }, [run.url]);

  return (
    <div className="repeater-render">
      <div className="repeater-render-bar">
        <div className="repeater-render-bar-left">
          <span className="badge badge-muted mono">{classified.mime}</span>
          <span className="muted mono">{formatBytes(bytes.length)}</span>
          <span className="badge badge-info">{t('repeater.render.sandboxBadge')}</span>
        </div>
        <div className="repeater-render-bar-right">
          {effectiveKind === 'html' && (
            <label className="checkbox-inline" title={t('repeater.render.loadExternalTitle')}>
              <input
                type="checkbox"
                checked={allowExternal}
                onChange={e => setAllowExternal(e.target.checked)}
              />
              <span>{t('repeater.render.loadExternal')}</span>
            </label>
          )}
          {forceHtml && (
            <button type="button" className="btn btn-sm" onClick={() => setForceHtml(false)}>
              {t('repeater.render.exitForceHtml')}
            </button>
          )}
        </div>
      </div>

      {effectiveKind === 'html' && (
        <div className={`repeater-banner ${allowExternal ? 'repeater-banner-warn' : 'repeater-banner-info'}`}>
          {allowExternal
            ? t('repeater.render.externalWarn', { origin: baseOrigin })
            : t('repeater.render.offlineHint')}
        </div>
      )}
      {truncated && (
        <div className="repeater-banner repeater-banner-warn">{t('repeater.render.truncated')}</div>
      )}
      {capped && (
        <div className="repeater-banner repeater-banner-warn">
          {t('repeater.render.capped', { limit: formatBytes(RENDER_MAX_BYTES), total: formatBytes(bytes.length) })}
        </div>
      )}

      {effectiveKind === 'html' && (
        <div className="repeater-render-viewport">
          <iframe
            className="repeater-render-frame"
            title={t('repeater.render.frameTitle')}
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
          />
        </div>
      )}

      {effectiveKind === 'image' && !(isSvg && capped) && <ImagePreview bytes={bytes} mime={classified.mime} />}

      {effectiveKind === 'unsupported' && (
        <div className="repeater-render-unsupported">
          <h3>{t('repeater.render.unsupportedTitle', { mime: classified.mime })}</h3>
          <p className="muted">{t('repeater.render.unsupportedDesc')}</p>
          <div className="repeater-render-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onShowResponse}>
              {t('repeater.render.openResponse')}
            </button>
            {canForceHtml && (
              <button type="button" className="btn btn-sm" onClick={() => setForceHtml(true)}>
                {t('repeater.render.forceHtml')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function RenderView({ run, onShowResponse }: RenderViewProps) {
  const { t } = useI18n();
  const label = localizeRunStatus(run, t);
  const response = run.response;
  const contentType = response ? getHeader(response.headers, 'content-type') ?? '' : '';

  return (
    <div className="repeater-response">
      <div className="repeater-response-head">
        <StatusBadge run={run} />
        {response && <span className="repeater-status-line mono">{statusLine(response)}</span>}
        <span className="mono muted truncate" title={`${run.method} ${run.url}`}>{run.method} {run.url}</span>
      </div>
      <div className="repeater-meta muted">
        <span>{t('repeater.resp.sentAt', { time: formatDateTime(run.startedAt ?? run.createdAt) })}</span>
        {run.startedAt !== undefined && run.endedAt !== undefined && (
          <span>{formatDuration(run.startedAt, run.endedAt)}</span>
        )}
      </div>

      {run.status !== 'completed' && (
        <div
          className={`repeater-banner ${run.status === 'failed' ? 'repeater-banner-danger' : run.status === 'pending' ? 'repeater-banner-info' : 'repeater-banner-warn'}`}
          role={run.status === 'pending' ? 'status' : 'alert'}
        >
          {label.detail}
        </div>
      )}

      {response && (
        response.body !== undefined ? (
          response.body.length === 0 ? (
            <p className="muted repeater-pad">{t('repeater.resp.noBody')}</p>
          ) : (
            <RenderBody
              key={run.id}
              run={run}
              bytes={response.body}
              contentType={contentType}
              truncated={response.truncated}
              onShowResponse={onShowResponse}
            />
          )
        ) : response.bodyState === 'none' ? (
          <p className="muted repeater-pad">{t('repeater.resp.noBody')}</p>
        ) : (
          <p className="muted repeater-pad">{t('repeater.resp.unavailBody')}</p>
        )
      )}
    </div>
  );
}
