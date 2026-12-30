import { useLayoutEffect, useRef } from 'react'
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
  // The strip is in the layout flow above the routes: its height goes to --offline-banner-offset so the trip page (and the
  // fixed day sheet inside it) is that much shorter instead of scrolling. Set and removed in the commit that shows or hides it.
  const stripRef = useRef<HTMLParagraphElement>(null)
  const shown = !online || blocked
  useLayoutEffect(() => {
    const root = document.documentElement
    const strip = stripRef.current
    if (!shown || !strip) return
    const publish = () => root.style.setProperty('--offline-banner-offset', `${strip.offsetHeight}px`)
    publish()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish)
    observer?.observe(strip)
    return () => {
      observer?.disconnect()
      root.style.removeProperty('--offline-banner-offset')
    }
  }, [shown, online])
  // The live region stays mounted so screen readers announce the text when it appears.
  return (
    <div role="status">
      {!online && (
        <p className="offline-banner" ref={stripRef}>
          {t('banner')}
        </p>
      )}
      {online && blocked && (
        <p className="offline-banner" ref={stripRef}>
          {t('syncBlocked')}{' '}
          <button type="button" className="offline-banner-retry" onClick={() => void syncEngine.syncNow()}>
            {t('syncRetry')}
          </button>
        </p>
      )}
    </div>
  )
}
