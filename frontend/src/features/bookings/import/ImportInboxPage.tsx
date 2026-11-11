import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState, useSyncExternalStore } from 'react'
import { ApiError } from '../../../shared/api/apiFetch'
import { syncEngine } from '../../../shared/offline/instance'
import { useTrips } from '../../trips/hooks'
import type { Trip } from '../../trips/api'
import { BookingForm } from '../BookingForm'
import { formatPrice, isBookingType, typeLabel } from '../api'
import {
  confirmDraft,
  dismissDraft,
  errorMessage,
  ignoreEmail,
  inboxEmailsQuery,
  NEEDS_AI_SETTINGS,
  retryEmail,
  type Draft,
  type InboxEmail,
} from './api'
import '../bookings.css'
import './import.css'

function subscribeOnline(callback: () => void) {
  window.addEventListener('online', callback)
  window.addEventListener('offline', callback)
  return () => {
    window.removeEventListener('online', callback)
    window.removeEventListener('offline', callback)
  }
}

const useOnline = () => useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true)

function failureMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return 'This has already been handled. Reload the list.'
    if (error.status === 403) return 'You can only add bookings to trips you can edit.'
    if (error.status === 404) return 'This email or trip no longer exists.'
    if (error.status === 422) return error.message
  }
  return 'Could not reach the server. Try again.'
}

/** Emails forwarded to the user's Rumbo address, with the bookings read from them. */
export function ImportInboxPage() {
  const online = useOnline()
  const emails = useQuery(inboxEmailsQuery)
  const trips = useTrips()
  const writable = (trips.data ?? []).filter((t) => t.role !== 'viewer')

  return (
    <section className="bookings import">
      <Link to="/settings" className="bookings__back">
        Settings
      </Link>
      <h1 className="bookings__title">Booking import</h1>
      {!online && (
        <p role="status" className="import__hint">
          You are offline. Reviewing imported bookings needs a connection.
        </p>
      )}
      {emails.isError && (
        <p role="alert" className="bookings__notice">
          Could not load your imported emails.
        </p>
      )}
      {emails.data?.length === 0 && (
        <p className="bookings__empty">Nothing to review. Forward a booking confirmation to your Rumbo address and it shows up here.</p>
      )}
      <ul className="bookings__list">
        {/* the trip picker prefills from the local trips, so wait for them */}
        {(trips.data ? (emails.data ?? []) : []).map((email) => (
          <li key={email.id}>
            <EmailCard email={email} trips={writable} online={online} />
          </li>
        ))}
      </ul>
    </section>
  )
}

function EmailCard({ email, trips, online }: { email: InboxEmail; trips: Trip[]; online: boolean }) {
  const client = useQueryClient()
  const refresh = () => client.invalidateQueries({ queryKey: inboxEmailsQuery.queryKey })
  const ignore = useMutation({ mutationFn: () => ignoreEmail(email.id), onSuccess: refresh })
  const retry = useMutation({ mutationFn: () => retryEmail(email.id), onSuccess: refresh })

  return (
    <article className="bookings__facts import__email" aria-label={email.subject}>
      <header className="import__head">
        <h2 className="import__subject">{email.subject}</h2>
        <p className="bookings__meta">
          {email.sender} · {new Date(email.received_at).toLocaleDateString()}
        </p>
      </header>

      {email.status === 'pending' && <p className="import__status">Reading…</p>}

      {email.status === 'failed' && (
        <div className="import__failed">
          <p className="bookings__notice" role="status">
            {errorMessage(email.error)}
          </p>
          <div className="booking-form__actions">
            {email.error && NEEDS_AI_SETTINGS.has(email.error) && (
              <Link to="/settings/ai" className="bookings__button bookings__button--quiet">
                AI settings
              </Link>
            )}
            {email.raw_available && (
              <button type="button" className="bookings__button" disabled={!online || retry.isPending} onClick={() => retry.mutate()}>
                Retry
              </button>
            )}
          </div>
          {retry.isError && (
            <p role="alert" className="bookings__notice">
              {failureMessage(retry.error)}
            </p>
          )}
        </div>
      )}

      {email.status === 'needs_review' && (
        <>
          {email.drafts.map((draft) => (
            <DraftReview key={draft.index} emailId={email.id} draft={draft} trips={trips} online={online} onChanged={refresh} />
          ))}
          <div className="booking-form__actions">
            <button type="button" className="bookings__button bookings__button--quiet" disabled={!online || ignore.isPending} onClick={() => ignore.mutate()}>
              Ignore email
            </button>
          </div>
          {ignore.isError && (
            <p role="alert" className="bookings__notice">
              {failureMessage(ignore.error)}
            </p>
          )}
        </>
      )}
    </article>
  )
}

function DraftReview({
  emailId,
  draft,
  trips,
  online,
  onChanged,
}: {
  emailId: string
  draft: Draft
  trips: Trip[]
  online: boolean
  onChanged: () => void
}) {
  const matched = trips.find((t) => t.id === draft.trip_id)
  const [tripId, setTripId] = useState(matched?.id ?? '')
  const [error, setError] = useState<string | null>(null)

  const confirm = useMutation({
    mutationFn: (vars: { tripId: string; input: Parameters<typeof confirmDraft>[3] }) =>
      confirmDraft(emailId, draft.index, vars.tripId, vars.input),
    onSuccess: async () => {
      onChanged()
      try {
        await syncEngine.syncNow() // the engine retries a failed sync itself
      } catch {
        /* offline now: the booking arrives with the next sync */
      }
    },
    onError: (e) => setError(failureMessage(e)),
  })
  const dismiss = useMutation({
    mutationFn: () => dismissDraft(emailId, draft.index),
    onSuccess: onChanged,
    onError: (e) => setError(failureMessage(e)),
  })

  if (draft.confirmed_booking_id) return <p className="import__status">Added: {draft.provider ?? typeLabel(draft.type)}</p>
  if (draft.dismissed) return <p className="import__status">Dismissed: {draft.provider ?? typeLabel(draft.type)}</p>

  const price = draft.price_minor != null && draft.currency ? formatPrice(draft.price_minor, draft.currency) : null
  const places = [draft.start_location, draft.end_location].filter(Boolean).join(' → ')

  return (
    <div className="import__draft">
      <p className="bookings__meta">
        {typeLabel(draft.type)}
        {places && ` · ${places}`}
        {price && ` · ${price}`}
      </p>
      {draft.notes.map((n, i) => (
        <p key={`${i}-${n}`} className="bookings__hint">
          {n}
        </p>
      ))}
      <label className="booking-form__field import__trip">
        <span>Trip</span>
        <select value={tripId} onChange={(e) => setTripId(e.target.value)}>
          <option value="">Choose a trip</option>
          {trips.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </select>
      </label>
      <BookingForm
        tripId={tripId}
        hideStop
        initial={{
          type: isBookingType(draft.type) ? draft.type : 'other',
          provider: draft.provider,
          confirmation_code: draft.confirmation_code,
          starts_at: draft.starts_at,
          ends_at: draft.ends_at,
          price_minor: draft.price_minor,
          currency: draft.currency,
          details: draft.details,
        }}
        submitLabel="Confirm"
        submitDisabled={!online}
        onSubmit={(input) => {
          if (!tripId) return setError('Choose a trip first.')
          setError(null)
          confirm.mutate({ tripId, input: { ...input, start_place_id: draft.start_place_id, end_place_id: draft.end_place_id } })
        }}
        actions={
          <button type="button" className="bookings__button bookings__button--quiet" disabled={!online || dismiss.isPending} onClick={() => dismiss.mutate()}>
            Dismiss
          </button>
        }
      />
      {error && (
        <p role="alert" className="bookings__notice">
          {error}
        </p>
      )}
    </div>
  )
}
