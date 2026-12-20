import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDesktopLayout } from '../../shared/styles/layout'
import { formatDailyBudget, formatDateRange, STYLE_LABEL, type Trip } from '../trips/api'
import { useDays } from '../trips/hooks'
import { RoutePreview } from '../trips/RoutePreview'
import { countdown, countdownLabel, groupTrips, localIsoDate } from './nextUp'
import './home.css'

interface HomePageProps {
  /** Trips from the local store; undefined until the first load. */
  trips: Trip[] | undefined
  displayName: string | null
  onPlanTrip: () => void
  /** Override for tests; defaults to the local calendar date. */
  today?: string
}

/** The start screen: greeting, headline, Next up, Later, Past trips and the primary action. */
export function HomePage({ trips, displayName, onPlanTrip, today }: HomePageProps) {
  const { t } = useTranslation('home')
  const desktop = useDesktopLayout()
  const [showPast, setShowPast] = useState(false)
  const groups = trips ? groupTrips(trips, today ?? localIsoDate(new Date())) : null
  const name = displayName?.trim()

  // One button, placed by layout: inline in the headline column on desktop; on phones it is fixed at
  // the bottom of the screen, so it comes last in the DOM and the tab order follows what is seen.
  const planButton = (
    <button type="button" className="home__plan" onClick={onPlanTrip}>
      {t('plan')}
    </button>
  )

  return (
    <section className="home" data-layout={desktop ? 'desktop' : 'phone'}>
      <div className="home__lead">
        <p className="home__greeting">{name ? t('greeting', { name }) : t('greetingAnonymous')}</p>
        <h1 className="home__title">{t('title')}</h1>
        <p className="home__subline">{t('subline')}</p>
        {desktop && planButton}
        <Link to="/templates" className="home__templates">
          {t('myTemplates')}
        </Link>
        <Link to="/visited" className="home__templates">
          {t('visited:title')}
        </Link>
      </div>

      {!groups && <div aria-busy="true" />}

      {groups && !groups.next && groups.later.length === 0 && groups.past.length === 0 && (
        <div className="home__empty">
          <h2 className="home__empty-title">{t('emptyTitle')}</h2>
          <p className="home__empty-text">{t('emptyText')}</p>
        </div>
      )}

      {groups?.next && (
        <section className="home__next" aria-labelledby="home-next-title">
          <h2 id="home-next-title" className="home__section-title">
            {t('nextUp')}
          </h2>
          <NextUpCard trip={groups.next} today={today ?? localIsoDate(new Date())} />
        </section>
      )}

      {groups && groups.later.length > 0 && (
        <section className="home__later" aria-labelledby="home-later-title">
          <h2 id="home-later-title" className="home__section-title">
            {t('later')}
          </h2>
          <ul className="home__list">
            {groups.later.map((trip) => (
              <li key={trip.id}>
                <TripCard trip={trip} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {groups && groups.past.length > 0 && (
        <section className="home__past">
          <button
            type="button"
            className="home__past-toggle"
            aria-expanded={showPast}
            aria-controls="home-past-list"
            onClick={() => setShowPast((v) => !v)}
          >
            <span>{t('past')}</span>
            <span className="home__past-count">{groups.past.length}</span>
          </button>
          {showPast && (
            <ul id="home-past-list" className="home__list">
              {groups.past.map((trip) => (
                <li key={trip.id}>
                  <TripCard trip={trip} />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {!desktop && planButton}
    </section>
  )
}

function NextUpCard({ trip, today }: { trip: Trip; today: string }) {
  const { t } = useTranslation('home')
  const days = useDays(trip.id)
  const stops = days?.reduce((n, d) => n + d.stops.length, 0)
  const count = countdown(trip, today)
  const dates = formatDateRange(trip.start_date, trip.end_date)
  const budget = formatDailyBudget(trip.daily_budget_minor, trip.daily_budget_currency)
  return (
    <Link to="/trips/$tripId" params={{ tripId: trip.id }} className="home-next">
      <RoutePreview tripId={trip.id} />
      <span className="home-next__title">{trip.title}</span>
      {dates && <span className="home-next__meta">{dates}</span>}
      <span className="home-next__row">
        <span className="home-next__chips">
          <span className="trip-card__chip">{STYLE_LABEL[trip.travel_style]}</span>
          {stops !== undefined && (
            <span className="trip-card__chip">{t('stops', { count: stops })}</span>
          )}
          {budget && <span className="trip-card__chip">{budget}</span>}
        </span>
        {count && <span className="home-next__countdown">{countdownLabel(count, t)}</span>}
      </span>
    </Link>
  )
}

function TripCard({ trip }: { trip: Trip }) {
  useTranslation()
  const dates = formatDateRange(trip.start_date, trip.end_date)
  const budget = formatDailyBudget(trip.daily_budget_minor, trip.daily_budget_currency)
  return (
    <Link to="/trips/$tripId" params={{ tripId: trip.id }} className="trip-card">
      <span className="trip-card__title">{trip.title}</span>
      {dates && <span className="trip-card__meta">{dates}</span>}
      <span className="trip-card__chips">
        <span className="trip-card__chip">{STYLE_LABEL[trip.travel_style]}</span>
        {budget && <span className="trip-card__chip">{budget}</span>}
      </span>
    </Link>
  )
}
