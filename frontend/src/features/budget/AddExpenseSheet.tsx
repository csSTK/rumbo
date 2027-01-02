import { useQuery } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { meQuery } from '../auth/api'
import { formatPrice, parsePrice, priceInputValue } from '../bookings/api'
import { membersQuery, type Member } from '../trips/members/api'
import { displayName, memberName } from '../trips/members/memberName'
import { amountProblem, appLanguage } from '../../shared/i18n/amount'
import { currencyExponent } from '../../shared/money'
import { canConvert, RATE_CURRENCIES } from '../../shared/rateCurrencies'
import { db } from '../../shared/offline/db'
import { useDays, useTrip } from '../trips/hooks'
import { useParticipants } from '../trips/day/DayParticipants'
import { useDesktopLayout } from '../../shared/styles/layout'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import {
  CATEGORIES,
  categoryLabel,
  isCategory,
  sharesToInput,
  type Category,
  type Expense,
  type ExpenseInput,
  type ShareInput,
  type SplitMethod,
} from './api'
import { writeCreateExpense, writeUpdateExpense } from './local'
import { dayIdForDate, today } from './summary'
import './budget.css'

const SPLITS: SplitMethod[] = ['none', 'equal', 'shares', 'exact']

/** The largest amount in minor units the server accepts (`Minor` in backend/src/rumbo/budget/schemas.py). */
const MAX_MINOR = 2_000_000_000

/** Whether the split differs from the stored one (method, people, weights or amounts). */
function splitChanged(expense: Expense, method: SplitMethod, shares: ShareInput[]): boolean {
  if (method !== expense.split_method) return true
  const key = (list: ShareInput[]) =>
    JSON.stringify(
      [...list].sort((x, y) => x.user_id.localeCompare(y.user_id)).map((x) => [x.user_id, x.weight ?? null, x.amount_minor ?? null]),
    )
  return key(shares) !== key(sharesToInput(expense))
}

const name = (m: Member) => displayName(m)

/** Values a new expense starts with (the fuel estimate's 'Add as expense'). */
export interface ExpensePrefill {
  amountMinor: number
  category: Category
  note: string
}

interface Props {
  tripId: string
  tripCurrency: string
  /** Starts the date field on this day (YYYY-MM-DD) instead of the device's today. */
  date?: string
  /** Edits this expense instead of adding a new one. */
  expense?: Expense
  /** Starts a new expense's amount (in the trip currency), category and note. */
  prefill?: ExpensePrefill
  onClose: () => void
}

/** Adds or edits an expense in the local store; the sync engine converts and splits it on the server. */
export function AddExpenseSheet({ tripId, tripCurrency, date, expense, prefill, onClose }: Props) {
  const { t } = useTranslation('budget')
  const editing = expense !== undefined
  const desktop = useDesktopLayout()
  const dialogRef = useRef<HTMLFormElement>(null)
  const amountRef = useRef<HTMLInputElement>(null)
  const trip = useTrip(tripId).data
  const days = useDays(tripId)
  const me = useQuery(meQuery).data
  // Members come from the server; offline the sheet offers an unsplit expense paid by you.
  const members = useQuery(membersQuery(tripId)).data

  const inRange = (d: string) => !trip?.start_date || !trip.end_date || (d >= trip.start_date && d <= trip.end_date)
  const [amount, setAmount] = useState(() =>
    expense
      ? priceInputValue(expense.amount_minor, expense.currency)
      : prefill
        ? priceInputValue(prefill.amountMinor, tripCurrency)
        : '',
  )
  const [currency, setCurrency] = useState(expense?.currency ?? tripCurrency)
  const [category, setCategory] = useState<Category>(() =>
    expense && isCategory(expense.category) ? expense.category : (prefill?.category ?? 'food'),
  )
  const [spentOn, setSpentOn] = useState(() => expense?.spent_on || (date ?? today()))
  const [note, setNote] = useState(expense?.note ?? prefill?.note ?? '')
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
  // The input the current problem is about: it is marked invalid, focused and described by the message.
  const [problemField, setProblemField] = useState<'amount' | 'currency' | null>(null)
  const currencyRef = useRef<HTMLInputElement>(null)
  const problemId = useId()
  const [failed, setFailed] = useState(false)

  useDialogFocus(dialogRef, { onClose, initialFocus: amountRef })

  // A trip that does not include today starts the date field on its first day.
  useEffect(() => {
    if (!editing && trip?.start_date && !inRange(spentOn)) setSpentOn(trip.start_date)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trip?.start_date])

  // Editing an equal split starts with exactly the people it was split with.
  const originalPeople = expense?.split_method === 'equal' && expense.shares.length > 0 ? expense.shares : null
  // A new expense starts with the people joining the day of its date (everyone without a day or absences)
  // until the user changes the split; editing never touches the saved split.
  const participants = useParticipants(tripId, dayIdForDate(spentOn, days ?? [], trip?.start_date ?? null) ?? '')
  // When nobody joins that day the default falls back to everyone.
  const nobodyJoins = !!participants && participants.length > 0 && participants.every((p) => !p.joining)
  const defaultIn = (id: string) =>
    editing || nobodyJoins || (participants?.find((p) => p.userId === id)?.joining ?? true)
  const isIncluded = (id: string) =>
    included[id] ?? (originalPeople ? originalPeople.some((s) => s.user_id === id) : defaultIn(id))

  // Editing a shares split starts members it left out at weight 0.
  const weightOf = (id: string) =>
    weights[id] ?? ((expense?.split_method === 'shares' && expense.shares.length > 0) || !defaultIn(id) ? '0' : '1')

  function buildShares(total: number, list: Member[], code: string): ShareInput[] | string {
    if (method === 'none') return []
    if (method === 'equal') {
      const shares = list.filter((m) => isIncluded(m.user_id)).map((m) => ({ user_id: m.user_id }))
      return shares.length > 0 ? shares : t('sheet.errors.pickOne')
    }
    if (method === 'shares') {
      const shares: ShareInput[] = []
      for (const m of list) {
        const weight = Number(weightOf(m.user_id))
        if (!Number.isInteger(weight) || weight < 0 || weight > 1000) {
          return t('sheet.errors.weight', { name: name(m) })
        }
        // The server needs weights >= 1, so a member left out simply has no share.
        if (weight > 0) shares.push({ user_id: m.user_id, weight })
      }
      return shares.length > 0 ? shares : t('sheet.errors.weightAny')
    }
    const shares: ShareInput[] = []
    for (const m of list) {
      const text = exact[m.user_id] ?? ''
      if (!text.trim()) continue
      const minor = parsePrice(text, code)
      if (minor === null) return t('sheet.errors.exactAmount', { name: name(m) })
      shares.push({ user_id: m.user_id, amount_minor: minor })
    }
    const sum = shares.reduce((s, x) => s + (x.amount_minor ?? 0), 0)
    if (shares.length === 0 || sum !== total) return t('sheet.errors.exactSum')
    return shares
  }

  /** Shows a refusal; with a field, that input is marked, focused and cleared of the mark when edited. */
  function refuse(message: string, field: 'amount' | 'currency' | null = null) {
    setProblem(message)
    setProblemField(field)
    if (field === 'amount') amountRef.current?.focus()
    if (field === 'currency') currencyRef.current?.focus()
  }

  function edited(field: 'amount' | 'currency') {
    if (problemField === field) {
      setProblem(null)
      setProblemField(null)
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    const code = currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(code)) return refuse(t('sheet.errors.currency'), 'currency')
    // Without a rate the server would refuse the expense after the form closed: say so here, with the input kept.
    if (!canConvert(code, tripCurrency)) {
      const missing = [...new Set([code, tripCurrency.toUpperCase()].filter((c) => !RATE_CURRENCIES.includes(c)))]
      return refuse(t('sheet.errors.noRate', { currencies: missing.join(', '), trip: tripCurrency.toUpperCase() }), 'currency')
    }
    const total = parsePrice(amount, code)
    if (total === null) {
      const exponent = currencyExponent(code)
      return refuse(
        amountProblem(amount, appLanguage(), exponent) === 'decimals'
          ? t(exponent === 0 ? 'sheet.errors.amountWhole' : 'sheet.errors.amountDecimals', { currency: code, digits: exponent })
          : t('sheet.errors.amount'),
          'amount',
      )
    }
    if (total <= 0) return refuse(t('sheet.errors.amount'), 'amount')
    if (total > MAX_MINOR) return refuse(t('sheet.errors.amountTooLarge'), 'amount')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(spentOn)) return refuse(t('sheet.errors.date'))
    const moneyChanged = !expense || total !== expense.amount_minor || code !== expense.currency
    // An exact split whose shares the server has not computed yet cannot be prefilled; as long as the
    // money and the method stay as they are, the saved split stays untouched.
    const uncomputed =
      expense?.split_method === 'exact' && method === 'exact' && sharesToInput(expense).length === 0
    const keepUncomputed = !!expense && uncomputed && !moneyChanged && Object.values(exact).every((v) => !v.trim())
    // Without the member list (offline) an edit never sends a split; the server would need the exact shares
    // again when the money of an exact split changes, so that edit is blocked instead of queued.
    const noMembers = !members || members.length === 0
    if (expense && noMembers && expense.split_method === 'exact' && moneyChanged) {
      return refuse(t('sheet.errors.exactNeedsConnection'))
    }
    const shares = keepUncomputed || (expense && noMembers) ? [] : buildShares(total, members ?? [], code)
    if (typeof shares === 'string') return refuse(shares)
    // The payer is sent whenever a new expense is created and whenever the payer part of an edit is sent.
    // Until the current user has loaded (offline start) there may be no payer: nothing is queued then.
    const payer = paidBy || me?.id || null
    const sendsPayer = !expense || !!(members && members.length > 0)
    if (sendsPayer && !payer) return refuse(t('sheet.errors.payer'))
    setProblem(null)
    setProblemField(null)
    if (expense) {
      const dayId = dayIdForDate(spentOn, days ?? [], trip?.start_date ?? null)
      const note2 = note.trim() || null
      const changes: Partial<ExpenseInput> = {}
      if (dayId !== expense.day_id) changes.day_id = dayId
      if (category !== expense.category) changes.category = category
      if (total !== expense.amount_minor) changes.amount_minor = total
      if (code !== expense.currency) changes.currency = code
      if (spentOn !== expense.spent_on) changes.spent_on = spentOn
      if (note2 !== (expense.note ?? null)) changes.note = note2
      // Without the member list (offline) the payer and split stay as they are.
      if (members && members.length > 0) {
        if (payer !== expense.paid_by_user_id) changes.paid_by_user_id = payer
        if (!keepUncomputed && (moneyChanged || splitChanged(expense, method, shares))) {
          changes.split_method = method
          changes.shares = shares
        }
      }
      writeUpdateExpense(db, expense.id, changes).then(onClose, () => setFailed(true))
      return
    }
    writeCreateExpense(db, tripId, {
      day_id: dayIdForDate(spentOn, days ?? [], trip?.start_date ?? null),
      booking_id: null,
      paid_by_user_id: payer,
      category,
      amount_minor: total,
      currency: code,
      spent_on: spentOn,
      note: note.trim() || null,
      split_method: method,
      shares,
    }).then(onClose, () => setFailed(true))
  }

  // Exact split: what is still to assign (positive), over-assigned (negative) or zero; null while the amounts do not parse.
  const exactLeft = (() => {
    if (method !== 'exact' || !members || members.length === 0) return null
    const code = currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(code)) return null
    const total = parsePrice(amount, code)
    if (total === null || total <= 0) return null
    let sum = 0
    for (const m of members) {
      const text = exact[m.user_id] ?? ''
      if (!text.trim()) continue
      const minor = parsePrice(text, code)
      if (minor === null) return null
      sum += minor
    }
    return { code, left: total - sum }
  })()
  // An exact split whose saved shares are still being computed may be saved untouched (all fields empty).
  const exactUntouched =
    !!expense && expense.split_method === 'exact' && sharesToInput(expense).length === 0 && Object.values(exact).every((v) => !v.trim())
  const blockSave = exactLeft !== null && exactLeft.left !== 0 && !exactUntouched

  const message = problem ?? (failed ? t('sheet.saveFailed') : null)

  // Portal to body: the desktop trip panel is a fixed stacking context that would trap the backdrop.
  return createPortal(
    <div className="budget-backdrop" data-bar={desktop ? undefined : 'true'} onClick={onClose}>
      <form
        className="budget-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={editing ? t('sheet.edit') : t('sheet.add')}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
        noValidate
      >
        <h2 className="budget-sheet__title">{editing ? t('sheet.edit') : t('sheet.add')}</h2>
        <div className="budget-sheet__row">
          <label className="budget-sheet__field budget-sheet__field--grow">
            <span className="budget-sheet__label">{t('sheet.amount')}</span>
            <input
              ref={amountRef}
              className="budget-sheet__input"
              inputMode="decimal"
              value={amount}
              aria-invalid={problemField === 'amount' || undefined}
              aria-describedby={problemField === 'amount' ? problemId : undefined}
              onChange={(e) => {
                setAmount(e.target.value)
                edited('amount')
              }}
            />
          </label>
          <label className="budget-sheet__field">
            <span className="budget-sheet__label">{t('sheet.currency')}</span>
            <input
              className="budget-sheet__input"
              ref={currencyRef}
              value={currency}
              aria-invalid={problemField === 'currency' || undefined}
              aria-describedby={problemField === 'currency' ? problemId : undefined}
              maxLength={3}
              autoCapitalize="characters"
              onChange={(e) => {
                setCurrency(e.target.value)
                edited('currency')
              }}
            />
          </label>
        </div>
        <label className="budget-sheet__field">
          <span className="budget-sheet__label">{t('sheet.category')}</span>
          <select className="budget-sheet__input" value={category} onChange={(e) => setCategory(e.target.value as Category)}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {categoryLabel(c)}
              </option>
            ))}
          </select>
        </label>
        <label className="budget-sheet__field">
          <span className="budget-sheet__label">{t('sheet.date')}</span>
          <input className="budget-sheet__input" type="date" value={spentOn} onChange={(e) => setSpentOn(e.target.value)} />
        </label>
        <label className="budget-sheet__field">
          <span className="budget-sheet__label">{t('sheet.note')}</span>
          <input className="budget-sheet__input" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
        </label>
        {members && members.length > 0 ? (
          <>
            <label className="budget-sheet__field">
              <span className="budget-sheet__label">{t('sheet.paidBy')}</span>
              <select
                className="budget-sheet__input"
                value={paidBy || me?.id || ''}
                onChange={(e) => setPaidBy(e.target.value)}
              >
                {members.map((m) => (
                  <option key={m.user_id} value={m.user_id}>
                    {memberName(m, me?.id)}
                  </option>
                ))}
              </select>
            </label>
            <fieldset className="budget-sheet__segments">
              <legend className="budget-sheet__label">{t('sheet.split')}</legend>
              {SPLITS.map((s) => (
                <label key={s} className="budget-sheet__segment">
                  <input
                    type="radio"
                    name="split"
                    className="budget-sheet__radio"
                    checked={method === s}
                    onChange={() => setMethod(s)}
                  />
                  <span className="budget-sheet__segment-label">{t(`split.${s}`)}</span>
                </label>
              ))}
            </fieldset>
            {method === 'exact' && expense?.split_method === 'exact' && sharesToInput(expense).length === 0 && (
              <p className="budget-sheet__hint">{t('sheet.exactPending')}</p>
            )}
            {method !== 'none' && (
              <ul className="budget-sheet__people">
                {members.map((m) => (
                  <li key={m.user_id} className="budget-sheet__person">
                    {method === 'equal' && (
                      <label className="budget-sheet__check">
                        <input
                          type="checkbox"
                          checked={isIncluded(m.user_id)}
                          onChange={(e) =>
                            setIncluded({
                              ...Object.fromEntries(members.map((x) => [x.user_id, isIncluded(x.user_id)])),
                              ...included,
                              [m.user_id]: e.target.checked,
                            })
                          }
                        />
                        <span>{memberName(m, me?.id)}</span>
                      </label>
                    )}
                    {method === 'shares' && (
                      <label className="budget-sheet__field">
                        <span className="budget-sheet__label">{t('sheet.weightOf', { name: name(m) })}</span>
                        <input
                          className="budget-sheet__input"
                          inputMode="numeric"
                          value={weightOf(m.user_id)}
                          onChange={(e) =>
                            setWeights({
                              ...Object.fromEntries(members.map((x) => [x.user_id, weightOf(x.user_id)])),
                              ...weights,
                              [m.user_id]: e.target.value,
                            })
                          }
                        />
                      </label>
                    )}
                    {method === 'exact' && (
                      <label className="budget-sheet__field">
                        <span className="budget-sheet__label">{t('sheet.amountFor', { name: name(m) })}</span>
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
            {exactLeft !== null && (
              <p
                role="status"
                className={exactLeft.left === 0 ? 'budget-sheet__left' : 'budget-sheet__left budget-sheet__left--off'}
              >
                {exactLeft.left === 0
                  ? t('sheet.leftDone')
                  : exactLeft.left > 0
                    ? t('sheet.leftToAssign', { amount: formatPrice(exactLeft.left, exactLeft.code) })
                    : t('sheet.overAssigned', { amount: formatPrice(-exactLeft.left, exactLeft.code) })}
              </p>
            )}
          </>
        ) : (
          <p className="budget-sheet__hint">{t('sheet.needsConnection')}</p>
        )}
        {message && (
          <p id={problemId} role="alert" className="budget-sheet__notice">
            {message}
          </p>
        )}
        <div className="budget-sheet__actions">
          <button type="button" className="budget-sheet__button budget-sheet__button--quiet" onClick={onClose}>
            {t('sheet.cancel')}
          </button>
          <button type="submit" className="budget-sheet__button" disabled={blockSave}>
            {t('sheet.save')}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  )
}
