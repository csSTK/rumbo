import { useTranslation } from 'react-i18next'
import type { Booking } from './api'
import { timeRangeParts, type PlaceZones } from './zones'

/** A booking's time range; a "+N" arrival offset gets a screen-reader text ("next day"). */
export function TimeRange({ booking, placeZones }: { booking: Booking; placeZones?: PlaceZones }) {
  const { t } = useTranslation('bookings')
  const p = timeRangeParts(booking, placeZones)
  if (!p) return null
  return (
    <>
      {p.head}
      {p.offset > 0 && (
        <>
          {' '}
          <span aria-hidden="true">{t('list.dayOffset', { n: p.offset })}</span>
          <span className="visually-hidden">{t('list.nextDay', { count: p.offset })}</span>
        </>
      )}
      {p.tail}
    </>
  )
}
