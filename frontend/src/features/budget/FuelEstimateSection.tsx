import { useTranslation } from 'react-i18next'
import { currentFormatters } from '../../shared/i18n'
import { formatPrice } from '../bookings/api'
import type { Day } from '../trips/api'
import { formatDistance } from '../trips/day/stats'
import type { FuelState } from './fuelEstimate'
import type { ExpensePrefill } from './AddExpenseSheet'
import { addDays, tripDayLabel } from './summary'

/**
 * Planned fuel or charging cost, from the route legs: a trip total and one line per driving day.
 * An estimate only: it is never part of spent totals, the daily budget or balances.
 */
export function FuelEstimateSection({
  state,
  days,
  tripStart,
  electric,
  showRate,
  onAdd,
}: {
  state: FuelState
  days: Day[]
  tripStart: string | null
  electric: boolean
  showRate: boolean
  /** Opens the add-expense sheet prefilled; set for editors and owners only. `date` is null for the trip total. */
  onAdd?: (prefill: ExpensePrefill, date: string | null) => void
}) {
  const { t } = useTranslation('budget')
  if (state.kind !== 'estimate') {
    return (
      <section className="budget__fuel" aria-labelledby="fuel-estimate">
        <div className="budget__group-head">
          <h2 id="fuel-estimate" className="budget__group-title">
            {t(electric ? 'fuel.titleEv' : 'fuel.title')}
          </h2>
          <span className="budget__chip budget__chip--estimate">{t('fuel.badge')}</span>
        </div>
        <p className="budget__hint">{t(state.kind === 'pending_price' ? 'fuel.pendingPrice' : 'fuel.noRoutes')}</p>
      </section>
    )
  }
  const estimate = state.estimate
  const quantityText = (quantity: number) => {
    const value = currentFormatters().formatNumber(Math.round(quantity * 10) / 10)
    return t(estimate.unit === 'kWh' ? 'fuel.kwh' : 'fuel.litres', { value })
  }
  const detail = (distanceM: number, quantity: number) =>
    t('fuel.detail', { distance: formatDistance(distanceM), quantity: quantityText(quantity) })
  const totalDistance = [...estimate.perDay.values()].reduce((sum, d) => sum + d.distanceM, 0)
  const totalQuantity = [...estimate.perDay.values()].reduce((sum, d) => sum + d.quantity, 0)
  const noteText = t(electric ? 'fuel.noteEv' : 'fuel.noteFuel')
  const rows = days.filter((d) => estimate.perDay.has(d.id))
  return (
    <section className="budget__fuel" aria-labelledby="fuel-estimate">
      <div className="budget__group-head">
        <h2 id="fuel-estimate" className="budget__group-title">
          {t(electric ? 'fuel.titleEv' : 'fuel.title')}
        </h2>
        <span className="budget__chip budget__chip--estimate">{t('fuel.badge')}</span>
      </div>
      <div className="budget__fuel-total">
        <span className="budget__name">{t('fuel.total')}</span>
        <span className="budget__amount">{formatPrice(estimate.totalMinor, estimate.currency)}</span>
        <span className="budget__meta">{detail(totalDistance, totalQuantity)}</span>
        {onAdd && (
          <button
            type="button"
            className="budget__button budget__button--quiet budget__fuel-add"
            aria-label={t('fuel.addTotalLabel')}
            onClick={() => onAdd({ amountMinor: estimate.totalMinor, category: 'fuel', note: noteText }, null)}
          >
            {t('fuel.add')}
          </button>
        )}
      </div>
      {showRate && estimate.rateDate && (
        <p className="budget__hint">{t('fuel.rate', { date: currentFormatters().formatDate(estimate.rateDate) })}</p>
      )}
      <ul className="budget__fuel-list">
        {rows.map((d) => {
          const e = estimate.perDay.get(d.id)!
          const label = tripDayLabel(d.position, tripStart)
          return (
            <li key={d.id} className="budget__fuel-row" aria-labelledby={`fuel-day-${d.id}`}>
              <span id={`fuel-day-${d.id}`} className="budget__name">
                {label}
              </span>
              <span className="budget__amount">{formatPrice(e.amountMinor, estimate.currency)}</span>
              <span className="budget__meta">{detail(e.distanceM, e.quantity)}</span>
              {onAdd && (
                <button
                  type="button"
                  className="budget__button budget__button--quiet budget__fuel-add"
                  aria-label={t('fuel.addDayLabel', { label })}
                  onClick={() =>
                    onAdd(
                      { amountMinor: e.amountMinor, category: 'fuel', note: noteText },
                      tripStart ? addDays(tripStart, d.position) : null,
                    )
                  }
                >
                  {t('fuel.add')}
                </button>
              )}
            </li>
          )
        })}
      </ul>
      <p className="budget__hint">{t('fuel.note')}</p>
    </section>
  )
}
