import { Link, useNavigate, useRouter } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import { BackChevron } from '../../shared/ui/BackControl'
import type { VisitedPlace, VisitedStats } from './api'
import { filterByYear, type YearFilter } from './filter'
import { useVisited } from './useVisited'
import VisitedMap from './VisitedMap'
import './visited.css'

/** The visit to open for a place: its latest day (within the picked year, if any). */
export function visitToOpen(place: VisitedPlace, year: YearFilter) {
  const visits = year === 'all' ? place.visits : place.visits.filter((v) => v.date.startsWith(`${year}-`))
  return [...(visits.length > 0 ? visits : place.visits)].sort((a, b) => b.date.localeCompare(a.date))[0] ?? null
}

/**
 * The leading back control: browser back to the page that opened this one (Settings or Home), or Home
 * when this page is the first entry of the tab (a link opened from outside, or a fresh load).
 */
function BackToPrevious() {
  const { t } = useTranslation('ui')
  const router = useRouter()
  return (
    <Link
      to="/"
      className="back-control back-control--page"
      onClick={(event) => {
        if (!router.history.canGoBack()) return
        event.preventDefault()
        router.history.back()
      }}
    >
      <BackChevron />
      <span>{t('back')}</span>
    </Link>
  )
}

/** Try again: disabled and busy while the refetch runs, so a tap visibly does something and a second tap waits. */
function RetryButton({ onRetry }: { onRetry: () => Promise<unknown> }) {
  const { t } = useTranslation('visited')
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      className="visited__button"
      disabled={busy}
      aria-busy={busy}
      onClick={() => {
        setBusy(true)
        void onRetry().finally(() => setBusy(false))
      }}
    >
      {t('retry')}
    </button>
  )
}

/** Where I've been: stats, year chips, the world map and my trips per country. */
export function VisitedPage() {
  const { t, i18n } = useTranslation('visited')
  const { formatNumber, formatDate, formatDateRange, formatDateTime } = useFormatters()
  const navigate = useNavigate()
  const { payload, fetchedAt, stale, offline, isPending, refetch } = useVisited()
  const [pickedYear, setPickedYear] = useState<YearFilter>('all')
  const year = payload && pickedYear !== 'all' && !payload.years.includes(pickedYear) ? 'all' : pickedYear
  const view = useMemo(() => (payload ? filterByYear(payload, year) : null), [payload, year])
  const regionNames = useMemo(() => {
    try {
      return new Intl.DisplayNames(i18n.language, { type: 'region' })
    } catch {
      return null
    }
  }, [i18n.language])
  const countryName = (code: string) => {
    try {
      return regionNames?.of(code) ?? code
    } catch {
      return code
    }
  }
  const codes = useMemo(() => view?.countries.map((c) => c.code) ?? [], [view])

  const header = (
    <>
      <BackToPrevious />
      <h1 className="visited__title">{t('title')}</h1>
    </>
  )

  if (isPending) {
    return (
      <section className="visited" aria-busy="true">
        {header}
      </section>
    )
  }
  if (!payload || !view) {
    return (
      <section className="visited">
        {header}
        {offline ? (
          <p role="status" className="visited__note">
            {t('offline')}
          </p>
        ) : (
          <div className="visited__empty">
            <p role="alert" className="visited__note">
              {t('loadError')}
            </p>
            <RetryButton onRetry={refetch} />
          </div>
        )}
      </section>
    )
  }

  const empty = payload.stats.trips === 0 && payload.places.length === 0 && payload.countries.length === 0
  const stats = view.stats
  const km = (value: number) => t('stats.km', { value: formatNumber(Math.round(value)) })
  const tripRef = (ref: VisitedStats['first_trip']) =>
    ref ? t('stats.tripOn', { name: ref.name, date: formatDate(ref.date) }) : '–'
  const figures: Array<{ key: string; label: string; value: string }> = [
    { key: 'countries', label: t('stats.countries'), value: formatNumber(stats.countries) },
    { key: 'places', label: t('stats.places'), value: formatNumber(stats.places) },
    { key: 'trips', label: t('stats.trips'), value: formatNumber(stats.trips) },
    { key: 'nights', label: t('stats.nights'), value: formatNumber(stats.nights) },
    { key: 'kmDriven', label: t('stats.kmDriven'), value: km(stats.km_driven) },
    { key: 'kmOther', label: t('stats.kmOther'), value: km(stats.km_other) },
  ]

  function openPlace(place: VisitedPlace) {
    const visit = visitToOpen(place, year)
    if (!visit) return
    void navigate({ to: '/trips/$tripId', params: { tripId: visit.trip_id }, search: { day: visit.day_id } })
  }

  return (
    <section className="visited">
      {header}

      {stale && (
        <div className="visited__stale">
          <p role="status" className="visited__note">
            {t('stale', { date: fetchedAt ? formatDateTime(fetchedAt) : '–' })}
          </p>
          <RetryButton onRetry={refetch} />
        </div>
      )}

      {empty ? (
        <div className="visited__empty">
          <h2 className="visited__heading">{t('emptyTitle')}</h2>
          <p className="visited__note">{t('emptyText')}</p>
          <Link to="/" className="visited__button">
            {t('planTrip')}
          </Link>
        </div>
      ) : (
        <>
          {payload.years.length > 0 && (
            <div role="group" aria-label={t('yearsLabel')} className="visited__years">
              {(['all', ...payload.years] as YearFilter[]).map((value) => (
                <button
                  key={value}
                  type="button"
                  className="visited__chip"
                  aria-pressed={year === value}
                  onClick={() => setPickedYear(value)}
                >
                  {value === 'all' ? t('allYears') : String(value)}
                </button>
              ))}
            </div>
          )}

          <section className="visited__summary" aria-labelledby="visited-summary-title">
            <h2 id="visited-summary-title" className="visually-hidden">
              {t('stats.label')}
            </h2>
            <dl className="visited__stats">
              {figures.map((f) => (
                <div key={f.key} className="visited__stat">
                  <dt className="visited__stat-label">{f.label}</dt>
                  <dd className="visited__stat-value">{f.value}</dd>
                </div>
              ))}
              <div className="visited__stat">
                <dt className="visited__stat-label">{t('stats.firstTrip')}</dt>
                <dd className="visited__stat-text">{tripRef(stats.first_trip)}</dd>
              </div>
              <div className="visited__stat">
                <dt className="visited__stat-label">{t('stats.latestTrip')}</dt>
                <dd className="visited__stat-text">{tripRef(stats.latest_trip)}</dd>
              </div>
            </dl>
          </section>

          <div className="visited__map" role="region" aria-label={t('map.label')}>
            <VisitedMap countryCodes={codes} places={view.places} onPlaceSelect={openPlace} />
          </div>

          <section className="visited__countries" aria-labelledby="visited-countries-title">
            <h2 id="visited-countries-title" className="visited__heading">
              {t('countries.title')}
            </h2>
            <ul className="visited__list">
              {view.countries
                .map((c) => ({ code: c.code, name: countryName(c.code) }))
                .sort((a, b) => a.name.localeCompare(b.name, i18n.language))
                .map(({ code, name }) => {
                  const trips = view.trips.filter((trip) => trip.countries.includes(code))
                  return (
                    <li key={code} className="visited__country">
                      <div className="visited__country-head">
                        <h3 className="visited__country-name">{name}</h3>
                        <span className="visited__count">{t('countries.tripCount', { count: trips.length })}</span>
                      </div>
                      <ul className="visited__trips">
                        {trips.map((trip) => (
                          <li key={trip.id}>
                            <Link to="/trips/$tripId" params={{ tripId: trip.id }} className="visited__trip">
                              <span className="visited__trip-name">{trip.name}</span>
                              <span className="visited__trip-dates">{formatDateRange(trip.first_date, trip.last_date)}</span>
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </li>
                  )
                })}
            </ul>
          </section>
        </>
      )}
    </section>
  )
}
