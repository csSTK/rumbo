import { Link } from '@tanstack/react-router'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { NewTabHint } from '../../shared/ui/NewTabHint'
import { useDesktopLayout } from '../../shared/styles/layout'
import { priceDataInfo } from '../../shared/priceLevel/priceLevel'
import { TabBar } from '../trips/TabBar'
import { useDays, useStays } from '../trips/hooks'
import { EssentialsCard } from './EssentialsCard'
import { tripCountries } from './tripCountries'
import './essentials.css'
import { TripBackBar } from '../trips/TripBackBar'

/** The countries of a trip with their basics, in trip order. Read from the local store, so it works offline for every role. */
export function EssentialsPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation('essentials')
  const desktop = useDesktopLayout()
  const days = useDays(tripId)
  const stays = useStays(tripId)

  // The local-store readers return live (not soft-deleted) days, stays and stops only, as tripCountries expects.
  const countries = useMemo(() => {
    if (!days || !stays) return undefined
    const places = [...stays.map((s) => s.place), ...days.flatMap((d) => d.stops.map((s) => s.place))].map((p) => ({
      id: p.id,
      country_code: p.country_code,
    }))
    const stops = days.flatMap((d) => d.stops.map((s) => ({ day_id: d.id, place_id: s.place_id, position: s.position })))
    return tripCountries(days, stays, stops, places)
  }, [days, stays])

  const info = priceDataInfo()
  const years = info.years ? (info.years.from === info.years.to ? `${info.years.from}` : `${info.years.from}–${info.years.to}`) : ''

  return (
    <section className="essentials" data-bar={desktop ? undefined : 'true'} data-layout={desktop ? 'desktop' : 'phone'}>
      {!desktop && (
        <TripBackBar>
          <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="essentials__back">
            {t('back')}
          </Link>
        </TripBackBar>
      )}
      <h1 className="essentials__title">{t('title')}</h1>
      {countries === undefined && (
        <p role="status" className="essentials__empty">
          {t('loading')}
        </p>
      )}
      {countries?.length === 0 && <p className="essentials__empty">{t('empty')}</p>}
      {countries && countries.length > 0 && (
        <ul className="essentials__list">
          {countries.map((code) => (
            <li key={code}>
              <EssentialsCard code={code} />
            </li>
          ))}
        </ul>
      )}
      <footer className="essentials__footer">
        <p className="essentials__footer-text">
          {t('footer.priceData', { attribution: info.attribution, indicator: info.indicator, years })}
        </p>
        <a href={info.sourceUrl} target="_blank" rel="noopener noreferrer">
          {t('footer.source')}
          <NewTabHint />
        </a>
        <p className="essentials__footer-text">{t('footer.guide')}</p>
      </footer>
      <TabBar tripId={tripId} active={null} />
    </section>
  )
}
