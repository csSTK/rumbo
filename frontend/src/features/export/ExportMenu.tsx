import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { Download } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { i18n } from '../../shared/i18n'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { db } from '../../shared/offline/db'
import type { Booking } from '../bookings/api'
import { readBookings } from '../bookings/local'
import type { Day, Lodging, PlaceBrief, Stay, Trip } from '../trips/api'
import { readDays, readLegs, readLodgings, readOriginLegs, readStays, readTrip } from '../trips/local'
import { CalendarFeedSheet } from './CalendarFeedSheet'
import { buildGpx } from './gpx'
import { buildIcs, hasCalendarEvents } from './ics'
import './export.css'

/** The browser needs the object URL alive for the click; a short delay keeps Safari happy. */
const REVOKE_DELAY_MS = 1000

type ExportKind = 'gpxTrip' | 'gpxDay' | 'ics'

/** Saves text as a file through a Blob and an object URL; the URL is revoked after the download starts. */
function download(name: string, mime: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS)
}

// eslint-disable-next-line no-control-regex
const UNSAFE_FILE_CHARS = /[\\/:*?"<>|\u0000-\u001f]+/g

/** Windows device names: reserved in every folder and with any extension, so a file with that stem cannot be saved. */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const STEM_MAX = 80

/**
 * A file-name stem from the trip title: no path or control characters, dashes between words, no leading or
 * trailing dots or dashes, at most 80 characters, and never a Windows device name (prefixed with an underscore).
 */
function fileStem(title: string): string {
  const base = title
    .replace(UNSAFE_FILE_CHARS, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  const stem = Array.from(base).slice(0, STEM_MAX).join('').replace(/[-.]+$/, '')
  if (!stem) return i18n.t('export:gpx.tripFallback')
  if (!WINDOWS_DEVICE_NAME.test(stem.split('.')[0])) return stem
  return Array.from(`_${stem}`).slice(0, STEM_MAX).join('').replace(/[-.]+$/, '')
}

/** Street addresses of the lodgings' places from the local store (db.places), for their events' LOCATION. */
async function lodgingAddresses(lodgings: Lodging[]): Promise<Map<string, string>> {
  const ids = [...new Set(lodgings.map((l) => l.place.id))]
  const rows = await db.places.bulkGet(ids)
  const addresses = new Map<string, string>()
  rows.forEach((r, i) => {
    const address = (r?.address as string | null | undefined)?.trim()
    if (r && !r.deleted_at && address) addresses.set(ids[i], address)
  })
  return addresses
}

/**
 * Booking places (LOCATION, time zone) by place id: the stops, stays, lodgings and the trip's origin and
 * destination, plus any place a booking points to that the local store holds.
 */
async function placesOf(trip: Trip, days: Day[], stays: Stay[], lodgings: Lodging[], bookings: Booking[]): Promise<Map<string, PlaceBrief>> {
  const places = new Map<string, PlaceBrief>()
  for (const d of days) for (const s of d.stops) places.set(s.place.id, s.place)
  for (const s of stays) places.set(s.place.id, s.place)
  for (const l of lodgings) places.set(l.place.id, l.place)
  for (const p of [trip.origin, trip.destination]) if (p) places.set(p.id, p)
  const missing = new Set<string>()
  for (const b of bookings) for (const id of [b.start_place_id, b.end_place_id]) if (id && !places.has(id)) missing.add(id)
  const rows = await db.places.bulkGet([...missing])
  for (const r of rows) {
    if (!r || r.deleted_at) continue
    places.set(r.id, {
      id: r.id,
      name: r.name as string,
      longitude: r.longitude as number,
      latitude: r.latitude as number,
      country_code: r.country_code as string,
      timezone: (r.timezone as string | null | undefined) ?? null,
    })
  }
  return places
}

/** Downloads one day as GPX, built from the local store (offline, any role); nothing for an unknown day. */
export async function downloadDayGpx(tripId: string, dayId: string | null): Promise<void> {
  const { trip } = await readTrip(db, tripId)
  if (!trip) return
  const days = (await readDays(db, tripId)).sort((a, b) => a.position - b.position)
  const index = days.findIndex((d) => d.id === dayId)
  if (index < 0) return
  const legs = await readLegs(db, tripId)
  const lodgings = await readLodgings(db, tripId)
  const originLegs = trip.origin ? await readOriginLegs(db, tripId) : []
  const gpx = buildGpx(trip, days, legs, { dayId: days[index].id, lodgings, originLegs })
  download(`${fileStem(trip.title)}-${i18n.t('export:file.day')}-${index + 1}.gpx`, 'application/gpx+xml', gpx)
}

/**
 * Export of the trip from the local store (works offline and for viewers): GPX for the whole trip,
 * GPX for the selected day, and an .ics calendar. Sits in the trip header.
 */
export function ExportMenu({
  tripId,
  selectedDayId,
  compact = false,
  embedded,
}: {
  tripId: string
  selectedDayId: string | null
  /** Phone header: an icon-only 44 px trigger (the text stays its accessible name). */
  compact?: boolean
  /** Inside another menu (the desktop header overflow menu): renders only the items, which call `onDone` after running; the host shows the subscribe sheet (`onSubscribe`) so it outlives the menu. */
  embedded?: { onDone: () => void; onSubscribe: () => void }
}) {
  const { t } = useTranslation('export')
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const hintId = useId()
  const feedHintId = useId()
  const online = useOnlineStatus()
  const [feedOpen, setFeedOpen] = useState(false)
  // What the local store can export right now; null until it has been read (items stay enabled meanwhile).
  const [available, setAvailable] = useState<{ calendar: boolean; day: boolean } | null>(null)

  // Re-read on open so the items follow sync and edits; a stale selected day hides the day item.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const { trip } = await readTrip(db, tripId)
      if (!trip) return
      const days = await readDays(db, tripId)
      const bookings = await readBookings(db, tripId)
      if (cancelled) return
      setAvailable({
        calendar: hasCalendarEvents(trip, days, bookings),
        day: days.some((d) => d.id === selectedDayId),
      })
    })()
    return () => {
      cancelled = true
    }
  }, [tripId, selectedDayId, open])

  // Open: focus the first enabled item. A pointer press outside closes the menu without moving focus.
  useEffect(() => {
    if (!open) return
    panelRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointer)
    return () => document.removeEventListener('pointerdown', onPointer)
  }, [open])

  const close = () => {
    if (embedded) {
      embedded.onDone()
      return
    }
    setOpen(false)
    triggerRef.current?.focus()
  }

  const onRootKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (open && e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  }

  const onPanelKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      setOpen(false)
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const items = Array.from(
      panelRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    )
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    const step = e.key === 'ArrowDown' ? 1 : -1
    items[(at + step + items.length) % items.length]?.focus()
    e.preventDefault()
  }

  function subscribe() {
    if (embedded) {
      embedded.onSubscribe()
      embedded.onDone()
      return
    }
    setOpen(false)
    setFeedOpen(true)
  }

  async function run(kind: ExportKind) {
    close()
    const { trip } = await readTrip(db, tripId)
    if (!trip) return
    const days = (await readDays(db, tripId)).sort((a, b) => a.position - b.position)
    const legs = await readLegs(db, tripId)
    const stays = await readStays(db, tripId)
    const lodgings = await readLodgings(db, tripId)
    const originLegs = trip.origin ? await readOriginLegs(db, tripId) : []
    const base = fileStem(trip.title)

    if (kind === 'ics') {
      const bookings = await readBookings(db, tripId)
      if (!hasCalendarEvents(trip, days, bookings)) return
      const ics = buildIcs(trip, days, bookings, {
        places: await placesOf(trip, days, stays, lodgings, bookings),
        stays,
        lodgings,
        addresses: await lodgingAddresses(lodgings),
      })
      download(`${base}.ics`, 'text/calendar', ics)
      return
    }
    if (kind === 'gpxTrip') {
      download(`${base}.gpx`, 'application/gpx+xml', buildGpx(trip, days, legs, { lodgings, originLegs }))
      return
    }
    await downloadDayGpx(tripId, selectedDayId)
  }

  const items = (
    <>
      <button type="button" role="menuitem" className="export-menu__item" onClick={() => void run('gpxTrip')}>
        {t('items.gpxTrip')}
      </button>
      {selectedDayId && available?.day !== false && (
        <button type="button" role="menuitem" className="export-menu__item" onClick={() => void run('gpxDay')}>
          {t('items.gpxDay')}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className="export-menu__item"
        disabled={available?.calendar === false}
        aria-describedby={available?.calendar === false ? hintId : undefined}
        onClick={() => void run('ics')}
      >
        {t('items.ics')}
      </button>
      <button
        type="button"
        role="menuitem"
        className="export-menu__item"
        disabled={!online}
        aria-describedby={online ? undefined : feedHintId}
        onClick={subscribe}
      >
        {t('items.calendarFeed')}
      </button>
    </>
  )
  const hintNode =
    available?.calendar === false || !online ? (
      <>
        {available?.calendar === false && (
          <p id={hintId} className="export-menu__hint">
            {t('hint.noCalendarEvents')}
          </p>
        )}
        {!online && (
          <p id={feedHintId} className="export-menu__hint">
            {t('hint.calendarFeedOffline')}
          </p>
        )}
      </>
    ) : null

  if (embedded) {
    return (
      <>
        {items}
        {hintNode}
      </>
    )
  }

  return (
    <div
      className={compact ? 'export-menu export-menu--compact' : 'export-menu'}
      ref={rootRef}
      onKeyDown={onRootKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className={compact ? 'export-menu__trigger export-menu__trigger--icon' : 'export-menu__trigger'}
        aria-label={compact ? t('menu.trigger') : undefined}
        title={compact ? t('menu.trigger') : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        {compact ? <Download size={20} strokeWidth={2} aria-hidden="true" /> : t('menu.trigger')}
      </button>
      {open && (
        <div className="export-menu__panel">
          <div
            id={panelId}
            ref={panelRef}
            role="menu"
            aria-label={t('menu.label')}
            className="export-menu__list"
            onKeyDown={onPanelKeyDown}
          >
            {items}
          </div>
          {hintNode}
        </div>
      )}
      {feedOpen && (
        <CalendarFeedSheet
          tripId={tripId}
          onClose={() => {
            setFeedOpen(false)
            triggerRef.current?.focus()
          }}
        />
      )}
    </div>
  )
}
