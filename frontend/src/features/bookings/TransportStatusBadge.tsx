import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import type { Booking } from './api'
import { relativeAge, timeOfDay } from './dates'
import { describeTransportStatus, type TransportStatus } from './transportStatus'
import './transportStatus.css'

interface Props {
  status: TransportStatus
  booking: Booking
  /** Injectable for tests; defaults to the browser's connection state. */
  online?: boolean
  now?: Date
}

/** Live status of a transport booking: state, platform and how fresh it is. Text always carries the meaning, colour only supports it. */
export function TransportStatusBadge({ status, booking, online, now }: Props) {
  const { t } = useTranslation('bookings')
  const { formatNumber } = useFormatters()
  const browserOnline = useOnlineStatus()
  const view = describeTransportStatus(status, booking)
  if (!view) return null
  const isOnline = online ?? browserOnline
  const age = isOnline
    ? t('status.updated', { time: timeOfDay(status.fetched_at) })
    : t('status.lastKnown', { age: relativeAge(status.fetched_at, now ?? new Date()) })
  const minutes = view.minutes === null ? null : formatNumber(view.minutes)
  return (
    <span className="transport-status" role="group" aria-label={t('status.label')}>
      {view.kind && (
        <span className={`transport-status__pill transport-status__pill--${view.tone}`}>
          {view.kind === 'delayed' && minutes !== null ? (
            <>
              <span aria-hidden="true">{t('status.delayedShort', { minutes })}</span>
              <span className="transport-status__sr">{t('status.delayedLong', { count: view.minutes })}</span>
            </>
          ) : (
            t(`status.kind.${view.kind}`)
          )}
        </span>
      )}
      {view.platform && (
        <span className={`transport-status__pill transport-status__pill--${view.platformChanged ? 'warn' : 'neutral'}`}>
          {t(view.platformChanged ? 'status.platformChanged' : 'status.platform', { platform: view.platform })}
        </span>
      )}
      <span className="transport-status__age">{age}</span>
    </span>
  )
}
