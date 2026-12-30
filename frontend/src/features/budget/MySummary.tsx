import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { meQuery } from '../auth/api'
import { formatPrice } from '../bookings/api'
import { membersQuery } from '../trips/members/api'
import type { Booking } from '../bookings/api'
import type { Expense } from './api'
import { useSettlements } from './hooks'
import { mySummary } from './mySummaryMath'
import { dailySpendLabel } from './summary'

/**
 * My paid total, my share, my balance and my average spend per trip day against the daily budget.
 * Same local data and balance math as BalancesSection, so it works offline and agrees with it.
 */
export function MySummary({
  tripId,
  currency,
  expenses,
  tripStart,
  dayCount,
  budgetMinor,
  budgetApproximate = false,
  today,
  bookings,
}: {
  tripId: string
  currency: string
  expenses: Expense[]
  tripStart: string | null
  dayCount: number
  budgetMinor: number | null
  /** The budget was converted from another currency (shown as approximate). */
  budgetApproximate?: boolean
  /** Today in the trip's zone (YYYY-MM-DD), the same day the add-expense sheet starts on. */
  today: string
  bookings?: Pick<Booking, 'id' | 'type' | 'starts_at' | 'ends_at' | 'timezone'>[]
}) {
  const { t } = useTranslation('budget')
  const me = useQuery(meQuery).data?.id
  const members = useQuery(membersQuery(tripId)).data
  const settlements = useSettlements(tripId, currency)

  const summary = useMemo(
    () =>
      me === undefined || settlements === undefined
        ? null
        : mySummary({
            me,
            members: (members ?? []).map((m) => m.user_id),
            expenses,
            settlements,
            tripStart,
            dayCount,
            today,
            bookings,
          }),
    [me, members, expenses, settlements, tripStart, dayCount, today, bookings],
  )

  if (summary === null) return null

  const { balanceMinor, averageDailyMinor } = summary
  const daily = averageDailyMinor === null ? null : dailySpendLabel(averageDailyMinor, budgetMinor, currency, 1, budgetApproximate)
  const fill = averageDailyMinor !== null && budgetMinor !== null && budgetMinor > 0 ? Math.min(averageDailyMinor / budgetMinor, 1) : 0

  return (
    <section className="my-summary" aria-labelledby="my-summary-title">
      <h2 id="my-summary-title" className="budget__group-title">
        {t('mySummary.title')}
      </h2>
      <dl className="my-summary__stats">
        <div className="my-summary__stat">
          <dt className="my-summary__label">{t('mySummary.paid')}</dt>
          <dd className="my-summary__value">{formatPrice(summary.paidMinor, currency)}</dd>
        </div>
        <div className="my-summary__stat">
          <dt className="my-summary__label">{t('mySummary.share')}</dt>
          <dd className="my-summary__value">{formatPrice(summary.shareMinor, currency)}</dd>
        </div>
        <div className="my-summary__stat">
          <dt className="my-summary__label">{t('mySummary.balance')}</dt>
          <dd className="my-summary__balance">
            <span className={balanceMinor < 0 ? 'my-summary__value budget__amount--owes' : 'my-summary__value'}>
              {formatPrice(Math.abs(balanceMinor), currency)}
            </span>
            <span className="my-summary__direction">
              {balanceMinor > 0 ? t('mySummary.toGetBack') : balanceMinor < 0 ? t('mySummary.toPay') : t('mySummary.even')}
            </span>
          </dd>
        </div>
      </dl>
      {daily !== null && (
        <div className="my-summary__daily">
          <div className="my-summary__daily-head">
            <span className="my-summary__label">{t('mySummary.averageDaily')}</span>
            <span className={daily.over ? 'budget__chip budget__chip--over' : 'budget__chip'}>
              {daily.text}
              {daily.over && ` · ${t('overBudget')}`}
            </span>
          </div>
          {budgetMinor !== null && budgetMinor > 0 && (
            <div className="my-summary__meter" aria-hidden="true">
              <span className={daily.over ? 'my-summary__fill my-summary__fill--over' : 'my-summary__fill'} style={{ width: `${fill * 100}%` }} />
            </div>
          )}
        </div>
      )}
    </section>
  )
}
