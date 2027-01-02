import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { meQuery } from '../auth/api'
import { membersQuery, type Member } from '../trips/members/api'
import type { Expense } from './api'
import { AddExpenseSheet, type ExpensePrefill } from './AddExpenseSheet'

vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))

afterEach(() => vi.unstubAllGlobals())

describe('add expense sheet focus', () => {
  it('keeps focus in the field being edited when the parent re-renders with a new onClose', async () => {
    await db.clearAll()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const ui = (onClose: () => void) => (
      <QueryClientProvider client={client}>
        <AddExpenseSheet tripId="t1" tripCurrency="EUR" onClose={onClose} />
      </QueryClientProvider>
    )
    const { rerender } = render(ui(() => undefined))
    expect(screen.getByLabelText('Amount')).toHaveFocus()
    await userEvent.type(screen.getByLabelText('Note'), 'Din')
    rerender(ui(() => undefined))
    expect(screen.getByLabelText('Note')).toHaveFocus()
  })

  it('still closes on Escape using the latest onClose', async () => {
    await db.clearAll()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const first = vi.fn()
    const second = vi.fn()
    const ui = (onClose: () => void) => (
      <QueryClientProvider client={client}>
        <AddExpenseSheet tripId="t1" tripCurrency="EUR" onClose={onClose} />
      </QueryClientProvider>
    )
    const { rerender } = render(ui(first))
    rerender(ui(second))
    await userEvent.keyboard('{Escape}')
    expect(second).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
  })
})

describe('add expense sheet dialog focus', () => {
  async function setup(ui: (onClose: () => void) => React.ReactNode) {
    await db.clearAll()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQuery.queryKey, ME)
    return render(<QueryClientProvider client={client}>{ui(() => undefined)}</QueryClientProvider>)
  }

  it('keeps Tab inside the sheet, wrapping from the last control to the amount field', async () => {
    await setup((onClose) => <AddExpenseSheet tripId={TRIP} tripCurrency="EUR" onClose={onClose} />)
    const save = await screen.findByRole('button', { name: 'Save expense' })
    act(() => save.focus())
    await userEvent.tab()
    expect(screen.getByLabelText('Amount')).toHaveFocus()
  })

  it('wraps Shift+Tab from the amount field to the last control', async () => {
    await setup((onClose) => <AddExpenseSheet tripId={TRIP} tripCurrency="EUR" onClose={onClose} />)
    expect(screen.getByLabelText('Amount')).toHaveFocus()
    await userEvent.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Save expense' })).toHaveFocus()
  })

  it('returns focus to the button that opened the sheet when it closes', async () => {
    function Host() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Add expense</button>
          {open && <AddExpenseSheet tripId={TRIP} tripCurrency="EUR" onClose={() => setOpen(false)} />}
        </>
      )
    }
    await setup(() => <Host />)
    await userEvent.click(screen.getByRole('button', { name: 'Add expense' }))
    expect(screen.getByLabelText('Amount')).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add expense' })).toHaveFocus()
  })
})

const TRIP = 't1'
const MEMBERS: Member[] = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
  { user_id: 'u3', email: 'cy@example.com', display_name: 'Cy', role: 'editor' },
]
const ME = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en' as const, theme: 'system' as const }

async function renderSheet(opts: { expense?: Expense; date?: string; prefill?: ExpensePrefill } = {}) {
  await db.clearAll()
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'T', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'road_trip',
  } as never)
  await db.days.bulkPut([
    { id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0 },
    { id: 'd2', version: 1, deleted_at: null, trip_id: TRIP, position: 1 },
  ] as never)
  // Bo skips day 1 only.
  await db.day_absences.put({ id: 'a1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u2' })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQuery.queryKey, ME)
  client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
  render(
    <QueryClientProvider client={client}>
      <AddExpenseSheet tripId={TRIP} tripCurrency="EUR" date={opts.date} expense={opts.expense} prefill={opts.prefill} onClose={() => undefined} />
    </QueryClientProvider>,
  )
  await screen.findByRole('radio', { name: 'Equally' })
}

async function setupSplit(opts: { expense?: Expense; date?: string; prefill?: ExpensePrefill } = {}) {
  await renderSheet(opts)
  await userEvent.click(screen.getByRole('radio', { name: 'Equally' }))
}

const checked = (n: string) => (screen.getByRole('checkbox', { name: n }) as HTMLInputElement).checked

describe('default split from day participants', () => {
  it('leaves out a member who is absent on the expense date', async () => {
    await setupSplit({ date: '2026-11-10' })
    await waitFor(() => expect(checked('Bo')).toBe(false))
    expect(checked('You')).toBe(true)
    expect(checked('Cy')).toBe(true)
  })

  it('falls back to everyone when every member is absent on the expense date', async () => {
    await renderSheet({ date: '2026-11-10' })
    await db.day_absences.bulkPut([
      { id: 'a2', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u1' },
      { id: 'a3', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u3' },
    ] as never)
    await userEvent.click(screen.getByRole('radio', { name: 'Equally' }))
    await waitFor(() => expect(checked('You')).toBe(true))
    expect(checked('Bo')).toBe(true)
    expect(checked('Cy')).toBe(true)
  })

  it('splits between everyone when the date has no trip day', async () => {
    await setupSplit({ date: '2026-11-12' })
    expect(checked('Bo')).toBe(true)
  })

  it('re-applies the default when the date changes before the split was touched', async () => {
    await setupSplit({ date: '2026-11-10' })
    await waitFor(() => expect(checked('Bo')).toBe(false))
    await userEvent.clear(screen.getByLabelText('Date'))
    await userEvent.type(screen.getByLabelText('Date'), '2026-11-11')
    await waitFor(() => expect(checked('Bo')).toBe(true))
  })

  it('keeps the users own split when the date changes afterwards', async () => {
    await setupSplit({ date: '2026-11-10' })
    await waitFor(() => expect(checked('Bo')).toBe(false))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Cy' }))
    await userEvent.clear(screen.getByLabelText('Date'))
    await userEvent.type(screen.getByLabelText('Date'), '2026-11-11')
    await waitFor(() => expect((screen.getByLabelText('Date') as HTMLInputElement).value).toBe('2026-11-11'))
    expect(checked('Bo')).toBe(false)
    expect(checked('Cy')).toBe(false)
  })

  it('keeps the split of an existing expense on edit', async () => {
    const expense = {
      id: 'e1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
      category: 'food', amount_minor: 3000, currency: 'EUR', amount_trip_minor: 3000, fx_rate: '1',
      spent_on: '2026-11-10', note: null, split_method: 'equal',
      shares: [{ user_id: 'u1' }, { user_id: 'u2' }, { user_id: 'u3' }], created_at: '', updated_at: '',
    } as unknown as Expense
    await setupSplit({ expense })
    expect(checked('Bo')).toBe(true)
    expect(checked('You')).toBe(true)
  })
})

describe('editing sends only changed fields', () => {
  const base = {
    id: 'e1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
    category: 'food', amount_minor: 3000, currency: 'USD', amount_trip_minor: 2800, fx_rate: '0.93',
    spent_on: '2026-11-10', note: null, split_method: 'equal',
    shares: [{ user_id: 'u1' }, { user_id: 'u2' }], created_at: '', updated_at: '',
  } as unknown as Expense

  async function open(expense: Expense) {
    await renderSheet({ expense })
    await db.expenses.put(expense as never)
  }
  const queued = async () => (await db.outbox.get('expenses:e1'))?.data

  it('queues only the note for a note-only edit', async () => {
    await open(base)
    await userEvent.type(screen.getByLabelText('Note'), 'lunch')
    await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect(await queued()).toEqual({ note: 'lunch' }))
  })

  it('sends the split with the amount when the amount changes', async () => {
    await open(base)
    await userEvent.clear(screen.getByLabelText('Amount'))
    await userEvent.type(screen.getByLabelText('Amount'), '40')
    await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))
    await waitFor(async () =>
      expect(await queued()).toEqual({
        amount_minor: 4000,
        split_method: 'equal',
        shares: [{ user_id: 'u1' }, { user_id: 'u2' }],
      }),
    )
  })

  it('keeps an exact split with uncomputed shares editable without re-entering amounts', async () => {
    await open({
      ...base,
      amount_trip_minor: null,
      fx_rate: null,
      split_method: 'exact',
      shares: [
        { user_id: 'u1', share_minor: null, weight: null },
        { user_id: 'u2', share_minor: null, weight: null },
      ],
    } as unknown as Expense)
    expect(screen.getByText(/still being calculated/)).toBeTruthy()
    await userEvent.type(screen.getByLabelText('Note'), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect(await queued()).toEqual({ note: 'x' }))
  })
})

describe('payer is required before anything is queued', () => {
  async function renderWhileMeLoads() {
    await db.clearAll()
    // The current user never resolves, like a slow or offline start; the members are already known.
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)))
    await db.trips.put({
      id: TRIP, version: 1, deleted_at: null, title: 'T', start_date: '2026-11-10', end_date: '2026-11-12',
      travel_style: 'road_trip',
    } as never)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
    render(
      <QueryClientProvider client={client}>
        <AddExpenseSheet tripId={TRIP} tripCurrency="EUR" date="2026-11-10" onClose={() => undefined} />
      </QueryClientProvider>,
    )
    await screen.findByRole('radio', { name: 'Not split' })
  }

  it('does not queue a create with a null payer while the current user is still loading', async () => {
    await renderWhileMeLoads()
    await userEvent.type(screen.getByLabelText('Amount'), '12.50')
    await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('editing an exact split without the member list', () => {
  const exactExpense = {
    id: 'e1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
    category: 'food', amount_minor: 3000, currency: 'EUR', amount_trip_minor: 3000, fx_rate: '1',
    spent_on: '2026-11-10', note: null, split_method: 'exact',
    shares: [
      { user_id: 'u1', share_minor: 1000, weight: null },
      { user_id: 'u2', share_minor: 2000, weight: null },
    ],
    created_at: '', updated_at: '',
  } as unknown as Expense

  async function openOffline() {
    await db.clearAll()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    await db.trips.put({
      id: TRIP, version: 1, deleted_at: null, title: 'T', start_date: '2026-11-10', end_date: '2026-11-12',
      travel_style: 'road_trip',
    } as never)
    await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0 } as never)
    await db.expenses.put(exactExpense as never)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQuery.queryKey, ME)
    render(
      <QueryClientProvider client={client}>
        <AddExpenseSheet tripId={TRIP} tripCurrency="EUR" expense={exactExpense} onClose={() => undefined} />
      </QueryClientProvider>,
    )
    await screen.findByText(/needs a connection/)
  }

  it('blocks an amount change with an explanation instead of queueing an update the server rejects', async () => {
    await openOffline()
    await userEvent.clear(screen.getByLabelText('Amount'))
    await userEvent.type(screen.getByLabelText('Amount'), '40')
    await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/exact split/)
    expect(await db.outbox.count()).toBe(0)
  })

  it('still queues a note-only edit', async () => {
    await openOffline()
    await userEvent.type(screen.getByLabelText('Note'), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect((await db.outbox.get('expenses:e1'))?.data).toEqual({ note: 'x' }))
  })
})

describe('add expense sheet layering', () => {
  it('renders into document.body so a fixed panel ancestor cannot trap it', async () => {
    await db.clearAll()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <div data-testid="panel" style={{ position: 'fixed', zIndex: 2 }}>
          <AddExpenseSheet tripId="t1" tripCurrency="EUR" onClose={() => undefined} />
        </div>
      </QueryClientProvider>,
    )
    const dialog = screen.getByRole('dialog')
    expect(screen.getByTestId('panel').contains(dialog)).toBe(false)
    expect(dialog.parentElement?.parentElement).toBe(document.body)
  })
})

describe('prefill', () => {
  const prefill: ExpensePrefill = { amountMinor: 1252, category: 'fuel', note: 'Fuel estimate' }

  it('starts the amount, category, note and date from the prefill', async () => {
    await renderSheet({ prefill, date: '2026-11-11' })
    expect(screen.getByLabelText('Amount')).toHaveValue('12.52')
    expect(screen.getByLabelText('Category')).toHaveValue('fuel')
    expect(screen.getByLabelText('Note')).toHaveValue('Fuel estimate')
    expect(screen.getByLabelText('Date')).toHaveValue('2026-11-11')
  })

  it('still defaults the split to the days participants', async () => {
    await setupSplit({ prefill, date: '2026-11-10' })
    await waitFor(() => expect(checked('Bo')).toBe(false))
    expect(checked('You')).toBe(true)
  })
})

describe('currency and amount checks before anything is written', () => {
  async function renderFor(tripCurrency: string) {
    await db.clearAll()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    await db.trips.put({
      id: TRIP, version: 1, deleted_at: null, title: 'T', start_date: '2026-11-10', end_date: '2026-11-12',
      travel_style: 'road_trip', currency: tripCurrency,
    } as never)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(meQuery.queryKey, ME)
    client.setQueryData(membersQuery(TRIP).queryKey, MEMBERS)
    const onClose = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <AddExpenseSheet tripId={TRIP} tripCurrency={tripCurrency} date="2026-11-10" onClose={onClose} />
      </QueryClientProvider>,
    )
    await screen.findByRole('radio', { name: 'Not split' })
    return onClose
  }

  async function fill(amount: string, currency?: string, note = 'Pho') {
    await userEvent.type(screen.getByLabelText('Amount'), amount)
    if (currency) {
      await userEvent.clear(screen.getByLabelText('Currency'))
      await userEvent.type(screen.getByLabelText('Currency'), currency)
    }
    await userEvent.type(screen.getByLabelText('Note'), note)
    await userEvent.click(screen.getByRole('button', { name: 'Save expense' }))
  }

  it('refuses a foreign currency without an ECB rate, keeps every input and writes nothing', async () => {
    const onClose = await renderFor('EUR')
    await fill('120000', 'VND')
    expect((await screen.findByRole('alert')).textContent).toBe(
      "There is no exchange rate for VND, so this can't be converted. Enter the amount in the trip currency, EUR.",
    )
    expect(onClose).not.toHaveBeenCalled()
    expect((screen.getByLabelText('Amount') as HTMLInputElement).value).toBe('120000')
    expect((screen.getByLabelText('Currency') as HTMLInputElement).value).toBe('VND')
    expect((screen.getByLabelText('Note') as HTMLInputElement).value).toBe('Pho')
    expect(await db.outbox.count()).toBe(0)
  })

  it('ties a refusal to its input: invalid, described, focused, and cleared when that input is edited', async () => {
    await renderFor('EUR')
    await fill('120000', 'VND')
    const alert = await screen.findByRole('alert')
    const currency = screen.getByLabelText('Currency')
    expect(currency).toHaveAttribute('aria-invalid', 'true')
    expect(currency).toHaveAttribute('aria-describedby', alert.id)
    expect(currency).toHaveFocus()
    expect(screen.getByLabelText('Amount')).not.toHaveAttribute('aria-invalid')
    await userEvent.type(screen.getByLabelText('Amount'), '0')
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await userEvent.clear(currency)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(currency).not.toHaveAttribute('aria-invalid')
  })

  it('marks the amount input for an amount above the limit and focuses it', async () => {
    await renderFor('EUR')
    await fill('20000000.01')
    const alert = await screen.findByRole('alert')
    const amount = screen.getByLabelText('Amount')
    expect(amount).toHaveAttribute('aria-invalid', 'true')
    expect(amount).toHaveAttribute('aria-describedby', alert.id)
    expect(amount).toHaveFocus()
    await userEvent.type(amount, '1')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('refuses a convertible currency on a trip whose own currency has no rate', async () => {
    await renderFor('VND')
    await fill('5', 'EUR')
    expect((await screen.findByRole('alert')).textContent).toContain('no exchange rate for VND')
    expect(await db.outbox.count()).toBe(0)
  })

  it('saves an expense in the trips own currency although the ECB has no rate for it', async () => {
    const onClose = await renderFor('VND')
    await fill('120000')
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    const [entry] = await db.outbox.toArray()
    expect(entry.data).toMatchObject({ currency: 'VND', amount_minor: 120000 })
  })

  it('refuses an unknown currency code like XYZ', async () => {
    await renderFor('EUR')
    await fill('5', 'XYZ')
    expect((await screen.findByRole('alert')).textContent).toContain('no exchange rate for XYZ')
    expect(await db.outbox.count()).toBe(0)
  })

  it('refuses an amount above the server limit and keeps the input', async () => {
    const onClose = await renderFor('EUR')
    await fill('20000000.01')
    expect((await screen.findByRole('alert')).textContent).toBe('This amount is too large.')
    expect((screen.getByLabelText('Amount') as HTMLInputElement).value).toBe('20000000.01')
    expect(onClose).not.toHaveBeenCalled()
    expect(await db.outbox.count()).toBe(0)
  })

  it('accepts the largest amount the server takes', async () => {
    const onClose = await renderFor('EUR')
    await fill('20000000')
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('says how many decimals the currency allows instead of rounding', async () => {
    await renderFor('JPY')
    await fill('12.5')
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('JPY has no decimals. Enter a whole number.')
    expect(screen.getByLabelText('Amount')).toHaveAttribute('aria-describedby', alert.id)
    expect(await db.outbox.count()).toBe(0)
  })
})
