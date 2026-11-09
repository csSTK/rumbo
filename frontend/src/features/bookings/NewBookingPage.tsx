import { Link, useNavigate } from '@tanstack/react-router'
import { db } from '../../shared/offline/db'
import { useTrip } from '../trips/hooks'
import { BookingForm } from './BookingForm'
import { writeCreateBooking } from './local'
import './bookings.css'

/** Adds a booking to the local store; the sync engine pushes it (also later, if offline). */
export function NewBookingPage({ tripId }: { tripId: string }) {
  const navigate = useNavigate()
  const trip = useTrip(tripId)
  const list = () => void navigate({ to: '/trips/$tripId/bookings', params: { tripId } })
  return (
    <section className="bookings">
      <Link to="/trips/$tripId/bookings" params={{ tripId }} className="bookings__back">
        All bookings
      </Link>
      <h1 className="bookings__title">New booking</h1>
      {trip.missing && (
        <p role="alert" className="bookings__notice">
          Could not load this trip.
        </p>
      )}
      {trip.data && trip.data.role === 'viewer' && (
        <p role="alert" className="bookings__notice">
          Viewers cannot add bookings.
        </p>
      )}
      {trip.data && trip.data.role !== 'viewer' && (
        <BookingForm
          tripId={tripId}
          defaultCurrency={trip.data.daily_budget_currency}
          onSubmit={(input) => void writeCreateBooking(db, tripId, input).then(list)}
          onCancel={list}
        />
      )}
    </section>
  )
}
