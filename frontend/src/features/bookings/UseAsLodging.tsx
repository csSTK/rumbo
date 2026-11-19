import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { Day, Lodging } from '../trips/api'
import { ConfirmDialog } from '../trips/ConfirmDialog'
import type { Booking } from './api'
import { bookingPlace, isLodgingBooking, linkedLodging, lodgingDays, takenBy, writeUseAsLodging } from './lodging'

interface Props {
  booking: Booking
  startDate: string | null
  days: Day[] | undefined
  lodgings: Lodging[] | undefined
}

/** 'Use as lodging' on an accommodation or campsite booking: the days of its stay sleep there (offline too). */
export function UseAsLodging({ booking, startDate, days, lodgings }: Props) {
  const { t } = useTranslation('bookings')
  const [asking, setAsking] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState(false)
  const place = useLive(() => bookingPlace(db, booking), [booking.start_place_id])
  const tz = useLive(async () => (booking.start_place_id ? ((await db.places.get(booking.start_place_id))?.timezone as string | null | undefined) ?? null : null), [booking.start_place_id])

  if (!isLodgingBooking(booking) || !startDate || !place || !days || !lodgings || tz === undefined) return null
  const covered = lodgingDays(booking, startDate, days, tz)
  if (covered.length === 0) return null
  const existing = linkedLodging(lodgings, booking.id)
  const taken = takenBy(covered, lodgings, existing?.id)

  async function apply() {
    setAsking(false)
    setError(false)
    try {
      const r = await writeUseAsLodging(db, booking, covered.map((d) => d.id), existing)
      setDone(r.ok)
      setError(!r.ok)
    } catch {
      setError(true)
    }
  }

  return (
    <div className="bookings__lodging">
      <button type="button" className="bookings__button" onClick={() => (taken.length > 0 ? setAsking(true) : void apply())}>
        {existing ? t('lodging.update') : t('lodging.use')}
      </button>
      {done && (
        <p role="status" className="bookings__hint">
          {t('lodging.done', { count: covered.length })}
        </p>
      )}
      {error && (
        <p role="alert" className="bookings__notice">
          {t('lodging.failed')}
        </p>
      )}
      {asking && (
        <ConfirmDialog
          title={t('lodging.moveTitle')}
          message={t('lodging.moveMessage', { places: [...new Set(taken.map((x) => x.place))].join(', ') })}
          confirmLabel={t('lodging.moveConfirm')}
          onCancel={() => setAsking(false)}
          onConfirm={() => void apply()}
        />
      )}
    </div>
  )
}
