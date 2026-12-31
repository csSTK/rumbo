import { useMutation } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { alreadyImportedTrip, IMPORT_FILE_ACCEPT, setInboxAlreadyWaiting, setInboxFocus, uploadBookingFile } from './import/api'
import { importErrorKey } from './import/errors'
import { useBookings } from './hooks'
import { canEditTrip, useDays, useTrip } from '../trips/hooks'
import { formatPrice, typeLabel, type Booking } from './api'
import { bookingTitle } from './transport'
import { useTransportPlaces } from '../trips/day/useTransport'
import { TabBar } from '../trips/TabBar'
import { useDesktopLayout } from '../../shared/styles/layout'
import { TimeRange } from './TimeRange'
import { bookingTimeRange, usePlaceZones, type PlaceZones } from './zones'
import { groupBookings } from './group'
import { isMine, useMineFilter, useMyId } from './mine'
import { ScopeToggle } from './ScopeToggle'
import { useTransportStatuses } from './transportStatus'
import { TransportStatusBadge } from './TransportStatusBadge'
import './bookings.css'
import { TripBackBar } from '../trips/TripBackBar'

export function timeRange(b: Booking, placeZones?: PlaceZones): string | null {
  return bookingTimeRange(b, placeZones)
}

/** All bookings of a trip, grouped by the trip day they start on. */
export function BookingsPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation('bookings')
  const desktop = useDesktopLayout()
  const trip = useTrip(tripId)
  const bookings = useBookings(tripId)
  const days = useDays(tripId)
  const statuses = useTransportStatuses(tripId)
  const placeZones = usePlaceZones(bookings)
  const places = useTransportPlaces()
  const me = useMyId()
  const [mine, setMine] = useMineFilter(tripId)
  // Mine waits for the user id: showing everyone meanwhile would contradict the toggle.
  const scopeReady = !mine || me !== undefined
  const shown = bookings && scopeReady ? (mine && me ? bookings.filter((b) => isMine(b, me)) : bookings) : undefined
  const canEdit = canEditTrip(trip.data)
  const groups = bookings && days ? groupBookings(shown ?? [], days.length, trip.data?.start_date ?? null, placeZones) : []

  return (
    <section className="bookings" data-layout={desktop ? 'desktop' : 'phone'} data-bar={desktop ? undefined : 'true'}>
      {!desktop && (
        <TripBackBar>
          <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="bookings__back">
            {t('list.back')}
          </Link>
        </TripBackBar>
      )}
      <h1 className="bookings__title">{t('list.title')}</h1>
      {trip.missing && (
        <p role="alert" className="bookings__notice">
          {t('list.tripLoadError')}
        </p>
      )}
      {canEdit && (
        <ImportFromFile tripId={tripId}>
          <Link to="/trips/$tripId/bookings/new" params={{ tripId }} className="bookings__button bookings__button--link">
            {t('list.add')}
          </Link>
        </ImportFromFile>
      )}
      {bookings && bookings.length > 0 && <ScopeToggle mine={mine} onChange={setMine} />}
      {(bookings === undefined || !scopeReady) && !trip.missing && <div aria-busy="true" />}
      {bookings?.length === 0 && <p className="bookings__empty">{t('list.empty')}</p>}
      {bookings && bookings.length > 0 && shown?.length === 0 && <p className="bookings__empty">{t('scope.noneMine')}</p>}
      {groups.map((g) => (
        <section key={g.key} className="bookings__group" aria-labelledby={`group-${g.key}`}>
          <h2 id={`group-${g.key}`} className="bookings__group-title">
            {g.label}
          </h2>
          <ul className="bookings__list">
            {g.bookings.map((b) => (
              <li key={b.id}>
                <Link
                  to="/trips/$tripId/bookings/$bookingId"
                  params={{ tripId, bookingId: b.id }}
                  className="bookings__card"
                >
                  <span className="bookings__chip">{typeLabel(b.type)}</span>
                  <span className="bookings__name">{bookingTitle(b, places)}</span>
                  <span className="bookings__meta">
                    {[
                      b.starts_at ? <TimeRange key="t" booking={b} placeZones={placeZones} /> : null,
                      b.confirmation_code,
                      b.price_minor != null && b.currency ? formatPrice(b.price_minor, b.currency) : null,
                    ]
                      .filter(Boolean)
                      .flatMap((x, i) => (i === 0 ? [x] : [' · ', x]))}
                  </span>
                  {b.has_attachment && <span className="bookings__ticket-mark">{t('ticket')}</span>}
                  {statuses?.get(b.id) && <TransportStatusBadge status={statuses.get(b.id)!} booking={b} />}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <TabBar tripId={tripId} active="bookings" />
    </section>
  )
}

/** Picks a booking file and sends it to the review screen; needs a connection (the server reads it). */
function ImportFromFile({ tripId, children }: { tripId: string; children: ReactNode }) {
  const { t } = useTranslation('bookings')
  const online = useOnlineStatus()
  const navigate = useNavigate()
  const { t: tImport } = useTranslation('bookingImport')
  const input = useRef<HTMLInputElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const upload = useMutation({
    mutationFn: ({ file, again }: { file: File; again?: boolean }) => uploadBookingFile(file, tripId, again),
    onSuccess: (item) => {
      setInboxFocus(item.id, tripId)
      const other = item.waiting_trip_id && item.waiting_trip_title && item.waiting_trip_id !== tripId
      setInboxAlreadyWaiting(
        item.already_waiting ? { id: item.id, otherTrip: other ? { id: item.waiting_trip_id!, title: item.waiting_trip_title! } : null } : null,
      )
      void navigate({ to: '/inbox' })
    },
  })
  const imported = upload.error instanceof ApiError && upload.error.code === 'file_already_imported'
  const heldBy = imported ? alreadyImportedTrip(upload.error) : null
  const errorKey = upload.isError && !imported ? importErrorKey(upload.error) : null

  return (
    <>
      <div className="bookings__actions">
        {children}
        <input
          ref={input}
          type="file"
          className="bookings__file-input"
          aria-label={t('importFile.fileLabel')}
          accept={IMPORT_FILE_ACCEPT}
          tabIndex={-1}
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = '' // the same file can be picked again after an error
            if (file) upload.mutate({ file })
          }}
        />
        <button
          ref={button}
          type="button"
          className="bookings__button bookings__button--quiet"
          disabled={!online}
          aria-disabled={upload.isPending || undefined}
          onClick={() => {
            if (!upload.isPending) input.current?.click() // aria-disabled, not disabled: the focused button keeps focus while uploading
          }}
        >
          {upload.isPending ? t('importFile.importing') : t('list.importFile')}
        </button>
      </div>
      {upload.isPending && (
        <p role="status" className="bookings__hint bookings__feedback">
          {t('importFile.importing')}
        </p>
      )}
      {!online && (
        <p role="status" className="bookings__hint bookings__feedback">
          {t('importFile.offline')}
        </p>
      )}
      {imported && (
        <div className="bookings__actions bookings__feedback">
          <p role="alert" className="bookings__notice">
            {heldBy ? tImport('alreadyImportedIn', { trip: heldBy.title }) : tImport('alreadyImported')}
          </p>
          {heldBy && (
            <Link to="/trips/$tripId/bookings" params={{ tripId: heldBy.id }} className="bookings__notice-link">
              {tImport('openTripBookings', { trip: heldBy.title })}
            </Link>
          )}
          <button
            type="button"
            className="bookings__button bookings__button--quiet"
            disabled={!online}
            onClick={() => {
              button.current?.focus() // this button goes away with the message
              if (upload.variables) upload.mutate({ file: upload.variables.file, again: true })
            }}
          >
            {tImport('importAgain')}
          </button>
        </div>
      )}
      {errorKey && (
        <p role="alert" className="bookings__notice bookings__feedback">
          {t(`importFile.error.${errorKey}`)}{' '}
          {errorKey === 'ai_key_required' && (
            <Link to="/settings/ai" className="bookings__notice-link">
              {t('importFile.aiSettings')}
            </Link>
          )}
        </p>
      )}
    </>
  )
}
