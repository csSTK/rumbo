import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { db } from '../../shared/offline/db'
import { useDays, useTrip } from '../trips/hooks'
import { formatPrice } from '../bookings/api'
import { ConfirmDialog } from '../trips/ConfirmDialog'
import { TabBar } from '../trips/TabBar'
import { useDesktopLayout } from '../../shared/styles/layout'
import { BalancesSection } from './BalancesSection'
import { AddExpenseSheet } from './AddExpenseSheet'
import { categoryLabel, type Expense } from './api'
import { useExpenses, useTripCurrency } from './hooks'
import { writeDeleteExpense } from './local'
import { dailySpendLabel, groupExpenses, totalSpent } from './summary'
import './budget.css'

/** Expenses of a trip: spent vs the daily budget per day, the list by day and category. */
export function BudgetPage({ tripId }: { tripId: string }) {
  const desktop = useDesktopLayout()
  const trip = useTrip(tripId)
  const days = useDays(tripId)
  const currency = useTripCurrency(tripId)
  const expenses = useExpenses(tripId, currency)
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<Expense | null>(null)
  const [deleting, setDeleting] = useState<Expense | null>(null)

  const canEdit = trip.data !== undefined && trip.data.role !== 'viewer'
  const budget = trip.data?.daily_budget_minor ?? null
  const groups = expenses && days ? groupExpenses(expenses, days.length, trip.data?.start_date ?? null) : []

  return (
    <section className="budget" data-bar={desktop ? undefined : 'true'}>
      <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="budget__back">
        Back to trip
      </Link>
      <h1 className="budget__title">Budget</h1>
      {trip.missing && (
        <p role="alert" className="budget__notice">
          Could not load this trip.
        </p>
      )}
      {expenses !== undefined && expenses.length > 0 && (
        <ul className="budget__stats">
          <li className="budget__chip">Spent {formatPrice(totalSpent(expenses), currency)}</li>
          {budget !== null && <li className="budget__chip">Daily budget {formatPrice(budget, currency)}</li>}
        </ul>
      )}
      {canEdit && (
        <button type="button" className="budget__button budget__button--start" onClick={() => setAdding(true)}>
          Add expense
        </button>
      )}
      {expenses === undefined && !trip.missing && <div aria-busy="true" />}
      {expenses?.length === 0 && <p className="budget__empty">No expenses yet.</p>}
      {groups.map((g) => {
        const spend = dailySpendLabel(g.spentMinor, g.tripDay ? budget : null, currency)
        return (
          <section key={g.key} className="budget__group" aria-labelledby={`day-${g.key}`}>
            <div className="budget__group-head">
              <h2 id={`day-${g.key}`} className="budget__group-title">
                {g.label}
              </h2>
              <span className={spend.over ? 'budget__chip budget__chip--over' : 'budget__chip'}>
                {spend.text}
                {spend.over && ' · Over budget'}
              </span>
            </div>
            {g.unconverted > 0 && <p className="budget__hint">Some amounts are converted after sync.</p>}
            <ul className="budget__list">
              {g.expenses.map((e) => {
                const label = e.note ?? categoryLabel(e.category)
                const foreign = e.currency !== currency
                return (
                  <li key={e.id} className="budget__card">
                    <span className="budget__chip">{categoryLabel(e.category)}</span>
                    <span className="budget__name">{e.note ?? categoryLabel(e.category)}</span>
                    <span className="budget__amount">{formatPrice(e.amount_minor, e.currency)}</span>
                    <span className="budget__meta">
                      {foreign && e.amount_trip_minor !== null
                        ? `≈ ${formatPrice(e.amount_trip_minor, currency)}`
                        : foreign
                          ? 'Not converted yet'
                          : ''}
                    </span>
                    {canEdit && (
                      <div className="budget__actions">
                        <button
                          type="button"
                          className="budget__button budget__button--quiet"
                          aria-label={`Edit ${label}`}
                          onClick={() => setEditing(e)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="budget__button budget__button--quiet"
                          aria-label={`Delete ${label}`}
                          onClick={() => setDeleting(e)}
                        >
                          Delete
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
      {expenses !== undefined && <BalancesSection tripId={tripId} currency={currency} expenses={expenses} canEdit={canEdit} />}
      {adding && <AddExpenseSheet tripId={tripId} tripCurrency={currency} onClose={() => setAdding(false)} />}
      {deleting && (
        <ConfirmDialog
          title="Delete this expense?"
          message={`"${deleting.note ?? categoryLabel(deleting.category)}" is removed for everyone on the trip.`}
          confirmLabel="Delete"
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const id = deleting.id
            setDeleting(null)
            void writeDeleteExpense(db, id)
          }}
        />
      )}
      {editing && (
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
