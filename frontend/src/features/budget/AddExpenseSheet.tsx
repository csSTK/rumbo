import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { meQuery } from '../auth/api'
import { parsePrice, priceInputValue } from '../bookings/api'
import { membersQuery, type Member } from '../trips/members/api'
import { db } from '../../shared/offline/db'
import { useDays, useTrip } from '../trips/hooks'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import {
  CATEGORIES,
  CATEGORY_LABEL,
  isCategory,
  sharesToInput,
  type Category,
  type Expense,
  type ShareInput,
  type SplitMethod,
} from './api'
import { writeCreateExpense, writeUpdateExpense } from './local'
import { dayIdForDate, today } from './summary'
import './budget.css'

const SPLITS: { value: SplitMethod; label: string }[] = [
  { value: 'none', label: 'Not split' },
  { value: 'equal', label: 'Equally' },
  { value: 'shares', label: 'By shares' },
  { value: 'exact', label: 'Exact amounts' },
]

const name = (m: Member) => m.display_name || m.email

interface Props {
  tripId: string
  tripCurrency: string
  /** Starts the date field on this day (YYYY-MM-DD) instead of the device's today. */
  date?: string
  /** Edits this expense instead of adding a new one. */
  expense?: Expense
  onClose: () => void
}

/** Adds or edits an expense in the local store; the sync engine converts and splits it on the server. */
export function AddExpenseSheet({ tripId, tripCurrency, date, expense, onClose }: Props) {
  const editing = expense !== undefined
  const dialogRef = useRef<HTMLFormElement>(null)
  const amountRef = useRef<HTMLInputElement>(null)
  const trip = useTrip(tripId).data
  const days = useDays(tripId)
  const me = useQuery(meQuery).data
  // Members come from the server; offline the sheet offers an unsplit expense paid by you.
  const members = useQuery(membersQuery(tripId)).data

  const inRange = (d: string) => !trip?.start_date || !trip.end_date || (d >= trip.start_date && d <= trip.end_date)
  const [amount, setAmount] = useState(() => (expense ? priceInputValue(expense.amount_minor, expense.currency) : ''))
  const [currency, setCurrency] = useState(expense?.currency ?? tripCurrency)
  const [category, setCategory] = useState<Category>(() =>
    expense && isCategory(expense.category) ? expense.category : 'food',
  )
  const [spentOn, setSpentOn] = useState(() => expense?.spent_on || (date ?? today()))
  const [note, setNote] = useState(expense?.note ?? '')
  const [paidBy, setPaidBy] = useState(expense?.paid_by_user_id ?? '')
  const [method, setMethod] = useState<SplitMethod>(() => {
    const m = expense?.split_method
    return m === 'equal' || m === 'shares' || m === 'exact' ? m : 'none'
  })
  const [included, setIncluded] = useState<Record<string, boolean>>({})
  const [weights, setWeights] = useState<Record<string, string>>(() =>
    expense?.split_method === 'shares'
      ? Object.fromEntries(expense.shares.map((s) => [s.user_id, String(s.weight ?? 1)]))
      : {},
  )
  const [exact, setExact] = useState<Record<string, string>>(() =>
    expense?.split_method === 'exact'
      ? Object.fromEntries(
          sharesToInput(expense).map((s) => [s.user_id, priceInputValue(s.amount_minor ?? 0, expense.currency)]),
        )
      : {},
  )
  const [problem, setProblem] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useDialogFocus(dialogRef, { onClose, initialFocus: amountRef })

  // A trip that does not include today starts the date field on its first day.
  useEffect(() => {
    if (!editing && trip?.start_date && !inRange(spentOn)) setSpentOn(trip.start_date)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trip?.start_date])

  // Editing an equal split starts with exactly the people it was split with.
  const originalPeople = expense?.split_method === 'equal' && expense.shares.length > 0 ? expense.shares : null
  const isIncluded = (id: string) => included[id] ?? (originalPeople ? originalPeople.some((s) => s.user_id === id) : true)

  // Editing a shares split starts members it left out at weight 0.
  const weightOf = (id: string) =>
    weights[id] ?? (expense?.split_method === 'shares' && expense.shares.length > 0 ? '0' : '1')

  function buildShares(total: number, list: Member[], code: string): ShareInput[] | string {
    if (method === 'none') return []
    if (method === 'equal') {
      const shares = list.filter((m) => isIncluded(m.user_id)).map((m) => ({ user_id: m.user_id }))
      return shares.length > 0 ? shares : 'Pick at least one person to split with.'
    }
    if (method === 'shares') {
      const shares: ShareInput[] = []
      for (const m of list) {
        const weight = Number(weightOf(m.user_id))
        if (!Number.isInteger(weight) || weight < 0 || weight > 1000) {
          return `The weight of ${name(m)} must be a whole number from 0 to 1000 (0 leaves them out).`
        }
        // The server needs weights >= 1, so a member left out simply has no share.
        if (weight > 0) shares.push({ user_id: m.user_id, weight })
      }
      return shares.length > 0 ? shares : 'Give at least one person a weight above 0.'
    }
    const shares: ShareInput[] = []
    for (const m of list) {
      const text = exact[m.user_id] ?? ''
      if (!text.trim()) continue
      const minor = parsePrice(text, code)
      if (minor === null) return `The amount for ${name(m)} must be a number such as 12.50.`
      shares.push({ user_id: m.user_id, amount_minor: minor })
    }
    const sum = shares.reduce((s, x) => s + (x.amount_minor ?? 0), 0)
    if (shares.length === 0 || sum !== total) return 'The exact amounts must add up to the expense amount.'
    return shares
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    const code = currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(code)) return setProblem('Currency must be a 3-letter code such as EUR.')
    const total = parsePrice(amount, code)
    if (total === null || total <= 0) return setProblem('Enter an amount such as 12.50.')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(spentOn)) return setProblem('Pick the date of the expense.')
    const shares = buildShares(total, members ?? [], code)
    if (typeof shares === 'string') return setProblem(shares)
    setProblem(null)
    if (expense) {
      // Without the member list (offline) the payer and split stay as they are.
      const split = members && members.length > 0 ? { paid_by_user_id: paidBy || me?.id || null, split_method: method, shares } : {}
      writeUpdateExpense(db, expense.id, {
        day_id: dayIdForDate(spentOn, days ?? [], trip?.start_date ?? null),
        category,
        amount_minor: total,
        currency: code,
        spent_on: spentOn,
        note: note.trim() || null,
        ...split,
      }).then(onClose, () => setFailed(true))
      return
    }
    writeCreateExpense(db, tripId, {
      day_id: dayIdForDate(spentOn, days ?? [], trip?.start_date ?? null),
      booking_id: null,
      paid_by_user_id: paidBy || me?.id || null,
      category,
      amount_minor: total,
      currency: code,
      spent_on: spentOn,
      note: note.trim() || null,
      split_method: method,
      shares,
    }).then(onClose, () => setFailed(true))
  }

  const message = problem ?? (failed ? 'Could not save the expense on this device. Try again.' : null)

  return (
    <div className="budget-backdrop" onClick={onClose}>
      <form
        className="budget-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={editing ? 'Edit expense' : 'Add expense'}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
        noValidate
      >
        <h2 className="budget-sheet__title">{editing ? 'Edit expense' : 'Add expense'}</h2>
        <div className="budget-sheet__row">
          <label className="budget-sheet__field budget-sheet__field--grow">
            <span className="budget-sheet__label">Amount</span>
            <input
              ref={amountRef}
              className="budget-sheet__input"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
          <label className="budget-sheet__field">
            <span className="budget-sheet__label">Currency</span>
            <input
              className="budget-sheet__input"
              value={currency}
              maxLength={3}
              autoCapitalize="characters"
              onChange={(e) => setCurrency(e.target.value)}
            />
          </label>
        </div>
        <label className="budget-sheet__field">
          <span className="budget-sheet__label">Category</span>
          <select className="budget-sheet__input" value={category} onChange={(e) => setCategory(e.target.value as Category)}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
        </label>
        <label className="budget-sheet__field">
          <span className="budget-sheet__label">Date</span>
          <input className="budget-sheet__input" type="date" value={spentOn} onChange={(e) => setSpentOn(e.target.value)} />
        </label>
        <label className="budget-sheet__field">
          <span className="budget-sheet__label">Note</span>
          <input className="budget-sheet__input" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
        </label>
        {members && members.length > 0 ? (
          <>
            <label className="budget-sheet__field">
              <span className="budget-sheet__label">Paid by</span>
              <select
                className="budget-sheet__input"
                value={paidBy || me?.id || ''}
                onChange={(e) => setPaidBy(e.target.value)}
              >
                {members.map((m) => (
                  <option key={m.user_id} value={m.user_id}>
                    {name(m)}
                  </option>
                ))}
              </select>
            </label>
            <fieldset className="budget-sheet__segments">
              <legend className="budget-sheet__label">Split</legend>
              {SPLITS.map((s) => (
                <label key={s.value} className="budget-sheet__segment">
                  <input
                    type="radio"
                    name="split"
                    className="budget-sheet__radio"
                    checked={method === s.value}
                    onChange={() => setMethod(s.value)}
                  />
                  <span className="budget-sheet__segment-label">{s.label}</span>
                </label>
              ))}
            </fieldset>
            {method !== 'none' && (
              <ul className="budget-sheet__people">
                {members.map((m) => (
                  <li key={m.user_id} className="budget-sheet__person">
                    {method === 'equal' && (
                      <label className="budget-sheet__check">
                        <input
                          type="checkbox"
                          checked={isIncluded(m.user_id)}
                          onChange={(e) => setIncluded({ ...included, [m.user_id]: e.target.checked })}
                        />
                        <span>{name(m)}</span>
                      </label>
                    )}
                    {method === 'shares' && (
                      <label className="budget-sheet__field">
                        <span className="budget-sheet__label">Weight of {name(m)}</span>
                        <input
                          className="budget-sheet__input"
                          inputMode="numeric"
                          value={weightOf(m.user_id)}
                          onChange={(e) => setWeights({ ...weights, [m.user_id]: e.target.value })}
                        />
                      </label>
                    )}
                    {method === 'exact' && (
                      <label className="budget-sheet__field">
                        <span className="budget-sheet__label">Amount for {name(m)}</span>
                        <input
                          className="budget-sheet__input"
                          inputMode="decimal"
                          value={exact[m.user_id] ?? ''}
                          onChange={(e) => setExact({ ...exact, [m.user_id]: e.target.value })}
                        />
                      </label>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <p className="budget-sheet__hint">Splitting needs a connection to load the trip members.</p>
        )}
        {message && (
          <p role="alert" className="budget-sheet__notice">
            {message}
          </p>
        )}
        <div className="budget-sheet__actions">
          <button type="button" className="budget-sheet__button budget-sheet__button--quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="budget-sheet__button">
            Save expense
          </button>
        </div>
      </form>
    </div>
  )
}
