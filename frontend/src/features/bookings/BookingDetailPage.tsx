import { Link, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { db } from '../../shared/offline/db'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { useDays, useTrip } from '../trips/hooks'
import {
  deleteAttachment,
  fetchBooking,
  DETAIL_FIELDS,
  formatPrice,
  isBookingType,
  typeLabel,
  uploadAttachment,
  type Booking,
  type BookingInput,
} from './api'
import { BookingForm } from './BookingForm'
import { timeRange } from './BookingsPage'
import { useBooking, useBookingPending } from './hooks'
import { writeDeleteBooking, writePatchBooking } from './local'
import { TicketView } from './TicketView'
import './bookings.css'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.'
}

/** One booking: details, ticket, and (for editors) edit, delete and ticket upload. */
export function BookingDetailPage({ tripId, bookingId }: { tripId: string; bookingId: string }) {
  const navigate = useNavigate()
  const online = useOnlineStatus()
  const trip = useTrip(tripId)
  const booking = useBooking(bookingId)
  const days = useDays(tripId)
  const pending = useBookingPending(bookingId)
  const [editing, setEditing] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canEdit = trip.data !== undefined && trip.data.role !== 'viewer'
  const back = (
    <Link to="/trips/$tripId/bookings" params={{ tripId }} className="bookings__back">
      All bookings
    </Link>
  )

  if (booking === undefined) return <section className="bookings">{back}<div aria-busy="true" /></section>
  if (booking === null) {
    return (
      <section className="bookings">
        {back}
        <p role="alert" className="bookings__notice">
          This booking is not on this device.
        </p>
      </section>
    )
  }

  const stop = days?.flatMap((d) => d.stops.map((s) => ({ ...s, day: d.position + 1 }))).find((s) => s.id === booking.stop_id)
  const fields = isBookingType(booking.type) ? DETAIL_FIELDS[booking.type] : []
  const detailRows = fields.filter((f) => booking.details[f.key] != null && booking.details[f.key] !== '')
  const when = booking.starts_at
    ? [new Date(booking.starts_at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }), timeRange(booking)]
        .filter(Boolean)
        .join(', ')
    : null

  async function save(input: BookingInput) {
    await writePatchBooking(db, bookingId, input)
    setEditing(false)
  }

  async function remove() {
    await writeDeleteBooking(db, bookingId)
    void navigate({ to: '/trips/$tripId/bookings', params: { tripId } })
  }

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  // The server bumps the version on every attachment change. Take its row unless a local edit is
  // waiting for its push, so the next edit does not go out on a stale base version.
  async function takeServerRow(row: Booking) {
    const local = await db.bookings.get(bookingId)
    if (local && !(await db.outbox.get(`bookings:${bookingId}`)) && row.version >= local.version) {
      await db.bookings.put({ ...local, ...row, deleted_at: null })
    }
  }

  const upload = (file: File) =>
    run(async () => {
      await takeServerRow(await uploadAttachment(tripId, bookingId, file))
    })

  const removeTicket = () =>
    run(async () => {
      await deleteAttachment(tripId, bookingId)
      await takeServerRow(await fetchBooking(tripId, bookingId))
    })

  const uploadBlocked = !online || pending

  return (
    <section className="bookings">
      {back}
      <h1 className="bookings__title">{booking.provider ?? typeLabel(booking.type)}</h1>

      {editing ? (
        <BookingForm
          tripId={tripId}
          initial={booking}
          onSubmit={(input) => void save(input)}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <>
          <dl className="bookings__facts">
            <dt>Type</dt>
            <dd>{typeLabel(booking.type)}</dd>
            {when && (
              <>
                <dt>When</dt>
                <dd>{when}</dd>
              </>
            )}
            {booking.confirmation_code && (
              <>
                <dt>Confirmation code</dt>
                <dd className="bookings__code">{booking.confirmation_code}</dd>
              </>
            )}
            {booking.price_minor != null && booking.currency && (
              <>
                <dt>Price</dt>
                <dd>{formatPrice(booking.price_minor, booking.currency)}</dd>
              </>
            )}
            {stop && (
              <>
                <dt>Stop</dt>
                <dd>{`Day ${stop.day} · ${stop.place.name}`}</dd>
              </>
            )}
            {detailRows.map((f) => (
              <div key={f.key} className="bookings__fact">
                <dt>{f.label}</dt>
                <dd>{String(booking.details[f.key])}</dd>
              </div>
            ))}
          </dl>

          <section className="bookings__ticket" aria-label="Ticket">
            <h2 className="bookings__group-title">Ticket</h2>
            {booking.has_attachment ? (
              <TicketView tripId={tripId} bookingId={bookingId} version={booking.version} online={online} />
            ) : (
              <p className="bookings__hint">No ticket attached.</p>
            )}
            {canEdit && (
              <div className="bookings__ticket-actions">
                <label className="bookings__file">
                  <span>Ticket file</span>
                  <input
                    type="file"
                    accept="application/pdf,image/png,image/jpeg"
                    disabled={uploadBlocked || busy}
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      e.target.value = ''
                      if (file) void upload(file)
                    }}
                  />
                </label>
                {booking.has_attachment && (
                  <button type="button" className="bookings__button bookings__button--quiet" disabled={uploadBlocked || busy} onClick={() => void removeTicket()}>
                    Remove ticket
                  </button>
                )}
                {!online && (
                  <p role="status" className="bookings__hint">
                    Tickets can only be added online.
                  </p>
                )}
                {online && pending && (
                  <p role="status" className="bookings__hint">
                    Waiting to sync. You can add a ticket once this booking is saved on the server.
                  </p>
                )}
              </div>
            )}
          </section>

          {canEdit && (
            <div className="booking-form__actions">
              {confirmDelete ? (
                <>
                  <button type="button" className="bookings__button bookings__button--quiet" onClick={() => setConfirmDelete(false)}>
                    Cancel
                  </button>
                  <button type="button" className="bookings__button bookings__button--danger" onClick={() => void remove()}>
                    Confirm delete
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="bookings__button bookings__button--danger" onClick={() => setConfirmDelete(true)}>
                    Delete
                  </button>
                  <button type="button" className="bookings__button" onClick={() => setEditing(true)}>
                    Edit
                  </button>
                </>
              )}
            </div>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="bookings__notice">
          {error}
        </p>
      )}
    </section>
  )
}
