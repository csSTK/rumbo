import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { formatPrice } from '../bookings/api'
import { meQuery } from '../auth/api'
import { membersQuery } from '../trips/members/api'
import { memberName } from '../trips/members/memberName'
import { MAX_MINOR, type Expense } from './api'
import { computeBalances, flowsFromExpenses, suggestTransfers } from './balances'
import { useSettlements } from './hooks'
import { writeCreateSettlement, writeDeleteSettlement } from './settlements'

/**
 * Who owes whom, suggested transfers and recorded settlements. Computed from the local store, so
 * it works offline; names come from the members list when it has been loaded.
 */
export function BalancesSection({
  tripId,
  currency,
  expenses,
  canEdit,
  today,
}: {
  tripId: string
  currency: string
  expenses: Expense[]
  canEdit: boolean
  /** Today in the trip's zone (YYYY-MM-DD), the same day the add-expense sheet starts on. */
  today: string
}) {
  const { t } = useTranslation('budget')
  const { formatDateRange, language } = useFormatters()
  const members = useQuery(membersQuery(tripId)).data
  const settlements = useSettlements(tripId, currency)
  const [tooLarge, setTooLarge] = useState(false)

  const meId = useQuery(meQuery).data?.id
  const names = useMemo(() => new Map((members ?? []).map((m) => [m.user_id, memberName(m, meId)])), [members, meId])
  const name = (id: string) => names.get(id) ?? (id === meId ? memberName({ user_id: id, email: '' }, meId) : t('balances.someone'))
  /** "Bob pays you" / "You pay Bob" / "Ada pays Bob": the verb and the object follow the current user. */
  const sentence = (kind: 'pays' | 'paid', from: string, to: string) =>
    from === meId
      ? t(`balances.${kind}FromYou`, { to: name(to) })
      : t(`balances.${kind}`, { from: name(from), to: to === meId ? t(`balances.${kind}ToYou`) : name(to) })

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

  const people = Object.keys(balances).sort((a, b) => name(a).localeCompare(name(b), language))

  return (
    <>
      <section className="budget__group" aria-labelledby="balances-title">
        <h2 id="balances-title" className="budget__group-title">
          {t('balances.title')}
        </h2>
        <ul className="budget__list">
          {people.map((id) => {
            const b = balances[id]
            return (
              <li key={id} className="budget__row">
                <span className="budget__name">{name(id)}</span>
                <span className={b < 0 ? 'budget__amount budget__amount--owes' : 'budget__amount'}>
                  {b > 0
                    ? t('balances.getsBack', { amount: formatPrice(b, currency) })
                    : b < 0
                      ? t('balances.owes', { amount: formatPrice(-b, currency) })
                      : t('balances.settled')}
                </span>
              </li>
            )
          })}
        </ul>
        {pending > 0 && (
          <p className="budget__hint">
            {t('balances.pending', { count: pending })}
          </p>
        )}
      </section>

      <section className="budget__group" aria-labelledby="settle-title">
        <h2 id="settle-title" className="budget__group-title">
          {t('balances.settleUp')}
        </h2>
        {suggestions.length === 0 ? (
          <p className="budget__empty">{t('balances.allSettled')}</p>
        ) : (
          <ul className="budget__list">
            {suggestions.map((tr) => {
              const label = sentence('pays', tr.from, tr.to)
              return (
                <li key={`${tr.from}-${tr.to}`} className="budget__row">
                  <span className="budget__name">{label}</span>
                  <span className="budget__amount">{formatPrice(tr.amount, currency)}</span>
                  {canEdit && (
                    <button
                      type="button"
                      className="budget__button budget__button--quiet budget__row-action"
                      aria-label={t('balances.markSettledLabel', { label })}
                      onClick={() => {
                        if (tr.amount > MAX_MINOR) return setTooLarge(true)
                        setTooLarge(false)
                        void writeCreateSettlement(db, tripId, {
                          from_user_id: tr.from,
                          to_user_id: tr.to,
                          amount_minor: tr.amount,
                          settled_on: today,
                        })
                      }}
                    >
                      {t('balances.markSettled')}
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        {tooLarge && (
          <p role="alert" className="budget__notice">
            {t('balances.settleTooLarge', { max: formatPrice(MAX_MINOR, currency) })}
          </p>
        )}
      </section>

      {recorded.length > 0 && (
        <section className="budget__group" aria-labelledby="settlements-title">
          <h2 id="settlements-title" className="budget__group-title">
            {t('balances.settlements')}
          </h2>
          <ul className="budget__list">
            {recorded.map((s) => {
              const label = sentence('paid', s.from_user_id, s.to_user_id)
              return (
                <li key={s.id} className="budget__row">
                  <span className="budget__name">{label}</span>
                  <span className="budget__amount">{formatPrice(s.amount_minor, currency)}</span>
                  <span className="budget__meta">{formatDateRange(s.settled_on, null)}</span>
                  {canEdit && (
                    <button
                      type="button"
                      className="budget__button budget__button--quiet budget__row-action"
                      aria-label={t('balances.undoLabel', { label })}
                      onClick={() => void writeDeleteSettlement(db, s.id)}
                    >
                      {t('balances.undo')}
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
