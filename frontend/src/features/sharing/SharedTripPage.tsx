import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { anyErrorText } from '../../shared/api/errorText'
import { currentFormatters, i18n } from '../../shared/i18n'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import type { MapMarker, RouteLine } from '../map/TripMap'
import LazyTripMap from '../map/LazyTripMap'
import { STOP_KIND_LABEL, formatDateRange, STYLE_LABEL, type StopKind, type TravelStyle } from '../trips/api'
import { formatDistance, formatDuration } from '../trips/day/stats'
import { cityBox } from '../trips/cityFit'
import { homeMarkers, originRoutes } from '../trips/originRoutes'
import { copySharedTrip, sharedTripQuery, type SharedDay, type SharedPlace, type SharedStay, type SharedTrip } from './api'
import { SaveTemplateSheet } from '../templates/SaveTemplateSheet'
import { rememberReturnTo } from './returnTo'
import { applyNoReferrer, clearNoReferrer } from '../../shared/referrer/noReferrer'
import '../trips/create-trip-sheet.css'
import './sharing.css'

function useNoReferrer() {
  // The token is in the URL: never send this page's address to anyone else. The route already set it
  // before loading this code (app/router.tsx); applying is idempotent.
  useLayoutEffect(() => {
    applyNoReferrer()
    return clearNoReferrer
  }, [])
}

function loadError(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return i18n.t('sharing:loadErrors.gone')
  if (error instanceof ApiError && error.status === 429) return i18n.t('sharing:loadErrors.rate')
  return i18n.t('sharing:loadErrors.generic')
}

function stopTime(arrival: string | null): string | null {
  return arrival ? arrival.slice(0, 5) : null
}

/** One sleep marker per distinct lodging place (the same place on consecutive nights is drawn once). */
function lodgingMarkers(days: SharedDay[]): MapMarker[] {
  const seen = new Set<string>()
  return days.flatMap((d): MapMarker[] => {
    const place = d.lodging
    if (!place) return []
    const key = `${place.name}|${place.longitude}|${place.latitude}`
    if (seen.has(key)) return []
    seen.add(key)
    return [{ id: `lodging-${d.position}`, name: place.name, lngLat: [place.longitude, place.latitude], destination: false, lodging: true }]
  })
}

function mapData(data: SharedTrip): { markers: MapMarker[]; routes: RouteLine[] } {
  const stops = data.days.flatMap((d) => d.stops)
  const stopMarkers = stops.map(
    (s, i): MapMarker => ({
      id: s.id,
      name: s.place.name,
      lngLat: [s.place.longitude, s.place.latitude],
      destination: i === stops.length - 1,
    }),
  )
  const markers = [...stopMarkers, ...lodgingMarkers(data.days)]
  const routes = data.legs.flatMap((l): RouteLine[] =>
    l.geometry && l.geometry.length >= 2
      ? [{ id: `${l.from_stop_id}>${l.to_stop_id}`, coordinates: l.geometry, computed: true }]
      : [],
  )
  const origin = data.trip.origin ?? null
  const originLegs = data.origin_legs ?? []
  // Stops have no day-level ids in the payload: the overview shows every origin leg.
  return {
    markers: [...markers, ...homeMarkers(origin, null, originLegs)],
    routes: [...routes, ...originRoutes(data.days, null, originLegs, origin)],
  }
}

/** Half-width in degrees of the view around a destination that has no bbox (about a city's extent). */
const POINT_FIT_SPAN = 0.08

/** The area the map shows while the trip has no stops: the destination's bbox, else a small box around it. */
function destinationFit(destination: SharedPlace | null, cityTrip: boolean): [number, number, number, number] | null {
  if (!destination) return null
  // A box crossing the antimeridian (min_lon > max_lon) is not fitted; the point view is used instead.
  const box = destination.bbox && destination.bbox[0] < destination.bbox[2] ? (cityTrip ? cityBox(destination.bbox, destination.longitude, destination.latitude) : destination.bbox) : null
  return (
    box ?? [
      destination.longitude - POINT_FIT_SPAN,
      destination.latitude - POINT_FIT_SPAN,
      destination.longitude + POINT_FIT_SPAN,
      destination.latitude + POINT_FIT_SPAN,
    ]
  )
}

interface DayEntry {
  day: SharedDay
  index: number
}

/** Consecutive days of one stay (or of no stay). */
interface DayGroup {
  stay: SharedStay | null
  entries: DayEntry[]
}

/** One entry, or a run of two or more consecutive days without stops (collapsed). */
type DayItem = { kind: 'day'; entry: DayEntry } | { kind: 'free'; entries: DayEntry[] }

function groupByStay(days: SharedDay[], stays: SharedStay[]): DayGroup[] {
  const byPosition = new Map(stays.map((st) => [st.position, st]))
  const groups: DayGroup[] = []
  days.forEach((day, index) => {
    const stay = day.stay_position != null ? (byPosition.get(day.stay_position) ?? null) : null
    const last = groups.at(-1)
    if (last && last.stay === stay) last.entries.push({ day, index })
    else groups.push({ stay, entries: [{ day, index }] })
  })
  return groups
}

function dayItems(entries: DayEntry[]): DayItem[] {
  const items: DayItem[] = []
  let run: DayEntry[] = []
  const flush = () => {
    if (run.length >= 2) items.push({ kind: 'free', entries: run })
    else items.push(...run.map((entry): DayItem => ({ kind: 'day', entry })))
    run = []
  }
  for (const entry of entries) {
    if (entry.day.stops.length === 0) run.push(entry)
    else {
      flush()
      items.push({ kind: 'day', entry })
    }
  }
  flush()
  return items
}

/** A collapsed row for consecutive days without stops; expands to the days themselves. */
function FreeDays({ entries, renderDay }: { entries: DayEntry[]; renderDay: (entry: DayEntry) => ReactNode }) {
  const { t } = useTranslation('sharing')
  const [open, setOpen] = useState(false)
  return (
    <div className="shared__free">
      <button type="button" className="shared__free-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span>{t('freeDays', { count: entries.length })}</span>
        <span aria-hidden="true" className="shared__free-chevron" />
      </button>
      {open && entries.map(renderDay)}
    </div>
  )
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
  const { t } = useTranslation('sharing')
  const [start, setStart] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const dialogRef = useRef<HTMLFormElement>(null)
  useDialogFocus(dialogRef, { onClose })

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!start) return setProblem(t('copy.needDate'))
    setProblem(null)
    setPending(true)
    try {
      const trip = await copySharedTrip(token, start)
      onCopied(trip.id)
    } catch (error) {
      setProblem(anyErrorText(error))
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
          {t('copy.title')}
        </h2>
        <p className="share__text">{t('copy.text')}</p>
        <label className="sheet__label" htmlFor="copy-start">
          {t('copy.startDate')}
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
            {t('copy.cancel')}
          </button>
          <button type="submit" className="sheet__button" disabled={pending}>
            {t('copy.submit')}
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
  const { t } = useTranslation('sharing')
  const query = useQuery(sharedTripQuery(token))
  const [copyOpen, setCopyOpen] = useState(false)
  const [templateOpen, setTemplateOpen] = useState(false)
  const [checking, setChecking] = useState(false)
  const map = useMemo(() => (query.data ? mapData(query.data) : null), [query.data])

  /** Asks the server directly (not through the session cache, which would start the sync engine). */
  async function startAction(open: () => void) {
    setChecking(true)
    try {
      await apiFetch('/auth/me')
      open()
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        rememberReturnTo(`/shared/${token}`)
        onNeedSignIn()
      } else {
        open() // let the request itself report the real problem
      }
    } finally {
      setChecking(false)
    }
  }

  const gone = query.error instanceof ApiError && query.error.status === 404
  // A failed refetch keeps what is on screen; only a definitive 404 replaces it.
  if (query.isError && (!query.data || gone)) {
    return (
      <section className="shared">
        <p role="alert" className="sheet__notice shared__notice">
          {loadError(query.error)}
        </p>
        {!gone && (
          <button type="button" className="sheet__button shared__retry" onClick={() => void query.refetch()}>
            {t('loadErrors.retry')}
          </button>
        )}
      </section>
    )
  }
  if (!query.data || !map) {
    return <section className="shared" aria-busy="true" />
  }

  const { trip, days, legs } = query.data
  const legFrom = new Map(legs.map((l) => [l.from_stop_id, l]))
  const meta = [trip.destination?.name, formatDateRange(trip.start_date, trip.end_date), STYLE_LABEL[trip.travel_style as TravelStyle] ?? trip.travel_style]
    .filter(Boolean)
    .join(' · ')

  function renderDay({ day, index: i }: DayEntry) {
  const label = day.title ? t('dayLabelTitled', { number: i + 1, title: day.title }) : t('dayLabel', { number: i + 1 })
  return (
    <section key={day.position} className="shared__day" aria-label={label}>
      <h3 className="shared__day-title">{label}</h3>
      {day.date && <p className="shared__meta">{currentFormatters().formatDateRange(day.date, null)}</p>}
      {trip.origin && i === 0 && <p className="shared__meta">{t('origin.start', { place: trip.origin.name })}</p>}
      {day.lodging && <p className="shared__meta">{t('sleepsAt', { name: day.lodging.name })}</p>}
      {day.stops.length === 0 ? (
        <p className="shared__meta">{t('noStops')}</p>
      ) : (
        <ol className="shared__stops">
          {day.stops.map((stop) => {
            const leg = legFrom.get(stop.id)
            const time = stopTime(stop.planned_arrival)
            return (
              <li key={stop.id} className="shared__stop">
                <span className="shared__stop-name">{stop.place.name}</span>
                <span className="shared__meta">
                  {[STOP_KIND_LABEL[stop.kind as StopKind] ?? stop.kind, time, stop.duration_minutes ? t('minutes', { count: stop.duration_minutes }) : null]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                {leg && (
                  <span className="shared__leg">
                    {t('toNext', { distance: formatDistance(leg.distance_m), duration: formatDuration(leg.duration_s) })}
                  </span>
                )}
              </li>
            )
          })}
        </ol>
      )}
      {trip.origin && i === days.length - 1 && <p className="shared__meta">{t('origin.end', { place: trip.origin.name })}</p>}
    </section>
  )
  }

  return (
    <section className="shared">
      <LazyTripMap markers={map.markers} routes={map.routes} fitBbox={destinationFit(trip.destination ?? trip.origin ?? null, trip.travel_style === 'city_trip')} />
      <div className="shared__header">
        <h1 className="shared__title">{trip.title}</h1>
        {meta && <p className="shared__meta">{meta}</p>}
        <div className="shared__actions">
          <button type="button" className="sheet__button" disabled={checking} onClick={() => void startAction(() => setCopyOpen(true))}>
            {t('copy.title')}
          </button>
          <button
            type="button"
            className="sheet__button sheet__button--quiet"
            disabled={checking}
            onClick={() => void startAction(() => setTemplateOpen(true))}
          >
            {t('templates:save.title')}
          </button>
        </div>
      </div>
      <div className="shared__days">
        {groupByStay(days, query.data.stays ?? []).map((group) => {
          const content = dayItems(group.entries).map((item) =>
            item.kind === 'day' ? (
              renderDay(item.entry)
            ) : (
              <FreeDays key={`free-${item.entries[0].day.position}`} entries={item.entries} renderDay={renderDay} />
            ),
          )
          if (!group.stay) return content
          const first = group.entries[0].day.date ?? null
          const last = group.entries.at(-1)!.day.date ?? null
          const range = first ? currentFormatters().formatDateRange(first, last) : null
          return (
            <section key={`stay-${group.entries[0].day.position}`} role="group" aria-label={group.stay.place.name} className="shared__stay">
              <header className="shared__stay-header">
                <h2 className="shared__stay-title">{group.stay.place.name}</h2>
                <p className="shared__meta">{[t('stayNights', { count: group.stay.nights }), range].filter(Boolean).join(' · ')}</p>
              </header>
              {content}
            </section>
          )
        })}
      </div>
      {templateOpen && <SaveTemplateSheet token={token} tripTitle={trip.title} onClose={() => setTemplateOpen(false)} />}
      {copyOpen && <CopyDialog token={token} onClose={() => setCopyOpen(false)} onCopied={onCopied} />}
    </section>
  )
}
