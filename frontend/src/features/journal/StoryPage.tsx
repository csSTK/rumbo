import { Link } from '@tanstack/react-router'
import { Printer } from 'lucide-react'
import { useQueries, type QueryObserverResult } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatDateRange, type Day, type Leg, type Stay } from '../trips/api'
import { useDays, useLegs, useStays, useTrip } from '../trips/hooks'
import { fetchPhotos, photosKey, photoUrl, type JournalPhoto } from './api'
import { useDayPhotos, useDayTrack, useDayTracks, useJournalEntries } from './hooks'
import { layoutDay, orientationOf, type BookPage } from './photobookLayout'
import { snapshotRoute, type SnapshotInput } from './routeSnapshot'
import { dayDate, dayLines, dayPoints } from './storyData'
import { isNative } from '../../shared/native/platform'
import './story.css'
import printCss from './story-print.css?inline'
import { NotificationBell } from '../notifications/NotificationBell'
import { useDesktopLayout } from '../../shared/styles/layout'

/** A day's text counts as long past this many characters (each stop counts as `STOP_WEIGHT` of them). */
const LONG_TEXT = 600
const STOP_WEIGHT = 60

const NO_INPUT: SnapshotInput = { lines: [], points: [] }

/** Pieces of the story that are still loading (maps, images, queries); Save as PDF waits for all of them. */
const PendingContext = createContext<(key: string, pending: boolean) => void>(() => undefined)

function useReportPending(pending: boolean) {
  const key = useId()
  const report = useContext(PendingContext)
  useLayoutEffect(() => {
    report(key, pending)
    return () => report(key, false)
  }, [key, pending, report])
}

/** A static map image, or nothing while it renders or when the map is unavailable. `pending` until it settled. */
function useSnapshot(input: SnapshotInput): { image: string | null; pending: boolean } {
  const [result, setResult] = useState<{ key: string; image: string | null } | null>(null)
  const key = JSON.stringify(input)
  const wanted = input.points.length > 0 || input.lines.length > 0
  useEffect(() => {
    if (!wanted) return
    const abort = new AbortController()
    void snapshotRoute(input, abort.signal).then((url) => {
      if (!abort.signal.aborted) setResult({ key, image: url })
    })
    return () => abort.abort()
    // `key` stands for the input's content (a new array of equal data must not re-render the map).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const settled = result?.key === key
  return { image: settled && wanted ? result.image : null, pending: wanted && !settled }
}

/** Which maps of the story are on the page; the credit line shows while at least one is. */
const MapShownContext = createContext<(key: string, shown: boolean) => void>(() => undefined)

function MapImage({ input, alt }: { input: SnapshotInput; alt: string }) {
  const { image, pending } = useSnapshot(input)
  useReportPending(pending)
  const key = useId()
  const reportShown = useContext(MapShownContext)
  const shown = image !== null
  useLayoutEffect(() => {
    reportShown(key, shown)
    return () => reportShown(key, false)
  }, [key, shown, reportShown])
  if (!image) return null
  return <img className="story__map" src={image} alt={alt} />
}

/** An image that tells the story it is still loading until it loaded or failed. */
function StoryImage({ src, alt, className }: { src: string; alt: string; className?: string }) {
  const [settledSrc, setSettledSrc] = useState<string | null>(null)
  useReportPending(settledSrc !== src)
  return <img className={className} src={src} alt={alt} onLoad={() => setSettledSrc(src)} onError={() => setSettledSrc(src)} />
}

/** The page's photos in their computed slots; every slot is a crop container. */
function PagePhotos({ tripId, page }: { tripId: string; page: BookPage }) {
  const { t } = useTranslation('journal')
  return (
    <div className="story__slots">
      {page.slots.map((slot, i) => (
        <figure className={`story__slot story__slot--${slot.fit}`} key={slot.photoId}>
          <StoryImage
            className="story__slot-img"
            src={photoUrl(tripId, slot.photoId)}
            alt={slot.caption ?? t('photos.alt', { n: i + 1 })}
          />
          {slot.caption && <figcaption>{slot.caption}</figcaption>}
        </figure>
      ))}
    </div>
  )
}

/** One day of the story, as photobook pages; renders nothing when the day has no stops, text, photos or track. */
function DaySection({ tripId, day, number, date, stay, legs }: { tripId: string; day: Day; number: number; date: string | null; stay: Stay | undefined; legs: Leg[] }) {
  const { t } = useTranslation('journal')
  const entries = useJournalEntries(day.id)
  const photosQuery = useDayPhotos(tripId, day.id)
  const photos = useMemo(() => photosQuery.data ?? [], [photosQuery.data])
  const trackQuery = useDayTrack(tripId, day.id)
  const track = trackQuery.data ?? null
  const texts = (entries ?? []).map((e) => e.text.trim()).filter((text) => text !== '')
  const stops = [...day.stops].sort((a, b) => a.position - b.position)
  // A long text block (notes, many stops) gets a sheet of its own, so the photos keep their room.
  const longText = texts.join('').length + stops.length * STOP_WEIGHT > LONG_TEXT
  const pages = useMemo(() => {
    const laid = layoutDay(photos)
    if (!longText || laid[0].slots.length === 0) return laid
    return [{ layout: 'text' as const, direction: null, showText: true, slots: [] }, ...laid.map((p) => ({ ...p, showText: false }))]
  }, [photos, longText])
  // No map until the track query settled: otherwise the planned legs are drawn first and then redrawn.
  const input = useMemo<SnapshotInput>(
    () => (trackQuery.isPending ? NO_INPUT : { lines: dayLines(day, legs, track), points: dayPoints(day) }),
    [day, legs, track, trackQuery.isPending],
  )
  // A query that already failed an attempt (offline, server down) no longer holds printing back.
  useReportPending((photosQuery.isLoading && photosQuery.failureCount === 0) || (trackQuery.isLoading && trackQuery.failureCount === 0))

  if (stops.length === 0 && texts.length === 0 && photos.length === 0 && !track) return null
  const when = date ? formatDateRange(date, null) : null
  return (
    <section className="story__day" aria-labelledby={`story-day-${day.id}`}>
      {pages.map((page, index) => (
        <div
          className="story__page"
          key={index}
          data-layout={page.layout}
          data-direction={page.direction ?? undefined}
        >
          {page.showText && (
            <div className="story__intro">
              <h2 className="story__day-title" id={`story-day-${day.id}`}>
                {day.title ? t('story.dayTitled', { n: number, title: day.title }) : t('story.day', { n: number })}
              </h2>
              {(when || stay) && (
                <p className="story__meta">
                  {[when, stay ? t('story.stay', { name: stay.place.name }) : null].filter(Boolean).join(' · ')}
                </p>
              )}
              <MapImage input={input} alt={t('story.dayMapAlt', { n: number })} />
              {stops.length > 0 && (
                <ol className="story__stops" aria-label={t('story.stops')}>
                  {stops.map((s) => (
                    <li key={s.id}>{s.place.name}</li>
                  ))}
                </ol>
              )}
              {texts.map((text, i) => (
                <p className="story__text" key={i}>
                  {text}
                </p>
              ))}
            </div>
          )}
          {page.slots.length > 0 && <PagePhotos tripId={tripId} page={page} />}
        </div>
      ))}
    </section>
  )
}

/**
 * The print rules (A4 @page, hidden app chrome) are a global stylesheet, so they exist only while the story is
 * open: a style element added on mount and removed on unmount keeps every other page on the browser defaults.
 */
function useStoryPrintRules() {
  useLayoutEffect(() => {
    const style = document.createElement('style')
    style.dataset.storyPrint = ''
    style.textContent = printCss
    document.head.appendChild(style)
    return () => style.remove()
  }, [])
}

/** The first landscape photo of the trip in story order (the cover's hero). A module-level `combine` keeps its identity stable across renders. */
function heroOf(results: QueryObserverResult<JournalPhoto[], Error>[]): JournalPhoto | undefined {
  const all = results.flatMap((q) => {
    const photos = q.data
    return photos ? layoutDay(photos).flatMap((p) => p.slots.map((s) => photos.find((photo) => photo.id === s.photoId))) : []
  })
  return all.find((p) => p !== undefined && orientationOf(p) === 'landscape')
}

/** The trip as a printable photobook: cover (title, dates, hero photo, overview map), then pages per day with something to show. */
export function StoryPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation('journal')
  const desktop = useDesktopLayout()
  useStoryPrintRules()
  const trip = useTrip(tripId)
  const days = useDays(tripId)
  const stays = useStays(tripId)
  const legs = useLegs(tripId)
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const report = useCallback((key: string, isPending: boolean) => {
    setPending((prev) => {
      if (prev.has(key) === isPending) return prev
      const next = new Set(prev)
      if (isPending) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  const [mapsShown, setMapsShown] = useState<ReadonlySet<string>>(() => new Set())
  const reportShown = useCallback((key: string, shown: boolean) => {
    setMapsShown((prev) => {
      if (prev.has(key) === shown) return prev
      const next = new Set(prev)
      if (shown) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  const ordered = useMemo(() => [...(days ?? [])].sort((a, b) => a.position - b.position), [days])
  // Same query keys as the day sections, so the tracks are fetched once (and only for days that have one); the cover waits for them like the day maps.
  const dayIds = useMemo(() => ordered.map((d) => d.id), [ordered])
  const dayTracks = useDayTracks(tripId, dayIds)
  const tracksPending = dayTracks.isPending
  // The hook result is a new object each render: key the memo on the track ids so the overview input (an effect dependency of the snapshot) stays stable.
  const tracksKey = dayTracks.data.map((t) => t?.id ?? '').join()
  // The legs are a local-store read like the days, so waiting for them cannot hang on the network; the cover is drawn once days, legs and tracks are in.
  const legsPending = legs === undefined
  const overview = useMemo<SnapshotInput>(
    () =>
      tracksPending || legsPending
        ? NO_INPUT
        : {
            lines: ordered.flatMap((d, i) => dayLines(d, legs ?? [], dayTracks.data[i] ?? null)),
            points: ordered.flatMap(dayPoints),
          },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ordered, legs, legsPending, tracksKey, tracksPending],
  )
  // The cover's hero, derived inside `combine` so it is only recomputed when a day's photos change (the results array is new on every render).
  const hero = useQueries({
    queries: ordered.map((d) => ({ queryKey: photosKey(tripId, d.id), queryFn: () => fetchPhotos(tripId, d.id) })),
    combine: heroOf,
  })

  if (trip.missing) return <p className="story__status" role="alert">{t('story.notFound')}</p>
  if (!trip.data || days === undefined) return <p className="story__status" role="status">{t('story.loading')}</p>

  const data = trip.data
  const range = formatDateRange(data.start_date, data.end_date)
  const preparing = pending.size > 0
  return (
    <PendingContext.Provider value={report}>
      <MapShownContext.Provider value={reportShown}>
      <article className="story">
        <div className="story__toolbar">
          <Link to="/trips/$tripId" params={{ tripId }} className="story__back">
            {t('story.back')}
          </Link>
          <div className="story__actions">
            {!desktop && <NotificationBell inline />}
            {isNative() ? (
              // The app's WebView cannot print: the story is printed from a browser.
              <p className="story__print-hint">{t('story.printNative')}</p>
            ) : (
              <button type="button" className="story__print" disabled={preparing} aria-busy={preparing} onClick={() => window.print()}>
                <Printer aria-hidden="true" size={18} />
                {preparing ? t('story.preparing') : t('story.print')}
              </button>
            )}
          </div>
        </div>
        <header className="story__page story__cover" data-layout="cover">
          <div className="story__intro">
            <h1 className="story__title">{data.title}</h1>
            {range && <p className="story__dates">{range}</p>}
          </div>
          {hero && <StoryImage className="story__hero" src={photoUrl(tripId, hero.id)} alt={t('story.coverAlt')} />}
          <MapImage input={overview} alt={t('story.overviewAlt')} />
        </header>
        {ordered.map((day, index) => (
          <DaySection
            key={day.id}
            tripId={tripId}
            day={day}
            number={index + 1}
            date={dayDate(data.start_date, index)}
            stay={(stays ?? []).find((s) => s.id === day.stay_id)}
            legs={legs ?? []}
          />
        ))}
        {mapsShown.size > 0 && <p className="story__credit">{t('story.mapCredit')}</p>}
      </article>
      </MapShownContext.Provider>
    </PendingContext.Provider>
  )
}
