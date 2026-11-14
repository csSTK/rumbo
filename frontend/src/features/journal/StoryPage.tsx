import { Link } from '@tanstack/react-router'
import { Printer } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatDateRange, type Day, type Leg, type Stay } from '../trips/api'
import { useDays, useLegs, useStays, useTrip } from '../trips/hooks'
import { photoUrl } from './api'
import { useDayPhotos, useDayTrack, useJournalEntries } from './hooks'
import { snapshotRoute, type SnapshotInput } from './routeSnapshot'
import { dayDate, dayLines, dayPoints } from './storyData'
import './story.css'
import './story-print.css'

const NO_INPUT: SnapshotInput = { lines: [], points: [] }

/** A static map image, or nothing while it renders or when the map is unavailable. */
function useSnapshot(input: SnapshotInput): string | null {
  const [image, setImage] = useState<string | null>(null)
  const key = JSON.stringify(input)
  useEffect(() => {
    let live = true
    setImage(null)
    if (input.points.length === 0 && input.lines.length === 0) return
    void snapshotRoute(input).then((url) => {
      if (live) setImage(url)
    })
    return () => {
      live = false
    }
    // `key` stands for the input's content (a new array of equal data must not re-render the map).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return image
}

function MapImage({ input, alt }: { input: SnapshotInput; alt: string }) {
  const image = useSnapshot(input)
  if (!image) return null
  return <img className="story__map" src={image} alt={alt} />
}

/** One day of the story; renders nothing when the day has no stops, text, photos or track. */
function DaySection({ tripId, day, number, date, stay, legs }: { tripId: string; day: Day; number: number; date: string | null; stay: Stay | undefined; legs: Leg[] }) {
  const { t } = useTranslation('journal')
  const entries = useJournalEntries(day.id)
  const photos = useDayPhotos(tripId, day.id).data ?? []
  const trackQuery = useDayTrack(tripId, day.id)
  const track = trackQuery.data ?? null
  const texts = (entries ?? []).map((e) => e.text.trim()).filter((text) => text !== '')
  const stops = [...day.stops].sort((a, b) => a.position - b.position)
  // No map until the track query settled: otherwise the planned legs are drawn first and then redrawn.
  const input = useMemo<SnapshotInput>(
    () => (trackQuery.isPending ? NO_INPUT : { lines: dayLines(day, legs, track), points: dayPoints(day) }),
    [day, legs, track, trackQuery.isPending],
  )

  if (stops.length === 0 && texts.length === 0 && photos.length === 0 && !track) return null
  const when = date ? formatDateRange(date, null) : null
  return (
    <section className="story__day" aria-labelledby={`story-day-${day.id}`}>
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
      {photos.length > 0 && (
        <div className="story__photos">
          {photos.map((p, i) => (
            <figure className="story__photo" key={p.id}>
              <img src={photoUrl(tripId, p.id)} alt={p.caption ?? t('photos.alt', { n: i + 1 })} />
              {p.caption && <figcaption>{p.caption}</figcaption>}
            </figure>
          ))}
        </div>
      )}
    </section>
  )
}

/** The trip as a printable story: cover with overview map, then one section per day with something to show. */
export function StoryPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation('journal')
  const trip = useTrip(tripId)
  const days = useDays(tripId)
  const stays = useStays(tripId)
  const legs = useLegs(tripId)

  const ordered = useMemo(() => [...(days ?? [])].sort((a, b) => a.position - b.position), [days])
  const overview = useMemo<SnapshotInput>(
    () => ({
      lines: ordered.flatMap((d) => dayLines(d, legs ?? [], null)),
      points: ordered.flatMap(dayPoints),
    }),
    [ordered, legs],
  )

  if (trip.missing) return <p className="story__status" role="alert">{t('story.notFound')}</p>
  if (!trip.data || days === undefined) return <p className="story__status" role="status">{t('story.loading')}</p>

  const data = trip.data
  const range = formatDateRange(data.start_date, data.end_date)
  return (
    <article className="story">
      <div className="story__toolbar">
        <Link to="/trips/$tripId" params={{ tripId }} className="story__back">
          {t('story.back')}
        </Link>
        <button type="button" className="story__print" onClick={() => window.print()}>
          <Printer aria-hidden="true" size={18} />
          {t('story.print')}
        </button>
      </div>
      <header className="story__cover">
        <h1 className="story__title">{data.title}</h1>
        {range && <p className="story__dates">{range}</p>}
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
    </article>
  )
}
