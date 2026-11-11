import { useTranslation } from 'react-i18next'
import { useOnlineStatus } from './useOnlineStatus'
import './offline-banner.css'

/** A thin strip while the browser is offline: edits keep working and sync later. */
export function OfflineBanner() {
  const { t } = useTranslation('offline')
  const online = useOnlineStatus()
  // The live region stays mounted so screen readers announce the text when it appears.
  return (
    <div role="status">
      {!online && (
        <p className="offline-banner">{t('banner')}</p>
      )}
    </div>
  )
}
