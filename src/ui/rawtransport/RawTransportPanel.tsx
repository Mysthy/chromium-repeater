import { useCallback, useEffect, useState } from 'react';
import { RAW_HOST_NAME, type RawCapability } from '../../shared/rawtransport';
import { useI18n } from '../i18n';
import { sendMessage } from '../lib/runtime';

/**
 * Minimal, honest UI for the §11 raw-transport scaffold. It does NOT smuggle anything: raw-socket transport is
 * impossible from the extension sandbox and needs a separate native-messaging host binary installed outside the
 * Web Store. This panel only reports whether the feature flag is on and whether a native host answers the bridge.
 */
export function RawTransportPanel() {
  const { t } = useI18n();
  const [capability, setCapability] = useState<RawCapability | null>(null);
  const [checking, setChecking] = useState(false);

  const check = useCallback(async () => {
    setChecking(true);
    const res = await sendMessage('rawtransport/capability');
    setCapability(res.ok ? res.capability : { available: false, reason: 'unsupported' });
    setChecking(false);
  }, []);

  useEffect(() => { void check(); }, [check]);

  const flagOff = capability?.available === false && capability.reason === 'disabled';

  const statusText = (() => {
    if (!capability) return t('rawtransport.checking');
    if (capability.available) return t('rawtransport.available');
    switch (capability.reason) {
      case 'disabled': return t('rawtransport.status.disabled');
      case 'unsupported': return t('rawtransport.status.unsupported');
      case 'not-installed': return t('rawtransport.status.notInstalled');
    }
  })();
  const detail = capability && !capability.available ? capability.detail : undefined;

  return (
    <div className="settings-view">
      <div className="settings-header">
        <div>
          <h2>{t('rawtransport.title')}</h2>
          <p className="muted">{t('rawtransport.subtitle')}</p>
        </div>
        <div className="settings-header-actions">
          <button type="button" className="btn" onClick={() => void check()} disabled={checking}>
            {checking ? t('common.loading') : t('rawtransport.recheck')}
          </button>
        </div>
      </div>

      <div className="warning-banner" role="note">{t('rawtransport.scaffoldBanner')}</div>

      {flagOff && (
        <div className="warning-banner" role="status">{t('rawtransport.flagOff')}</div>
      )}

      <section className="settings-card">
        <h3>{t('rawtransport.statusTitle')}</h3>
        <p className={capability?.available ? 'success-banner' : 'muted'} role="status">{statusText}</p>
        {detail && <p className="muted mono">{t('rawtransport.detail', { detail })}</p>}
        <p className="muted mono">{t('rawtransport.hostName', { name: RAW_HOST_NAME })}</p>
        <p className="muted settings-hint">{t('rawtransport.docsHint')}</p>
      </section>
    </div>
  );
}
