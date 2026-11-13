import { useTranslation } from 'react-i18next'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { usePushSubscription, type PushStatus } from '../notifications/push'

const HINTS: Partial<Record<PushStatus, string>> = {
  unsupported: 'push.unsupported',
  'ios-install': 'push.iosInstall',
  'not-configured': 'push.notConfigured',
  denied: 'push.denied',
}

/** Settings card: turn push notifications on or off for this device (the permission is asked on tap). */
export function NotificationsCard() {
  const { t } = useTranslation('notifications')
  const online = useOnlineStatus()
  const { status, busy, failed, enable, disable } = usePushSubscription()
  const hint = HINTS[status]
  const usable = (status === 'on' || status === 'off') && online && !busy
  return (
    <div className="settings__card">
      <h2 className="settings__heading">{t('push.heading')}</h2>
      <label className="settings__row settings__switch-row">
        <span>{t('push.toggle')}</span>
        <input
          type="checkbox"
          role="switch"
          className="settings__switch"
          checked={status === 'on'}
          disabled={!usable}
          onChange={() => void (status === 'on' ? disable() : enable())}
        />
      </label>
      <p className="settings__text">{hint ? t(hint) : t('push.intro')}</p>
      {!online && (status === 'on' || status === 'off') && (
        <p role="status" className="settings__text">
          {t('push.offline')}
        </p>
      )}
      {failed && (
        <p role="alert" className="settings__notice">
          {failed === 'enable' ? t('push.enableError') : t('push.disableError')}
        </p>
      )}
    </div>
  )
}
