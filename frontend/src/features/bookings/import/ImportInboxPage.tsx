import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../../shared/api/apiFetch'
import { apiErrorText } from '../../../shared/api/errorText'
import { i18n, useFormatters } from '../../../shared/i18n'
import { syncEngine } from '../../../shared/offline/instance'
import { useTrips } from '../../trips/hooks'
import type { Trip } from '../../trips/api'
import { BookingForm } from '../BookingForm'
import { localDate } from '../group'
import { formatPrice, isBookingType, typeLabel } from '../api'
import {
  confirmDraft,
  dismissDraft,
  errorMessage,
  ignoreEmail,
  takeInboxReturnTrip,
  inboxEmailsQuery,
  NEEDS_AI_SETTINGS,
  NO_RETRY_FOR_FILES,
  retryEmail,
  takeInboxFocus,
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
    if (error.status === 409) return i18n.t('bookingImport:failure.handled')
    if (error.status === 403) return i18n.t('bookingImport:failure.forbidden')
    if (error.status === 404) return i18n.t('bookingImport:failure.gone')
    if (error.status === 422) return apiErrorText(error)
  }
  return i18n.t('bookingImport:failure.network')
}

/** Emails forwarded to the user's Rumbo address, with the bookings read from them. */
export function ImportInboxPage() {
  const { t } = useTranslation('bookingImport')
  const online = useOnline()
  const emails = useQuery(inboxEmailsQuery)
  const trips = useTrips()
  const writable = (trips.data ?? []).filter((t) => t.role !== 'viewer')
  // Set by the Bookings page after an upload; read once, so a later visit does not scroll.
  const [focusId] = useState(takeInboxFocus)
  const [returnTripId] = useState(takeInboxReturnTrip)

  return (
    <section className="bookings import">
      {returnTripId ? (
        <Link to="/trips/$tripId/bookings" params={{ tripId: returnTripId }} className="bookings__back">
          {t('backToBookings')}
        </Link>
      ) : (
        <Link to="/settings" className="bookings__back">
          {t('back')}
        </Link>
      )}
      <h1 className="bookings__title">{t('title')}</h1>
      {!online && (
        <p role="status" className="import__hint">
          {t('offline')}
        </p>
      )}
      {emails.isError && (
        <p role="alert" className="bookings__notice">
          {t('loadError')}
        </p>
      )}
      {emails.data?.length === 0 && (
        <p className="bookings__empty">{t('empty')}</p>
      )}
      <ul className="bookings__list">
        {/* the trip picker prefills from the local trips, so wait for them */}
        {(trips.data ? (emails.data ?? []) : []).map((email) => (
          <li key={email.id}>
            <EmailCard email={email} trips={writable} online={online} focused={email.id === focusId} />
          </li>
        ))}
      </ul>
    </section>
  )
}

function EmailCard({ email, trips, online, focused }: { email: InboxEmail; trips: Trip[]; online: boolean; focused: boolean }) {
  const { t } = useTranslation('bookingImport')
  const { formatDateRange } = useFormatters()
  const client = useQueryClient()
  const refresh = () => client.invalidateQueries({ queryKey: inboxEmailsQuery.queryKey })
  const ignore = useMutation({ mutationFn: () => ignoreEmail(email.id), onSuccess: refresh })
  const retry = useMutation({ mutationFn: () => retryEmail(email.id), onSuccess: refresh })
  const card = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!focused) return
    card.current?.scrollIntoView?.({ block: 'start' })
    card.current?.focus({ preventScroll: true })
  }, [focused])
  const isFile = email.kind === 'file'
  const title = isFile ? (email.file_name ?? t('importedFile')) : email.subject

  return (
    <article ref={card} tabIndex={-1} className="bookings__facts import__email" aria-label={title}>
      <header className="import__head">
        <h2 className="import__subject">{title}</h2>
        <p className="bookings__meta">
          {[isFile ? (email.file_name ? t('importedFile') : null) : email.sender, formatDateRange(localDate(email.received_at), null)].filter(Boolean).join(' · ')}
        </p>
      </header>

      {email.status === 'pending' && <p className="import__status">{t('reading')}</p>}

      {email.status === 'failed' && (
        <div className="import__failed">
          <p className="bookings__notice" role="status">
            {errorMessage(email.error, isFile)}
          </p>
          <div className="booking-form__actions">
            {email.error && NEEDS_AI_SETTINGS.has(email.error) && (
              <Link to="/settings/ai" className="bookings__button bookings__button--quiet">
                {t('aiSettings')}
              </Link>
            )}
            {email.raw_available && !(isFile && email.error && NO_RETRY_FOR_FILES.has(email.error)) && (
              <button type="button" className="bookings__button" disabled={!online || retry.isPending} onClick={() => retry.mutate()}>
                {t('retry')}
              </button>
            )}
            <button type="button" className="bookings__button bookings__button--quiet" disabled={!online || ignore.isPending} onClick={() => ignore.mutate()}>
              {isFile ? t('ignoreFile') : t('ignore')}
            </button>
          </div>
          {retry.isError && (
            <p role="alert" className="bookings__notice">
              {failureMessage(retry.error)}
            </p>
          )}
          {ignore.isError && (
            <p role="alert" className="bookings__notice">
              {failureMessage(ignore.error)}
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
              {isFile ? t('ignoreFile') : t('ignore')}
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
  const { t } = useTranslation('bookingImport')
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

  if (draft.confirmed_booking_id) return <p className="import__status">{t('added', { name: draft.provider ?? typeLabel(draft.type) })}</p>
  if (draft.dismissed) return <p className="import__status">{t('dismissed', { name: draft.provider ?? typeLabel(draft.type) })}</p>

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
        <span>{t('trip')}</span>
        <select value={tripId} onChange={(e) => setTripId(e.target.value)}>
          <option value="">{t('chooseTrip')}</option>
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
        hideTravellers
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
        submitLabel={t('confirm')}
        submitDisabled={!online || confirm.isPending}
        onSubmit={(input) => {
          if (!tripId) return setError(t('chooseTripFirst'))
          setError(null)
          confirm.mutate({ tripId, input: { ...input, start_place_id: draft.start_place_id, end_place_id: draft.end_place_id } })
        }}
        actions={
          <button type="button" className="bookings__button bookings__button--quiet" disabled={!online || dismiss.isPending} onClick={() => dismiss.mutate()}>
            {t('dismiss')}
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
