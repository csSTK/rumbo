import { useOnlineStatus } from './useOnlineStatus'
import './offline-banner.css'

/** A thin strip while the browser is offline: edits keep working and sync later. */
export function OfflineBanner() {
  const online = useOnlineStatus()
  // The live region stays mounted so screen readers announce the text when it appears.
  return (
    <div role="status">
      {!online && (
        <p className="offline-banner">
          You&apos;re offline. Changes are saved on this device and sync when you&apos;re back.
        </p>
      )}
    </div>
  )
}
