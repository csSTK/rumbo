import { useQuery } from '@tanstack/react-query'
import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import type { MapMarker, RouteLine } from '../map/TripMap'
import { STOP_KIND_LABEL, formatDateRange, STYLE_LABEL, type StopKind, type TravelStyle } from '../trips/api'
import { formatDistance, formatDuration } from '../trips/day/stats'
import { copySharedTrip, sharedTripQuery, type SharedTrip } from './api'
import { rememberReturnTo } from './returnTo'
import '../trips/create-trip-sheet.css'
import './sharing.css'

// MapLibre is large; load it only when a map is shown.
const TripMap = lazy(() => import('../map/TripMap'))

function useNoReferrer() {
  // The token is in the URL: never send this page's address to anyone else (tiles, outbound links).
  useLayoutEffect(() => {
    const meta = document.createElement('meta')
    meta.name = 'referrer'
    meta.content = 'no-referrer'
    document.head.appendChild(meta)
    return () => meta.remove()
  }, [])
}

function loadError(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return 'This link is no longer available.'
  if (error instanceof ApiError && error.status === 429) return 'Too many requests. Try again in a minute.'
  return 'Could not load this trip. Check your connection and try again.'
}

function stopTime(arrival: string | null): string | null {
  return arrival ? arrival.slice(0, 5) : null
}

function mapData(data: SharedTrip): { markers: MapMarker[]; routes: RouteLine[] } {
  const stops = data.days.flatMap((d) => d.stops)
  const markers = stops.map(
    (s, i): MapMarker => ({
      id: s.id,
      name: s.place.name,
      lngLat: [s.place.longitude, s.place.latitude],
      destination: i === stops.length - 1,
    }),
  )
  const routes = data.legs.flatMap((l): RouteLine[] =>
    l.geometry && l.geometry.length >= 2
      ? [{ id: `${l.from_stop_id}>${l.to_stop_id}`, coordinates: l.geometry, computed: true }]
      : [],
  )
  return { markers, routes }
}

function CopyDialog({
  token,
  onClose,
  onCopied,
}: {
  token: string
  onClose: () => void
  onCopied: (tripId: string) => void
}) {
  const [start, setStart] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const dialogRef = useRef<HTMLFormElement>(null)
  useDialogFocus(dialogRef, { onClose })

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!start) return setProblem('Choose a start date for your copy.')
    setProblem(null)
    setPending(true)
    try {
      const trip = await copySharedTrip(token, start)
      onCopied(trip.id)
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Could not copy this trip.')
      setPending(false)
    }
  }

  return (
    <div className="sheet-backdrop share__backdrop" onClick={onClose}>
      <form
        ref={dialogRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="copy-title"
        noValidate
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void submit(e)}
      >
        <h2 id="copy-title" className="sheet__title">
          Copy to my trips
        </h2>
        <p className="share__text">The days keep their order; the dates shift to start on the day you pick.</p>
        <label className="sheet__label" htmlFor="copy-start">
          Start date
        </label>
        <input
          id="copy-start"
          className="sheet__input"
          type="date"
          value={start}
          onChange={(e) => setStart(e.target.value)}
        />
        {problem && (
          <p role="alert" className="sheet__notice">
            {problem}
          </p>
        )}
        <div className="sheet__actions">
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="sheet__button" disabled={pending}>
            Copy trip
          </button>
        </div>
      </form>
    </div>
  )
}

/**
 * Public, read-only view of a shared trip. Online only: it reads straight from the API and never
 * touches the local store or the sync engine.
 */
export function SharedTripPage({
  token,
  onCopied,
  onNeedSignIn,
}: {
  token: string
  onCopied: (tripId: string) => void
  onNeedSignIn: () => void
}) {
  useNoReferrer()
  const query = useQuery(sharedTripQuery(token))
  const [copyOpen, setCopyOpen] = useState(false)
  const [checking, setChecking] = useState(false)
  const map = useMemo(() => (query.data ? mapData(query.data) : null), [query.data])

  /** Asks the server directly (not through the session cache, which would start the sync engine). */
  async function startCopy() {
    setChecking(true)
    try {
      await apiFetch('/auth/me')
      setCopyOpen(true)
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        rememberReturnTo(`/shared/${token}`)
        onNeedSignIn()
      } else {
        setCopyOpen(true) // let the copy request report the real problem
      }
    } finally {
      setChecking(false)
    }
  }

  if (query.isError) {
    return (
      <section className="shared">
        <p role="alert" className="sheet__notice shared__notice">
          {loadError(query.error)}
        </p>
      </section>
    )
  }
  if (!query.data || !map) return <section className="shared" aria-busy="true" />

  const { trip, days, legs } = query.data
  const legFrom = new Map(legs.map((l) => [l.from_stop_id, l]))
  const meta = [formatDateRange(trip.start_date, trip.end_date), STYLE_LABEL[trip.travel_style as TravelStyle] ?? trip.travel_style]
    .filter(Boolean)
    .join(' · ')

  return (
    <section className="shared">
      <Suspense fallback={null}>
        <TripMap markers={map.markers} routes={map.routes} />
      </Suspense>
      <div className="shared__header">
        <h1 className="shared__title">{trip.title}</h1>
        {meta && <p className="shared__meta">{meta}</p>}
        <button type="button" className="sheet__button" disabled={checking} onClick={() => void startCopy()}>
          Copy to my trips
        </button>
      </div>
      <div className="shared__days">
        {days.map((day, i) => {
          const label = day.title ? `Day ${i + 1}: ${day.title}` : `Day ${i + 1}`
          return (
            <section key={day.position} className="shared__day" aria-label={label}>
              <h2 className="shared__day-title">{label}</h2>
              {day.stops.length === 0 ? (
                <p className="shared__meta">No stops planned.</p>
              ) : (
                <ol className="shared__stops">
                  {day.stops.map((stop) => {
                    const leg = legFrom.get(stop.id)
                    const time = stopTime(stop.planned_arrival)
                    return (
                      <li key={stop.id} className="shared__stop">
                        <span className="shared__stop-name">{stop.place.name}</span>
                        <span className="shared__meta">
                          {[STOP_KIND_LABEL[stop.kind as StopKind] ?? stop.kind, time, stop.duration_minutes ? `${stop.duration_minutes} min` : null]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                        {leg && (
                          <span className="shared__leg">
                            {formatDistance(leg.distance_m)} · {formatDuration(leg.duration_s)} to next stop
                          </span>
                        )}
                      </li>
                    )
                  })}
                </ol>
              )}
            </section>
          )
        })}
      </div>
      {copyOpen && <CopyDialog token={token} onClose={() => setCopyOpen(false)} onCopied={onCopied} />}
    </section>
  )
}
