import { useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useDesktopLayout } from '../../shared/styles/layout'
import { db } from '../../shared/offline/db'
import { StaleStoreError } from '../../shared/offline/userKey'
import { useTranslation } from 'react-i18next'
import { useCurrencyOf } from '../budget/hooks'
import { useTrip } from '../trips/hooks'
import { BookingForm } from './BookingForm'
import { writeCreateBooking } from './local'
import './bookings.css'
import { TripBackBar } from '../trips/TripBackBar'

/** Adds a booking to the local store; the sync engine pushes it (also later, if offline). */
export function NewBookingPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation('bookings')
  const navigate = useNavigate()
  const desktop = useDesktopLayout()
  const trip = useTrip(tripId)
  const currency = useCurrencyOf(trip.data)
  const [failed, setFailed] = useState(false)
  const list = () => void navigate({ to: '/trips/$tripId/bookings', params: { tripId } })
  return (
    <section className="bookings" data-layout={desktop ? 'desktop' : 'phone'}>
      <TripBackBar>
        <Link to="/trips/$tripId/bookings" params={{ tripId }} className="bookings__back">
          {t('new.back')}
        </Link>
      </TripBackBar>
      <h1 className="bookings__title">{t('new.title')}</h1>
      {trip.missing && (
        <p role="alert" className="bookings__notice">
          {t('list.tripLoadError')}
        </p>
      )}
      {trip.data && trip.data.role === 'viewer' && (
        <p role="alert" className="bookings__notice">
          {t('new.viewer')}
        </p>
      )}
      {failed && (
        <p role="alert" className="bookings__notice">
          {t('form.saveFailed')}
        </p>
      )}
      {trip.data && trip.data.role !== 'viewer' && (
        <BookingForm
          tripId={tripId}
          defaultCurrency={currency}
          onSubmit={(input) => {
            setFailed(false)
            writeCreateBooking(db, tripId, input).then(list, (e: unknown) => setFailed(!(e instanceof StaleStoreError)))
          }}
          onCancel={list}
        />
      )}
    </section>
  )
}
