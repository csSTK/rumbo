import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../../shared/i18n'
import { useTrips } from '../../trips/hooks'
import type { Trip } from '../../trips/api'
import { calendarDate } from '../../../shared/dates/calendar'
import { useDesktopLayout } from '../../../shared/styles/layout'
import { failureMessage } from './addDrafts'
import {
  errorMessage,
  ignoreEmail,
  takeInboxAlreadyWaiting,
  takeInboxReturnTrip,
  inboxEmailsQuery,
  NEEDS_AI_SETTINGS,
  NO_RETRY_FOR_FILES,
  retryEmail,
  takeInboxFocus,
  type AlreadyWaiting,
  type InboxEmail,
} from './api'
import { DoneCard, type Added, type AddedFrom } from './DoneCard'
import { ImportCard } from './ImportCard'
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

/** Emails forwarded to the user's Rumbo address, with the bookings read from them. */
export function ImportInboxPage() {
  const { t } = useTranslation('bookingImport')
  const online = useOnline()
  const desktop = useDesktopLayout()
  const emails = useQuery(inboxEmailsQuery)
  const trips = useTrips()
  const writable = (trips.data ?? []).filter((t) => t.role !== 'viewer')
  // Set by the Bookings page after an upload; read once, so a later visit does not scroll.
  const [focusId] = useState(takeInboxFocus)
  const [alreadyWaiting] = useState(takeInboxAlreadyWaiting)
  const [returnTripId] = useState(takeInboxReturnTrip)
  const [added, setAdded] = useState<Record<string, AddedFrom>>({})
  const listed = new Set((emails.data ?? []).map((e) => e.id))
  // an email leaves the list once all its drafts are handled; what was added from it stays
  const done = Object.entries(added).filter(([id]) => !listed.has(id))

  return (
    <section className="bookings import" data-layout={desktop ? 'desktop' : 'phone'}>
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
      {emails.data?.length === 0 && done.length === 0 && (
        <p className="bookings__empty">{t('empty')}</p>
      )}
      <ul className="bookings__list">
        {done.map(([id, from]) => (
          <li key={id}>
            <DoneCard added={from} />
          </li>
        ))}
        {/* the trip picker prefills from the local trips, so wait for them */}
        {(trips.data ? (emails.data ?? []) : []).map((email) => (
          <li key={email.id}>
            <EmailCard
              email={email}
              trips={writable}
              online={online}
              focused={email.id === focusId}
              alreadyWaiting={alreadyWaiting?.id === email.id ? alreadyWaiting : null}
              added={added[email.id]}
              onAdded={(item) =>
                setAdded((all) => ({
                  ...all,
                  [email.id]: { isFile: email.kind === 'file', items: [...(all[email.id]?.items ?? []).filter((x) => x.index !== item.index), item] },
                }))
              }
            />
          </li>
        ))}
      </ul>
    </section>
  )
}

function EmailCard({
  email,
  trips,
  online,
  focused,
  alreadyWaiting,
  added,
  onAdded,
}: {
  email: InboxEmail
  trips: Trip[]
  online: boolean
  focused: boolean
  alreadyWaiting: AlreadyWaiting | null
  added: AddedFrom | undefined
  onAdded: (item: Added) => void
}) {
  const { t } = useTranslation('bookingImport')
  const { formatDateRange } = useFormatters()
  const client = useQueryClient()
  const refresh = () => client.invalidateQueries({ queryKey: inboxEmailsQuery.queryKey })
  const ignore = useMutation({ mutationFn: () => ignoreEmail(email.id), onSuccess: refresh })
  const retry = useMutation({ mutationFn: () => retryEmail(email.id), onSuccess: refresh })
  const card = useRef<HTMLElement>(null)
  const titleId = useId()
  const waitingId = useId()
  useEffect(() => {
    if (!focused) return
    card.current?.scrollIntoView?.({ block: 'start' })
    card.current?.focus({ preventScroll: true })
  }, [focused])
  const isFile = email.kind === 'file'
  const title = isFile ? (email.file_name ?? t('importedFile')) : email.subject
  const review = email.status === 'needs_review'
  const waiting = alreadyWaiting && (
    <p id={waitingId} role="status" className="import__status">
      {alreadyWaiting.otherTrip ? t('alreadyWaitingOtherTrip', { trip: alreadyWaiting.otherTrip.title }) : t('alreadyWaiting')}
    </p>
  )
  // one element for every state, so focus stays when a pending item has been read
  return (
    <article
      ref={card}
      tabIndex={-1}
      className={`bookings__facts ${review ? 'importcard importcard--review' : 'import__email'}`}
      aria-labelledby={titleId}
      aria-describedby={alreadyWaiting ? waitingId : undefined}
    >
      {review ? (
        <ImportCard email={email} trips={trips} online={online} cardRef={card} titleId={titleId} notice={waiting} added={added} onAdded={onAdded} />
      ) : (
        <>
          <header className="import__head">
            <h2 id={titleId} className="import__subject">
              {title}
            </h2>
            <p className="bookings__meta">
              {[isFile ? (email.file_name ? t('importedFile') : null) : email.sender, formatDateRange(calendarDate(email.received_at), null)].filter(Boolean).join(' · ')}
            </p>
          </header>

          {waiting}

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
        </>
      )}
    </article>
  )
}
