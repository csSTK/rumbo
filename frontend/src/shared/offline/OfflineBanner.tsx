import { useTranslation } from 'react-i18next'
import { syncEngine } from './instance'
import { useSyncBlocked } from './syncState'
import { useOnlineStatus } from './useOnlineStatus'
import './offline-banner.css'

/** A thin strip while the browser is offline or the server refuses sync: edits stay on the device. */
export function OfflineBanner() {
  const { t } = useTranslation('offline')
  const online = useOnlineStatus()
  const blocked = useSyncBlocked()
  // The live region stays mounted so screen readers announce the text when it appears.
  return (
    <div role="status">
      {!online && <p className="offline-banner">{t('banner')}</p>}
      {online && blocked && (
        <p className="offline-banner">
          {t('syncBlocked')}{' '}
          <button type="button" className="offline-banner-retry" onClick={() => void syncEngine.syncNow()}>
            {t('syncRetry')}
          </button>
        </p>
      )}
    </div>
  )
}
