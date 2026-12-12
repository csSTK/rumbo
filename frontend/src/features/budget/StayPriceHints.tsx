import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { percentOfHome, priceTier, tierSymbol } from '../../shared/priceLevel/priceLevel'
import { useFormatters } from '../../shared/i18n'
import { stayCountry } from '../essentials/tripCountries'
import { meQuery } from '../auth/api'
import { useStays } from '../trips/hooks'

/** Per stay: the price tier of its country and, with a home country set, how its prices compare to home. Local data only. */
export function StayPriceHints({ tripId }: { tripId: string }) {
  const { t } = useTranslation('budget')
  const { t: tt } = useTranslation(['trips', 'day'])
  const { formatNumber } = useFormatters()
  const stays = useStays(tripId)
  const me = useQuery(meQuery).data
  const home = me?.home_country ?? null
  if (!stays || stays.length === 0) return null
  return (
    <section className="budget__prices" aria-labelledby="budget-prices-title">
      <h2 id="budget-prices-title" className="budget__group-title">
        {t('priceHints.title')}
      </h2>
      <ul className="budget__list">
        {stays.map((s) => {
          const country = stayCountry(s.place)
          const tier = priceTier(country)
          const symbol = tierSymbol(tier)
          const percent = home ? percentOfHome(country, home) : null
          return (
            <li key={s.id} className="budget__card">
              <span className="budget__name">{s.place.name}</span>
              {symbol && tier && (
                <span className="budget__chip" role="img" aria-label={tt('trips:priceLevel.label', { n: tier })}>
                  {symbol}
                </span>
              )}
              <span className="budget__meta">{tt('day:stay.nights', { count: s.nights })}</span>
              {percent !== null && <span className="budget__meta">{t('priceHints.percentOfHome', { percent: formatNumber(percent) })}</span>}
              {!symbol && <span className="budget__meta">{t('priceHints.noData')}</span>}
            </li>
          )
        })}
      </ul>
      {me && !home && (
        <p className="budget__hint">
          <Link to="/settings">{t('priceHints.setHome')}</Link>
        </p>
      )}
    </section>
  )
}
