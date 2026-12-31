import { Link, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { anyErrorText } from '../../shared/api/errorText'
import { attachmentVersion } from '../../shared/offline/attachments'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { StaleStoreError, storeGuard } from '../../shared/offline/userKey'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { useDesktopLayout } from '../../shared/styles/layout'
import { bookingExpenseInput, readBookingExpense, writeCreateExpenseFromBooking } from '../budget/local'
import { dayIdForDate } from '../budget/summary'
import { useParticipants } from '../trips/day/DayParticipants'
import { useTransportPlaces } from '../trips/day/useTransport'
import { canEditTrip, useDays, useLodgings, useTrip } from '../trips/hooks'
import { memberName } from '../trips/members/memberName'
import { useMeId, useTripMembers } from '../trips/members/storedMembers'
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
import { calendarDate, knownZone } from '../../shared/dates/calendar'
import { IMPORT_FILE_ACCEPT } from './import/api'
import { BookingForm } from './BookingForm'
import { bookingTitle } from './transport'
import { useBooking, useBookingPending } from './hooks'
import { writeDeleteBooking, writePatchBooking } from './local'
import { TicketView } from './TicketView'
import { UseAsLodging } from './UseAsLodging'
import { TimeRange } from './TimeRange'
import { startDateLabel, usePlaceZones } from './zones'
import { useTransportStatus } from './transportStatus'
import { TransportStatusBadge } from './TransportStatusBadge'
import './bookings.css'
import { TripBackBar } from '../trips/TripBackBar'
import { ConfirmDialog } from '../trips/ConfirmDialog'

function errorText(error: unknown): string {
  return anyErrorText(error)
}

/** Names of the booking's travellers ('' = everyone); null while names are unknown (members not loaded). */
function travellerNames(booking: Booking, members: { user_id: string; display_name: string; email: string }[] | undefined, meId: string | undefined): string | null {
  const ids = booking.traveller_ids ?? []
  if (ids.length === 0) return ''
  if (!members) return null
  return ids.map((id) => members.find((m) => m.user_id === id)).filter((m) => m !== undefined).map((m) => memberName(m, meId)).join(', ')
}

/** The inputs of `bookingExpenseInput` that come from hooks: who joins the booking's date. */
function useExpenseContext(tripId: string, booking: Booking | null | undefined, tripStart: string | null, days: { id: string; position: number }[] | undefined, meId: string | undefined) {
  const date = booking?.starts_at ? calendarDate(booking.starts_at, knownZone(booking.timezone) ?? 'UTC') : (tripStart ?? '')
  const participants = useParticipants(tripId, dayIdForDate(date, days ?? [], tripStart) ?? '')
  // Nobody joining that day falls back to everyone, as in the add-expense sheet.
  const joining = participants?.filter((p) => p.joining).map((p) => p.userId) ?? null
  return { meId, tripStart, participantIds: joining && joining.length > 0 && joining.length < (participants?.length ?? 0) ? joining : null }
}

/** One booking: details, ticket, and (for editors) edit, delete and ticket upload. */
export function BookingDetailPage({ tripId, bookingId }: { tripId: string; bookingId: string }) {
  const { t } = useTranslation('bookings')
  const navigate = useNavigate()
  const online = useOnlineStatus()
  const desktop = useDesktopLayout()
  const trip = useTrip(tripId)
  const booking = useBooking(bookingId)
  const days = useDays(tripId)
  const transportPlaces = useTransportPlaces()
  const lodgings = useLodgings(tripId)
  const members = useTripMembers(tripId)
  const meId = useMeId()
  const pending = useBookingPending(bookingId)
  const status = useTransportStatus(bookingId)
  const placeZones = usePlaceZones(booking ? [booking] : undefined)
  const linkedExpense = useLive(() => readBookingExpense(db, bookingId), [bookingId])
  const [editing, setEditing] = useState(false)
  // the row as the edit form opened: later pulls must not leak into what a save sends
  const [opened, setOpened] = useState<Booking | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmTicket, setConfirmTicket] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const expenseCtx = useExpenseContext(tripId, booking, trip.data?.start_date ?? null, days, meId)

  const layout = desktop ? 'desktop' : 'phone'
  const canEdit = canEditTrip(trip.data)
  const back = (
    <TripBackBar>
      <Link to="/trips/$tripId/bookings" params={{ tripId }} className="bookings__back">
        {t('detail.back')}
      </Link>
    </TripBackBar>
  )

  if (booking === undefined) return <section className="bookings" data-layout={layout}>{back}<div aria-busy="true" /></section>
  if (booking === null) {
    return (
      <section className="bookings" data-layout={layout}>
        {back}
        <p role="alert" className="bookings__notice">
          {t('detail.missing')}
        </p>
      </section>
    )
  }

  const stop = days?.flatMap((d) => d.stops.map((s) => ({ ...s, day: d.position + 1 }))).find((s) => s.id === booking.stop_id)
  const fields = isBookingType(booking.type) ? DETAIL_FIELDS[booking.type] : []
  const detailRows = fields.filter((f) => booking.details[f.key] != null && booking.details[f.key] !== '')
  const when = booking.starts_at ? (
    <>
      {startDateLabel(booking, placeZones)}
      {', '}
      <TimeRange booking={booking} placeZones={placeZones} />
    </>
  ) : null
  // null = not shown (members not loaded yet); a booking with travellers never reads as Everyone.
  const names = travellerNames(booking, members, meId)
  const travellers = names === null ? null : names || (booking.traveller_ids?.length ? t('detail.travellerCount', { count: booking.traveller_ids.length }) : t('detail.everyone'))

  async function save(input: BookingInput) {
    setError(null)
    try {
      await writePatchBooking(db, bookingId, input, opened ?? undefined)
      setEditing(false)
    } catch (e) {
      // Signed out or switched users elsewhere: nothing to tell this screen's user.
      if (!(e instanceof StaleStoreError)) setError(t('form.saveFailed'))
    }
  }

  async function addExpense() {
    const input = booking && expenseCtx && bookingExpenseInput(booking, expenseCtx)
    if (!input) return
    await run(async () => {
      await writeCreateExpenseFromBooking(db, tripId, input)
    })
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
      // Signed out or switched users elsewhere: nothing to tell this screen's user.
      if (!(e instanceof StaleStoreError)) setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  // The server bumps the version on every attachment change. Take its row unless a local edit is
  // waiting for its push, so the next edit does not go out on a stale base version.
  // `assertFresh` comes from before the request: a wipe or user switch meanwhile keeps the answer out.
  async function takeServerRow(row: Booking, assertFresh: () => Promise<void>) {
    await db.transaction('rw', db.bookings, db.outbox, db.meta, async () => {
      await assertFresh()
      const local = await db.bookings.get(bookingId)
      if (local && !(await db.outbox.get(`bookings:${bookingId}`)) && row.version >= local.version) {
        await db.bookings.put({ ...local, ...row, deleted_at: null })
      }
    })
  }

  const upload = (file: File) =>
    run(async () => {
      const assertFresh = await storeGuard(db)
      await takeServerRow(await uploadAttachment(tripId, bookingId, file), assertFresh)
    })

  const removeTicket = () =>
    run(async () => {
      const assertFresh = await storeGuard(db)
      await deleteAttachment(tripId, bookingId)
      await takeServerRow(await fetchBooking(tripId, bookingId), assertFresh)
    })

  const uploadBlocked = !online || pending

  return (
    <section className="bookings" data-layout={layout}>
      {back}
      <h1 className="bookings__title">{bookingTitle(booking, transportPlaces)}</h1>

      {editing ? (
        <BookingForm
          tripId={tripId}
          initial={opened ?? booking}
          onSubmit={(input) => void save(input)}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <>
          {status && <TransportStatusBadge status={status} booking={booking} />}
          <dl className="bookings__facts">
            <dt>{t('detail.type')}</dt>
            <dd>{typeLabel(booking.type)}</dd>
            {when && (
              <>
                <dt>{t('detail.when')}</dt>
                <dd>{when}</dd>
              </>
            )}
            {booking.confirmation_code && (
              <>
                <dt>{t('detail.code')}</dt>
                <dd className="bookings__code">{booking.confirmation_code}</dd>
              </>
            )}
            {booking.price_minor != null && booking.currency && (
              <>
                <dt>{t('detail.price')}</dt>
                <dd>{formatPrice(booking.price_minor, booking.currency)}</dd>
              </>
            )}
            {travellers !== null && (
              <>
                <dt>{t('detail.travellers')}</dt>
                <dd>{travellers}</dd>
              </>
            )}
            {stop && (
              <>
                <dt>{t('detail.stop')}</dt>
                <dd>{t('dayLabel', { n: stop.day, date: stop.place.name })}</dd>
              </>
            )}
            {detailRows.map((f) => (
              <div key={f.key} className="bookings__fact">
                <dt>{t(`field.${f.key}`)}</dt>
                <dd>{String(booking.details[f.key])}</dd>
              </div>
            ))}
          </dl>

          {linkedExpense ? (
            <p className="bookings__hint">
              <Link to="/trips/$tripId/budget" params={{ tripId }}>
                {t('detail.inBudget')}
              </Link>
            </p>
          ) : (
            canEdit &&
            linkedExpense === null &&
            booking.price_minor != null &&
            booking.currency && (
              <div className="bookings__ticket-actions">
                <button type="button" className="bookings__button" disabled={busy || !meId} onClick={() => void addExpense()}>
                  {t('detail.addExpense')}
                </button>
              </div>
            )
          )}

          <section className="bookings__ticket" aria-label={t('detail.ticketTitle')}>
            <h2 className="bookings__group-title">{t('detail.ticketTitle')}</h2>
            {booking.has_attachment ? (
              <TicketView tripId={tripId} bookingId={bookingId} version={attachmentVersion(booking)} online={online} />
            ) : (
              <p className="bookings__hint">{t('detail.noTicket')}</p>
            )}
            {canEdit && (
              <div className="bookings__ticket-actions">
                <label className="bookings__file">
                  <span>{t('detail.ticketFile')}</span>
                  <input
                    type="file"
                    accept={IMPORT_FILE_ACCEPT}
                    disabled={uploadBlocked || busy}
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      e.target.value = ''
                      if (file) void upload(file)
                    }}
                  />
                </label>
                {booking.has_attachment && (
                  <button type="button" className="bookings__button bookings__button--quiet" disabled={uploadBlocked || busy} onClick={() => setConfirmTicket(true)}>
                    {t('detail.removeTicket')}
                  </button>
                )}
                {!online && (
                  <p role="status" className="bookings__hint">
                    {t('detail.onlineOnly')}
                  </p>
                )}
                {online && pending && (
                  <p role="status" className="bookings__hint">
                    {t('detail.waitingSync')}
                  </p>
                )}
              </div>
            )}
            {confirmTicket && (
              <ConfirmDialog
                title={t('detail.removeTicketTitle')}
                message={t('detail.removeTicketMessage')}
                confirmLabel={t('detail.removeTicket')}
                onCancel={() => setConfirmTicket(false)}
                onConfirm={() => {
                  setConfirmTicket(false)
                  void removeTicket()
                }}
              />
            )}
          </section>

          {canEdit && <UseAsLodging booking={booking} startDate={trip.data?.start_date ?? null} days={days} lodgings={lodgings} />}

          {canEdit && (
            <div className="booking-form__actions">
              {confirmDelete ? (
                <>
                  <button type="button" className="bookings__button bookings__button--quiet" onClick={() => setConfirmDelete(false)}>
                    {t('detail.cancel')}
                  </button>
                  <button type="button" className="bookings__button bookings__button--danger" onClick={() => void remove()}>
                    {t('detail.confirmDelete')}
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="bookings__button bookings__button--danger" onClick={() => setConfirmDelete(true)}>
                    {t('detail.delete')}
                  </button>
                  <button type="button" className="bookings__button" onClick={() => {
                      setOpened(booking)
                      setEditing(true)
                    }}>
                    {t('detail.edit')}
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
