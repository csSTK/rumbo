import { currentFormatters } from '../../shared/i18n'
import { Link } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { canEditTrip, useDays, useTrip } from '../trips/hooks'
import { pickToday } from '../trips/today/pickToday'
import { useNow } from '../trips/today/useNow'
import { usePlaceZones } from '../trips/today/usePlaceZones'
import { useQuery } from '@tanstack/react-query'
import { meQuery } from '../auth/api'
import { formatPrice } from '../bookings/api'
import { useBookings } from '../bookings/hooks'
import { membersQuery } from '../trips/members/api'
import { memberNameById } from '../trips/members/memberName'
import { ConfirmDialog } from '../trips/ConfirmDialog'
import { TabBar } from '../trips/TabBar'
import { useDesktopLayout } from '../../shared/styles/layout'
import { BalancesSection } from './BalancesSection'
import { MySummary } from './MySummary'
import { StayPriceHints } from './StayPriceHints'
import { AddExpenseSheet, type ExpensePrefill } from './AddExpenseSheet'
import { categoryLabel, type Expense } from './api'
import { FuelEstimateSection } from './FuelEstimateSection'
import { useBudgetPeople, useExpenses, useFuelEstimate, useKnownCurrencyOf, useBudgetComparison } from './hooks'
import { writeDeleteExpense } from './local'
import { dailySpendLabel, expenseDefaultDate, groupExpenses, spreadNights, totalSpent } from './summary'
import './budget.css'
import { TripBackBar } from '../trips/TripBackBar'

/** Expenses of a trip: spent vs the daily budget per day, the list by day and category. */
export function BudgetPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation('budget')
  const desktop = useDesktopLayout()
  const trip = useTrip(tripId)
  const days = useDays(tripId)
  // undefined until the trip is read: no amount and no add sheet before the currency is known.
  const knownCurrency = useKnownCurrencyOf(trip.data)
  const currency = knownCurrency ?? 'EUR'
  const expenses = useExpenses(tripId, knownCurrency)
  const bookings = useBookings(tripId)
  const fuel = useFuelEstimate(tripId)
  const zones = usePlaceZones(days)
  const now = useNow()
  // New expenses start on today in the trip's zone, the same day the Today view shows.
  const todayPick = useMemo(
    () => (trip.data && days && zones ? pickToday(trip.data, days, now, zones) : null),
    [trip.data, days, zones, now],
  )
  const today = expenseDefaultDate(todayPick)
  const members = useQuery(membersQuery(tripId)).data
  const meId = useQuery(meQuery).data?.id
  const [adding, setAdding] = useState(false)
  const [fuelAdd, setFuelAdd] = useState<{ prefill: ExpensePrefill; date: string | null } | null>(null)
  const [editing, setEditing] = useState<Expense | null>(null)
  const [deleting, setDeleting] = useState<Expense | null>(null)

  const canEdit = canEditTrip(trip.data)
  const ownBudget = trip.data?.daily_budget_minor ?? null
  const comparison = useBudgetComparison(tripId, trip.data, knownCurrency)
  const budget = comparison.minor
  const peopleOn = useBudgetPeople(tripId)
  const groups = expenses && days ? groupExpenses(expenses, days.length, trip.data?.start_date ?? null, bookings ?? []) : []

  return (
    <section className="budget" data-layout={desktop ? 'desktop' : 'phone'} data-bar={desktop ? undefined : 'true'}>
      {!desktop && (
        <TripBackBar>
          <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="budget__back">
            {t('back')}
          </Link>
        </TripBackBar>
      )}
      <h1 className="budget__title">{t('title')}</h1>
      {trip.missing && (
        <p role="alert" className="budget__notice">
          {t('tripLoadError')}
        </p>
      )}
      {expenses !== undefined && expenses.length > 0 && (
        <ul className="budget__stats">
          <li className="budget__chip">{t('spent', { amount: formatPrice(totalSpent(expenses), currency) })}</li>
          {ownBudget !== null && (
            <li className="budget__chip">{t('dailyBudget', { amount: formatPrice(ownBudget, trip.data?.daily_budget_currency || currency) })}</li>
          )}
        </ul>
      )}
      {fuel && days && (
        <FuelEstimateSection
          state={fuel}
          days={days}
          tripStart={trip.data?.start_date ?? null}
          electric={trip.data?.vehicle_profile === 'ev'}
          onAdd={canEdit ? (prefill, date) => setFuelAdd({ prefill, date }) : undefined}
          showRate={!!trip.data?.fuel_price_currency && trip.data.fuel_price_currency !== currency}
        />
      )}
      {comparison.approximate && (
        <p className="budget__hint">
          {comparison.rateDate ? t('budgetRate.dated', { date: currentFormatters().formatDate(comparison.rateDate) }) : t('budgetRate.undated')}
        </p>
      )}
      <StayPriceHints tripId={tripId} />
      {canEdit && knownCurrency && (
        <button type="button" className="budget__button budget__button--start" onClick={() => setAdding(true)}>
          {t('add')}
        </button>
      )}
      {expenses === undefined && !trip.missing && <div aria-busy="true" />}
      {expenses?.length === 0 && <p className="budget__empty">{t('empty')}</p>}
      {groups.map((g) => {
        const spend = dailySpendLabel(g.spentMinor, g.tripDay ? budget : null, currency, peopleOn(g.key), comparison.approximate)
        return (
          <section key={g.key} className="budget__group" aria-labelledby={`day-${g.key}`}>
            <div className="budget__group-head">
              <h2 id={`day-${g.key}`} className="budget__group-title">
                {g.label}
              </h2>
              <span className={spend.over ? 'budget__chip budget__chip--over' : 'budget__chip'}>
                {spend.text}
                {spend.over && ` · ${t('overBudget')}`}
              </span>
            </div>
            {g.unconverted > 0 && <p className="budget__hint">{t('unconvertedHint')}</p>}
            <ul className="budget__list">
              {g.carried.map((c) => {
                const label = c.expense.note ?? categoryLabel(c.expense.category)
                return (
                  <li key={`${c.expense.id}-${c.date}`} className="budget__card budget__card--carried">
                    <span className="budget__chip">{categoryLabel(c.expense.category)}</span>
                    <span className="budget__name">{label}</span>
                    <span className="budget__amount">{formatPrice(c.minor ?? 0, currency)}</span>
                    <span className="budget__meta">{t('nightOf', { n: c.night?.n, count: c.night?.of })}</span>
                  </li>
                )
              })}
              {g.expenses.map((e) => {
                const label = e.note ?? categoryLabel(e.category)
                const foreign = e.currency !== currency
                const payer = memberNameById(members, e.paid_by_user_id, meId)
                const nights = spreadNights(e, bookings ?? [])
                const paidBy = payer === null ? null : e.paid_by_user_id === meId ? t('paidByYou') : t('paidByName', { name: payer })
                return (
                  <li key={e.id} className="budget__card">
                    <span className="budget__chip">{categoryLabel(e.category)}</span>
                    <span className="budget__name">{e.note ?? categoryLabel(e.category)}</span>
                    <span className="budget__amount">{formatPrice(e.amount_minor, e.currency)}</span>
                    {paidBy && <span className="budget__meta budget__paid-by">{paidBy}</span>}
                    {nights !== null && <span className="budget__meta">{t('spreadOver', { count: nights })}</span>}
                    <span className="budget__meta">
                      {foreign && e.amount_trip_minor !== null
                        ? t('approx', { amount: formatPrice(e.amount_trip_minor, currency) })
                        : foreign
                          ? t('notConverted')
                          : ''}
                    </span>
                    {canEdit && (
                      <div className="budget__actions">
                        <button
                          type="button"
                          className="budget__button budget__button--quiet"
                          aria-label={t('editLabel', { label })}
                          onClick={() => setEditing(e)}
                        >
                          {t('edit')}
                        </button>
                        <button
                          type="button"
                          className="budget__button budget__button--quiet"
                          aria-label={t('deleteLabel', { label })}
                          onClick={() => setDeleting(e)}
                        >
                          {t('delete')}
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
      {expenses !== undefined && (
        <MySummary
          tripId={tripId}
          currency={currency}
          expenses={expenses}
          tripStart={trip.data?.start_date ?? null}
          dayCount={days?.length ?? 0}
          budgetMinor={budget}
          budgetApproximate={comparison.approximate}
          today={today}
          bookings={bookings ?? []}
        />
      )}
      {expenses !== undefined && (
        <BalancesSection tripId={tripId} currency={currency} expenses={expenses} canEdit={canEdit} today={today} />
      )}
      {adding && knownCurrency && (
        <AddExpenseSheet
          tripId={tripId}
          tripCurrency={currency}
          date={today}
          onClose={() => setAdding(false)}
        />
      )}
      {fuelAdd && knownCurrency && (
        <AddExpenseSheet
          tripId={tripId}
          tripCurrency={currency}
          date={fuelAdd.date ?? today}
          prefill={fuelAdd.prefill}
          onClose={() => setFuelAdd(null)}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={t('deleteTitle')}
          message={t('deleteMessage', { label: deleting.note ?? categoryLabel(deleting.category) })}
          confirmLabel={t('delete')}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const id = deleting.id
            setDeleting(null)
            void writeDeleteExpense(db, id)
          }}
        />
      )}
      {editing && knownCurrency && (
        <AddExpenseSheet
          key={editing.id}
          tripId={tripId}
          tripCurrency={currency}
          expense={editing}
          onClose={() => setEditing(null)}
        />
      )}
      <TabBar tripId={tripId} active="budget" />
    </section>
  )
}
