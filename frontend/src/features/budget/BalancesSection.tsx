import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { db } from '../../shared/offline/db'
import { formatPrice } from '../bookings/api'
import { membersQuery } from '../trips/members/api'
import type { Expense } from './api'
import { computeBalances, flowsFromExpenses, suggestTransfers } from './balances'
import { useSettlements } from './hooks'
import { writeCreateSettlement, writeDeleteSettlement } from './settlements'
import { today } from './summary'

/**
 * Who owes whom, suggested transfers and recorded settlements. Computed from the local store, so
 * it works offline; names come from the members list when it has been loaded.
 */
export function BalancesSection({
  tripId,
  currency,
  expenses,
  canEdit,
}: {
  tripId: string
  currency: string
  expenses: Expense[]
  canEdit: boolean
}) {
  const members = useQuery(membersQuery(tripId)).data
  const settlements = useSettlements(tripId, currency)

  const names = useMemo(() => new Map((members ?? []).map((m) => [m.user_id, m.display_name || m.email])), [members])
  const name = (id: string) => names.get(id) ?? 'Someone'

  const { flows, pending } = useMemo(() => flowsFromExpenses(expenses), [expenses])
  const recorded = settlements ?? []
  const balances = useMemo(
    () =>
      computeBalances(
        (members ?? []).map((m) => m.user_id),
        flows,
        recorded.map((s) => ({ from: s.from_user_id, to: s.to_user_id, amount: s.amount_minor })),
      ),
    [members, flows, recorded],
  )
  const suggestions = useMemo(() => suggestTransfers(balances), [balances])

  if (settlements === undefined || (flows.length === 0 && recorded.length === 0 && pending === 0)) return null

  const people = Object.keys(balances).sort((a, b) => name(a).localeCompare(name(b)))

  return (
    <>
      <section className="budget__group" aria-labelledby="balances-title">
        <h2 id="balances-title" className="budget__group-title">
          Balances
        </h2>
        <ul className="budget__list">
          {people.map((id) => {
            const b = balances[id]
            return (
              <li key={id} className="budget__row">
                <span className="budget__name">{name(id)}</span>
                <span className={b < 0 ? 'budget__amount budget__amount--owes' : 'budget__amount'}>
                  {b > 0 ? `gets back ${formatPrice(b, currency)}` : b < 0 ? `owes ${formatPrice(-b, currency)}` : 'settled'}
                </span>
              </li>
            )
          })}
        </ul>
        {pending > 0 && (
          <p className="budget__hint">
            {pending} split expense{pending === 1 ? '' : 's'} will count after sync.
          </p>
        )}
      </section>

      <section className="budget__group" aria-labelledby="settle-title">
        <h2 id="settle-title" className="budget__group-title">
          Settle up
        </h2>
        {suggestions.length === 0 ? (
          <p className="budget__empty">All settled.</p>
        ) : (
          <ul className="budget__list">
            {suggestions.map((t) => {
              const label = `${name(t.from)} pays ${name(t.to)}`
              return (
                <li key={`${t.from}-${t.to}`} className="budget__row">
                  <span className="budget__name">{label}</span>
                  <span className="budget__amount">{formatPrice(t.amount, currency)}</span>
                  {canEdit && (
                    <button
                      type="button"
                      className="budget__button budget__button--quiet budget__row-action"
                      aria-label={`Mark as settled: ${label}`}
                      onClick={() =>
                        void writeCreateSettlement(db, tripId, {
                          from_user_id: t.from,
                          to_user_id: t.to,
                          amount_minor: t.amount,
                          settled_on: today(),
                        })
                      }
                    >
                      Mark as settled
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {recorded.length > 0 && (
        <section className="budget__group" aria-labelledby="settlements-title">
          <h2 id="settlements-title" className="budget__group-title">
            Settlements
          </h2>
          <ul className="budget__list">
            {recorded.map((s) => {
              const label = `${name(s.from_user_id)} paid ${name(s.to_user_id)}`
              return (
                <li key={s.id} className="budget__row">
                  <span className="budget__name">{label}</span>
                  <span className="budget__amount">{formatPrice(s.amount_minor, currency)}</span>
                  <span className="budget__meta">{s.settled_on}</span>
                  {canEdit && (
                    <button
                      type="button"
                      className="budget__button budget__button--quiet budget__row-action"
                      aria-label={`Undo settlement: ${label}`}
                      onClick={() => void writeDeleteSettlement(db, s.id)}
                    >
                      Undo
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </>
  )
}
