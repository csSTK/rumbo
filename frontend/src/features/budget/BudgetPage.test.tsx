import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { db } from '../../shared/offline/db'
import { membersKey } from '../trips/members/storedMembers'
import { formatPrice } from '../bookings/api'
import { LAZY_CHUNK_TIMEOUT, LOCAL_WRITE_TIMEOUT } from '../../test/waits'
// Tests with a scoped wait get a per-test budget of twice the largest wait (Vitest's default cap is 5 s), so the wait's own error surfaces.

const TRIP = '11111111-1111-4111-8111-111111111111'
const ME = { id: 'u1', email: 'ada@example.com', display_name: null }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]
type Role = 'owner' | 'editor' | 'viewer'

function expense(id: string, over: Record<string, unknown> = {}) {
  return {
    id, version: 1, deleted_at: null, trip_id: TRIP, day_id: null, booking_id: null, paid_by_user_id: 'u1',
    category: 'food', amount_minor: 4200, currency: 'EUR', amount_trip_minor: 4200, fx_rate: '1',
    spent_on: '2026-11-10', note: 'Dinner', split_method: 'none', shares: [],
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...over,
  }
}

async function setup(role: Role, rows: Record<string, unknown>[] = [], budget = 6000, budgetCurrency = 'EUR') {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'road_trip', currency: 'EUR', daily_budget_minor: budget, daily_budget_currency: budgetCurrency,
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role })
  await db.days.bulkPut([
    { id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null },
    { id: 'd2', version: 1, deleted_at: null, trip_id: TRIP, position: 1, title: null, notes: null, overnight_stop_id: null },
  ])
  await db.expenses.bulkPut(rows as never)
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [path] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const PATH = `/trips/${TRIP}/budget`

describe('budget in the desktop panel', () => {
  it('renders inside the shell panel without a back-to-trip link', async () => {
    await setup('owner', [expense('e1')])
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    renderAt(`/trips/${TRIP}/budget`)
    await screen.findByRole('heading', { name: 'Budget', level: 1 }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(document.querySelector('.trip-shell__panel .budget')).toHaveAttribute('data-layout', 'desktop')
    expect(screen.queryByRole('link', { name: 'Back to trip' })).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('expense sheet on a phone', () => {
  it('floats above the tab bar via the phone backdrop, and not on desktop', async () => {
    await setup('owner')
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }))
    await screen.findByRole('dialog', { name: 'Add expense' })
    expect(document.querySelector('.budget-backdrop')).toHaveAttribute('data-bar', 'true')
    const css = readFileSync(resolve(__dirname, 'budget.css'), 'utf8')
    expect(css).toMatch(/\.budget-backdrop\[data-bar='true'\]\s*\{\s*padding-bottom: var\(--size-bar-clearance\)/)
  })
})

describe('budget list', () => {
  it('shows spent vs the daily budget per trip day and lists expenses with their category', async () => {
    await setup('owner', [expense('e1'), expense('e2', { category: 'fuel', note: 'Diesel', amount_minor: 1000, amount_trip_minor: 1000 })])
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(await within(day).findByText(/52.*of.*120/)).toBeInTheDocument()
    expect(within(day).getByText('Dinner')).toBeInTheDocument()
    expect(within(day).getByText('Food')).toBeInTheDocument()
    expect(within(day).getByText('Fuel')).toBeInTheDocument()
  })

  it('shows who paid on each card, with you for the current user', async () => {
    await setup('owner', [expense('e1'), expense('e2', { note: 'Fuel', paid_by_user_id: 'u2' })])
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(await within(day).findByText('Paid by you')).toBeInTheDocument()
    expect(within(day).getByText('Paid by Bo')).toBeInTheDocument()
  })

  it('says someone paid when the former members are not known', async () => {
    await setup('owner', [expense('e1', { note: 'Fuel', paid_by_user_id: 'u9' })])
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(await within(day).findByText('Paid by someone')).toBeInTheDocument()
  })

  it('names a former member who paid, and in the balances', async () => {
    await setup('owner', [expense('e1', { note: 'Fuel', paid_by_user_id: 'u9', split_method: 'equal', amount_minor: 1000, amount_trip_minor: 1000, shares: [{ user_id: 'u9', share_minor: 500, weight: null }, { user_id: 'u1', share_minor: 500, weight: null }] })])
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
        if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
        if (url === `/api/trips/${TRIP}/former-members`) return Promise.resolve(Response.json([{ user_id: 'u9', name: 'Zed' }]))
        return Promise.reject(new Error(`unexpected ${url}`))
      }),
    )
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(await within(day).findByText('Paid by Zed (former member)')).toBeInTheDocument()
    const balances = await screen.findByRole('region', { name: 'Balances' })
    expect(await within(balances).findByText(/Zed \(former member\)/)).toBeInTheDocument()
  })

  it('spreads a linked hotel over its nights and notes it on the card', async () => {
    await setup('owner', [
      expense('h', { booking_id: 'b1', category: 'accommodation', note: 'Hotel Sol', amount_minor: 30000, amount_trip_minor: 30000 }),
    ])
    await db.bookings.put({
      id: 'b1', version: 1, deleted_at: null, trip_id: TRIP, stop_id: null, type: 'accommodation', provider: 'Hotel Sol',
      confirmation_code: null, starts_at: '2026-11-10T14:00:00Z', ends_at: '2026-11-13T09:00:00Z', timezone: 'Europe/Lisbon',
      start_place_id: null, end_place_id: null, price_minor: 30000, currency: 'EUR', details: {}, has_attachment: false, source: 'manual',
    } as never)
    renderAt(PATH)
    const day1 = await screen.findByRole('region', { name: /^Day 1/ })
    expect(await within(day1).findByText('Spread over 3 nights')).toBeInTheDocument()
    expect(await within(day1).findByText(/100.*of.*120/)).toBeInTheDocument()
    const day2 = screen.getByRole('region', { name: /^Day 2/ })
    expect(within(day2).getByText('Night 2 of 3')).toBeInTheDocument()
    expect(await within(day2).findByText(/100.*of.*120/)).toBeInTheDocument()
  })

  it('marks a day over budget', async () => {
    await setup('owner', [expense('e1', { amount_minor: 13000, amount_trip_minor: 13000 })])
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(await within(day).findByText(/over budget/i)).toBeInTheDocument()
  })

  it('compares a day with the budget times the members joining it', async () => {
    await setup('owner', [expense('e1'), expense('e2', { spent_on: '2026-11-11' })])
    await db.day_absences.put({ id: 'a1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u2' } as never)
    renderAt(PATH)
    const day1 = await screen.findByRole('region', { name: /^Day 1/ })
    const day2 = await screen.findByRole('region', { name: /^Day 2/ })
    expect(await within(day2).findByText(/42.*of.*120/)).toBeInTheDocument()
    expect(await within(day1).findByText(/42.*of.*60/)).toBeInTheDocument()
  })

  it('does not call a day over budget when its spend fits the budget of all joining members', async () => {
    await setup('owner', [expense('e1', { amount_minor: 10000, amount_trip_minor: 10000 })])
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(await within(day).findByText(/100.*of.*120/)).toBeInTheDocument()
    expect(within(day).queryByText(/over budget/i)).not.toBeInTheDocument()
  })

  it('shows only the spend and no limit on a day nobody joins', async () => {
    await setup('owner', [expense('e1')])
    await db.day_absences.bulkPut([
      { id: 'a1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u1' },
      { id: 'a2', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u2' },
    ] as never)
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    await waitFor(() => expect(within(day).queryByText(/of.*60|of.*120/)).not.toBeInTheDocument())
    expect(within(day).queryByText(/over budget/i)).not.toBeInTheDocument()
    expect(within(day).getAllByText(/42/).length).toBeGreaterThan(0)
  })

  it('falls back to one budget when the member list is neither fetched nor stored', async () => {
    await setup('owner', [expense('e1')])
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(await within(day).findByText(/42.*of.*60/)).toBeInTheDocument()
  })

  it('never shows a one-person limit or over budget on any render of a two-member trip', async () => {
    await setup('owner', [expense('e1', { amount_minor: 10000, amount_trip_minor: 10000 })])
    await db.setMeta(membersKey(TRIP), MEMBERS)
    const seen: string[] = []
    const observer = new MutationObserver(() => seen.push(document.body.textContent ?? ''))
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    await within(day).findByText(/100.*of.*120/)
    observer.disconnect()
    // The day's own spend only: My summary rightly compares my share with one person's budget ('of €60.00').
    expect(seen.filter((text) => /€100\.00 of €60|over budget/i.test(text))).toEqual([])
  })

  it('labels the budget chip per person', async () => {
    await setup('owner', [expense('e1')])
    renderAt(PATH)
    expect(await screen.findByText(/Daily budget per person/)).toBeInTheDocument()
  })

  it('shows a foreign-currency expense in its own currency, not yet in the totals', async () => {
    await setup('owner', [expense('e1', { currency: 'NOK', amount_minor: 50000, amount_trip_minor: null })])
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(within(day).getByText(/NOK/)).toBeInTheDocument()
    expect(within(day).getByText(/converted after sync/i)).toBeInTheDocument()
  })

  it('shows an empty state', async () => {
    await setup('owner')
    renderAt(PATH)
    expect(await screen.findByText('No expenses yet.')).toBeInTheDocument()
  })

  it('hides add and delete for viewers', async () => {
    await setup('viewer', [expense('e1')])
    renderAt(PATH)
    await screen.findByText('Dinner')
    expect(screen.queryByRole('button', { name: 'Add expense' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Delete/ })).not.toBeInTheDocument()
  })

  it('marks no budget on dates outside the trip days', async () => {
    await setup('owner', [expense('e1', { spent_on: '2026-11-20', amount_minor: 7000, amount_trip_minor: 7000 })])
    renderAt(PATH)
    const group = await screen.findByRole('region', { name: /20/ })
    expect(within(group).queryByText(/of.*60/)).not.toBeInTheDocument()
    expect(within(group).queryByText(/over budget/i)).not.toBeInTheDocument()
    expect(within(group).getAllByText(/70/).length).toBeGreaterThan(0)
  })

  it('asks before deleting and keeps the expense on cancel', async () => {
    await setup('owner', [expense('e1')])
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Dinner' }))
    const dialog = await screen.findByRole('alertdialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByText('Dinner')).toBeInTheDocument()
    expect(await db.outbox.count()).toBe(0)
  })

  it('queues a delete after confirming', async () => {
    await setup('owner', [expense('e1')])
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Dinner' }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(async () => expect(await db.outbox.get('expenses:e1')).toMatchObject({ deleted: true }))
    await waitFor(() => expect(screen.queryByText('Dinner')).not.toBeInTheDocument())
  })
})

describe('edit expense', () => {
  async function openEdit(label = 'Edit Dinner') {
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: label }))
    return screen.findByRole('dialog', { name: 'Edit expense' })
  }

  it('hides Edit for viewers', async () => {
    await setup('viewer', [expense('e1')])
    renderAt(PATH)
    await screen.findByText('Dinner')
    expect(screen.queryByRole('button', { name: /^Edit/ })).not.toBeInTheDocument()
  })

  it('prefills the sheet from the expense', async () => {
    await setup('owner', [expense('e1', { category: 'fuel', note: 'Diesel', amount_minor: 1250, amount_trip_minor: 1250 })])
    const sheet = await openEdit('Edit Diesel')
    expect(within(sheet).getByLabelText('Amount')).toHaveValue('12.50')
    expect(within(sheet).getByLabelText('Currency')).toHaveValue('EUR')
    expect(within(sheet).getByLabelText('Category')).toHaveValue('fuel')
    expect(within(sheet).getByLabelText('Date')).toHaveValue('2026-11-10')
    expect(within(sheet).getByLabelText('Note')).toHaveValue('Diesel')
  })

  it('saves changes to the outbox as an update and shows them', async () => {
    await setup('owner', [expense('e1', { version: 4 })])
    const sheet = await openEdit()
    const amount = within(sheet).getByLabelText('Amount')
    await userEvent.clear(amount)
    await userEvent.type(amount, '20')
    await userEvent.selectOptions(within(sheet).getByLabelText('Category'), 'activities')
    const note = within(sheet).getByLabelText('Note')
    await userEvent.clear(note)
    await userEvent.type(note, 'Museum')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const entry = await db.outbox.get('expenses:e1')
    expect(entry).toMatchObject({ base_version: 4, deleted: false })
    expect(entry?.data).toMatchObject({ amount_minor: 2000, category: 'activities', note: 'Museum' })
    expect(entry?.data).not.toHaveProperty('trip_id')
    expect(entry?.data).not.toHaveProperty('currency')
    expect(entry?.data).not.toHaveProperty('spent_on')
    expect(await screen.findByText('Museum')).toBeInTheDocument()
    expect(screen.queryByText('Dinner')).not.toBeInTheDocument()
  })

  it('changes the split of a split expense', async () => {
    const shares = [{ user_id: 'u1', share_minor: 2100, weight: null }, { user_id: 'u2', share_minor: 2100, weight: null }]
    await setup('owner', [expense('e1', { split_method: 'equal', shares })])
    const sheet = await openEdit()
    expect(await within(sheet).findByLabelText('Equally')).toBeChecked()
    await userEvent.click(within(sheet).getByRole('checkbox', { name: 'Bo' }))
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(async () =>
      expect((await db.outbox.get('expenses:e1'))?.data).toMatchObject({ split_method: 'equal', shares: [{ user_id: 'u1' }] }),
    )
  })

  it('shows a member left out of a shares split with weight 0', async () => {
    const shares = [{ user_id: 'u1', share_minor: 4200, weight: 1 }]
    await setup('owner', [expense('e1', { split_method: 'shares', shares })])
    const sheet = await openEdit()
    expect(await within(sheet).findByLabelText('Weight of Bo')).toHaveValue('0')
    expect(within(sheet).getByLabelText('Weight of Ada')).toHaveValue('1')
  })

  it('rejects a bad amount without saving', async () => {
    await setup('owner', [expense('e1')])
    const sheet = await openEdit()
    await userEvent.clear(within(sheet).getByLabelText('Amount'))
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    expect(await within(sheet).findByRole('alert')).toHaveTextContent(/amount/i)
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('add expense sheet', () => {
  async function open() {
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }))
    return screen.findByRole('dialog', { name: 'Add expense' })
  }

  it('starts the date on today in the trip zone, like Today, not the device date', async () => {
    // The device zone is pinned to UTC for this test: no instant can differ from every device zone (-12..+14),
    // since the trip zone's date always falls between the device dates of those zones.
    // 11:30 UTC on Nov 10 is 00:30 on Nov 11 in Auckland (UTC+13), a trip day, but still Nov 10 on the device.
    const deviceTz = process.env.TZ
    process.env.TZ = 'UTC'
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-10T11:30:00Z'))
    try {
      await setup('owner')
      await db.places.put({ id: 'p-auck', version: 1, deleted_at: null, name: 'Auckland', longitude: 174.76, latitude: -36.85, country_code: 'NZ', timezone: 'Pacific/Auckland' } as never)
      await db.stops.put({ id: 's1', version: 1, deleted_at: null, day_id: 'd2', position: 0, place_id: 'p-auck', kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual' } as never)
      const sheet = await open()
      expect(within(sheet).getByLabelText('Date')).toHaveValue('2026-11-11')
    } finally {
      vi.useRealTimers()
      if (deviceTz === undefined) delete process.env.TZ
      else process.env.TZ = deviceTz
    }
  })

  it('saves an unsplit expense in the trip currency to the outbox and shows it', async () => {
    await setup('owner')
    const sheet = await open()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '12,50')
    await userEvent.selectOptions(within(sheet).getByLabelText('Category'), 'fuel')
    await userEvent.type(within(sheet).getByLabelText('Note'), 'Diesel')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const [entry] = await db.outbox.toArray()
    expect(entry).toMatchObject({ table: 'expenses', base_version: null })
    expect(entry.data).toMatchObject({
      trip_id: TRIP, amount_minor: 1250, currency: 'EUR', category: 'fuel', note: 'Diesel', paid_by_user_id: 'u1',
      split_method: 'none', shares: [],
    })
    expect(await screen.findByText('Diesel')).toBeInTheDocument()
  })

  it('sends the chosen currency and splits equally among the checked members', async () => {
    await setup('owner')
    const sheet = await open()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '500')
    await userEvent.clear(within(sheet).getByLabelText('Currency'))
    await userEvent.type(within(sheet).getByLabelText('Currency'), 'nok')
    await userEvent.click(await within(sheet).findByLabelText('Equally'))
    await userEvent.click(await within(sheet).findByLabelText('Bo'))
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(1))
    const [entry] = await db.outbox.toArray()
    expect(entry.data).toMatchObject({ amount_minor: 50000, currency: 'NOK', split_method: 'equal', shares: [{ user_id: 'u1' }] })
  })

  it('sends weights for a split by shares', async () => {
    await setup('owner')
    const sheet = await open()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '90')
    await userEvent.click(await within(sheet).findByLabelText('By shares'))
    await userEvent.clear(await within(sheet).findByLabelText('Weight of Bo'))
    await userEvent.type(within(sheet).getByLabelText('Weight of Bo'), '2')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(1))
    const [entry] = await db.outbox.toArray()
    expect(entry.data).toMatchObject({
      split_method: 'shares',
      shares: [{ user_id: 'u1', weight: 1 }, { user_id: 'u2', weight: 2 }],
    })
  })

  it('leaves a member out of a shares split with weight 0', async () => {
    await setup('owner')
    const sheet = await open()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '90')
    await userEvent.click(await within(sheet).findByLabelText('By shares'))
    await userEvent.clear(await within(sheet).findByLabelText('Weight of Bo'))
    await userEvent.type(within(sheet).getByLabelText('Weight of Bo'), '0')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(1))
    const [entry] = await db.outbox.toArray()
    expect(entry.data).toMatchObject({ split_method: 'shares', shares: [{ user_id: 'u1', weight: 1 }] })
    expect((entry.data as { shares: unknown[] }).shares).toHaveLength(1)
  })

  it('needs at least one member with a weight in a shares split', async () => {
    await setup('owner')
    const sheet = await open()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '90')
    await userEvent.click(await within(sheet).findByLabelText('By shares'))
    await userEvent.clear(await within(sheet).findByLabelText('Weight of Bo'))
    await userEvent.type(within(sheet).getByLabelText('Weight of Bo'), '0')
    await userEvent.clear(within(sheet).getByLabelText('Weight of Ada'))
    await userEvent.type(within(sheet).getByLabelText('Weight of Ada'), '0')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    expect(await within(sheet).findByRole('alert')).toHaveTextContent(/at least one/i)
    expect(await db.outbox.count()).toBe(0)
  })

  it('shows what is left to assign for an exact split and blocks saving until it is zero', async () => {
    await setup('owner')
    const sheet = await open()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '10')
    await userEvent.click(await within(sheet).findByLabelText('Exact amounts'))
    await userEvent.type(await within(sheet).findByLabelText('Amount for Ada'), '4')
    expect(within(sheet).getByRole('status')).toHaveTextContent(/left to assign.*6/i)
    await userEvent.type(within(sheet).getByLabelText('Amount for Bo'), '7')
    expect(within(sheet).getByRole('status')).toHaveTextContent(/over-assigned by.*1/i)
    expect(within(sheet).getByRole('button', { name: 'Save expense' })).toBeDisabled()
    expect(await db.outbox.count()).toBe(0)
    await userEvent.clear(within(sheet).getByLabelText('Amount for Bo'))
    await userEvent.type(within(sheet).getByLabelText('Amount for Bo'), '6')
    expect(within(sheet).getByRole('status')).toHaveTextContent(/everything is assigned/i)
    expect(within(sheet).getByRole('button', { name: 'Save expense' })).toBeEnabled()
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(1))
    const [entry] = await db.outbox.toArray()
    expect(entry.data).toMatchObject({
      split_method: 'exact', shares: [{ user_id: 'u1', amount_minor: 400 }, { user_id: 'u2', amount_minor: 600 }],
    })
  })

  it('rejects an empty amount', async () => {
    await setup('owner')
    const sheet = await open()
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    expect(await within(sheet).findByRole('alert')).toHaveTextContent(/amount/i)
    expect(await db.outbox.count()).toBe(0)
  })

  it('links the expense to the trip day of its date', async () => {
    await setup('owner')
    const sheet = await open()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '3')
    await userEvent.clear(within(sheet).getByLabelText('Date'))
    await userEvent.type(within(sheet).getByLabelText('Date'), '2026-11-11')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(1))
    expect((await db.outbox.toArray())[0].data).toMatchObject({ spent_on: '2026-11-11', day_id: 'd2' })
  })
})

function split(id: string, over: Record<string, unknown> = {}) {
  return expense(id, {
    amount_minor: 1000, amount_trip_minor: 1000, split_method: 'equal',
    shares: [{ user_id: 'u1', share_minor: 500, weight: null }, { user_id: 'u2', share_minor: 500, weight: null }],
    ...over,
  })
}

function settlement(id: string, over: Record<string, unknown> = {}) {
  return {
    id, version: 1, deleted_at: null, trip_id: TRIP, from_user_id: 'u2', to_user_id: 'u1', amount_minor: 200,
    currency: 'EUR', settled_on: '2026-11-11', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...over,
  }
}

describe('balances and settle up', () => {
  it('shows who owes whom and the suggested transfer', async () => {
    await setup('owner', [split('e1')])
    renderAt(PATH)
    // First balances render of the test: waits for the settlements read and the members fetch, so it gets the longer budget.
    const balances = await screen.findByRole('region', { name: 'Balances' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(await within(balances).findByText(/You/)).toBeInTheDocument()
    expect(within(balances).getByText(/gets back/i)).toBeInTheDocument()
    expect(within(balances).getByText(/owes/i)).toBeInTheDocument()
    const suggestions = screen.getByRole('region', { name: 'Settle up' })
    expect(within(suggestions).getByText(/Bo pays you/)).toBeInTheDocument()
    expect(within(suggestions).getByText(formatPrice(500, 'EUR'))).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('says everyone is settled when there is nothing to pay', async () => {
    await setup('owner', [split('e1')])
    await db.settlements.put(settlement('s1', { amount_minor: 500 }) as never)
    renderAt(PATH)
    expect(await screen.findByText(/all settled/i, {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('records a settlement from a suggestion and shows it in the list', async () => {
    await setup('owner', [split('e1')])
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: /^Mark as settled: Bo pays you$/ }, { timeout: LAZY_CHUNK_TIMEOUT }))
    await waitFor(async () => expect(await db.outbox.get(`settlements:${(await db.settlements.toArray())[0]?.id}`)).toBeTruthy())
    const [entry] = await db.outbox.toArray()
    expect(entry).toMatchObject({ table: 'settlements', base_version: null })
    expect(entry.data).toMatchObject({ trip_id: TRIP, from_user_id: 'u2', to_user_id: 'u1', amount_minor: 500 })
    const list = await screen.findByRole('region', { name: 'Settlements' })
    expect(within(list).getByText(/Bo paid you/)).toBeInTheDocument()
    expect(await screen.findByText(/all settled/i)).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('dates a recorded settlement with the trip-zone day, like the add-expense default', async () => {
    // The device zone is pinned to UTC: 11:30 UTC on 10 Nov is already 11 Nov in Auckland (a trip day).
    const deviceTz = process.env.TZ
    process.env.TZ = 'UTC'
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-10T11:30:00Z'))
    try {
      await setup('owner', [split('e1')])
      await db.places.put({ id: 'p-auck', version: 1, deleted_at: null, name: 'Auckland', longitude: 174.76, latitude: -36.85, country_code: 'NZ', timezone: 'Pacific/Auckland' } as never)
      await db.stops.put({ id: 's1', version: 1, deleted_at: null, day_id: 'd2', position: 0, place_id: 'p-auck', kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual' } as never)
      renderAt(PATH)
      await userEvent.click(await screen.findByRole('button', { name: /^Mark as settled: Bo pays you$/ }, { timeout: LAZY_CHUNK_TIMEOUT }))
      await waitFor(async () => expect((await db.outbox.toArray())[0]?.data).toMatchObject({ settled_on: '2026-11-11' }))
    } finally {
      vi.useRealTimers()
      if (deviceTz === undefined) delete process.env.TZ
      else process.env.TZ = deviceTz
    }
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('undoes a recorded settlement', async () => {
    await setup('owner', [split('e1')])
    await db.settlements.put(settlement('s1') as never)
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: /^Undo settlement: Bo paid you$/ }, { timeout: LAZY_CHUNK_TIMEOUT }))
    await waitFor(async () => expect(await db.outbox.get('settlements:s1')).toMatchObject({ deleted: true }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Settlements' })).not.toBeInTheDocument())
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('is read-only for viewers', async () => {
    await setup('viewer', [split('e1')])
    await db.settlements.put(settlement('s1') as never)
    renderAt(PATH)
    await screen.findByRole('region', { name: 'Settlements' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.getByRole('region', { name: 'Settle up' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Mark as settled/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Undo settlement/ })).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('hides the section for a trip with only personal expenses, shows it once a settlement exists', async () => {
    await setup('owner', [expense('e1')])
    renderAt(PATH)
    await screen.findByText('Dinner')
    expect(screen.queryByRole('region', { name: 'Balances' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Settlements' })).not.toBeInTheDocument()
    await db.settlements.put(settlement('s1') as never)
    expect(await screen.findByRole('region', { name: 'Settlements' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Balances' })).toBeInTheDocument()
  })

  it('notes split expenses the server has not converted yet', async () => {
    await setup('owner', [split('e1'), split('e2', { amount_trip_minor: null, currency: 'NOK' })])
    renderAt(PATH)
    expect(await screen.findByText(/1 split expense.*after sync/i)).toBeInTheDocument()
  })
})

describe('expense money in currencies with other minor-unit exponents', () => {
  async function openEditing(label: string) {
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: label }))
    return screen.findByRole('dialog', { name: 'Edit expense' })
  }

  async function openAdd() {
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }))
    return screen.findByRole('dialog', { name: 'Add expense' })
  }

  it('prefills a JPY expense in whole yen', async () => {
    await setup('owner', [expense('e1', { note: 'Taxi', currency: 'JPY', amount_minor: 1250, amount_trip_minor: 8 })])
    const sheet = await openEditing('Edit Taxi')
    expect(within(sheet).getByLabelText('Amount')).toHaveValue('1250')
    expect(within(sheet).getByLabelText('Currency')).toHaveValue('JPY')
  })

  it('prefills a BHD expense with three decimals', async () => {
    await setup('owner', [expense('e1', { note: 'Souq', currency: 'BHD', amount_minor: 12345, amount_trip_minor: 30 })])
    const sheet = await openEditing('Edit Souq')
    expect(within(sheet).getByLabelText('Amount')).toHaveValue('12.345')
    expect(within(sheet).getByLabelText('Currency')).toHaveValue('BHD')
  })

  it('prefills the exact amounts of a BHD split in thousandths', async () => {
    const shares = [{ user_id: 'u1', share_minor: 100, weight: null }, { user_id: 'u2', share_minor: 200, weight: null }]
    await setup('owner', [expense('e1', {
      note: 'Souq', currency: 'BHD', amount_minor: 1234, amount_trip_minor: 300, split_method: 'exact', shares,
    })])
    const sheet = await openEditing('Edit Souq')
    expect(await within(sheet).findByLabelText('Amount for Ada')).toHaveValue('0.411')
    expect(within(sheet).getByLabelText('Amount for Bo')).toHaveValue('0.823')
  })

  it('saves a JPY expense as whole yen', async () => {
    await setup('owner')
    const sheet = await openAdd()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '1250')
    await userEvent.clear(within(sheet).getByLabelText('Currency'))
    await userEvent.type(within(sheet).getByLabelText('Currency'), 'jpy')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(1))
    const [entry] = await db.outbox.toArray()
    expect(entry.data).toMatchObject({ amount_minor: 1250, currency: 'JPY', split_method: 'none' })
  })

  it('saves a BHD expense in thousandths', async () => {
    await setup('owner')
    const sheet = await openAdd()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '12.345')
    await userEvent.clear(within(sheet).getByLabelText('Currency'))
    await userEvent.type(within(sheet).getByLabelText('Currency'), 'bhd')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(async () => expect(await db.outbox.count()).toBe(1))
    const [entry] = await db.outbox.toArray()
    expect(entry.data).toMatchObject({ amount_minor: 12345, currency: 'BHD' })
  })

  it('saves an edited JPY amount as whole yen', async () => {
    await setup('owner', [expense('e1', { note: 'Taxi', currency: 'JPY', amount_minor: 1250, amount_trip_minor: 8 })])
    const sheet = await openEditing('Edit Taxi')
    const amount = within(sheet).getByLabelText('Amount')
    await userEvent.clear(amount)
    await userEvent.type(amount, '2000')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const entry = await db.outbox.get('expenses:e1')
    expect(entry?.data).toMatchObject({ amount_minor: 2000 })
  })
})

describe('fuel estimate', () => {
  const FUEL = {
    currency: 'EUR', vehicle_profile: 'car', fuel_consumption_per_100: '7.00', fuel_price: '1.7890',
    fuel_price_currency: 'EUR', fuel_price_trip: '1.7890', fuel_price_rate_date: null,
  }

  async function setupFuel(over: Record<string, unknown> = {}, rows: Record<string, unknown>[] = []) {
    await setup('owner', rows)
    await db.trips.update(TRIP, { ...FUEL, ...over } as never)
    const row = (id: string, extra: Record<string, unknown>) => ({ id, version: 1, deleted_at: null, ...extra })
    await db.places.bulkPut([
      row('p1', { name: 'A', longitude: 0, latitude: 0, country_code: 'PT' }),
      row('p2', { name: 'B', longitude: 1, latitude: 1, country_code: 'PT' }),
      row('p3', { name: 'C', longitude: 2, latitude: 2, country_code: 'PT' }),
    ] as never)
    await db.stops.bulkPut([
      row('s1', { day_id: 'd1', place_id: 'p1', position: 0 }),
      row('s2', { day_id: 'd1', place_id: 'p2', position: 1 }),
      row('s3', { day_id: 'd2', place_id: 'p2', position: 0 }),
      row('s4', { day_id: 'd2', place_id: 'p3', position: 1 }),
    ] as never)
    await db.route_legs.bulkPut([
      row('l1', { trip_id: TRIP, from_stop_id: 's1', to_stop_id: 's2', distance_m: 100_000 }),
      row('l2', { trip_id: TRIP, from_stop_id: 's3', to_stop_id: 's4', distance_m: 50_000 }),
    ] as never)
  }

  it('shows the trip total and a line per day, labelled as an estimate', async () => {
    await setupFuel()
    renderAt(PATH)
    const section = await screen.findByRole('region', { name: 'Fuel estimate' })
    expect(within(section).getByText(formatPrice(1878, 'EUR'))).toBeInTheDocument()
    expect(within(section).getByText(/150 km/)).toBeInTheDocument()
    expect(within(section).getByText(/10\.5 l/)).toBeInTheDocument()
    const day1 = within(section).getByRole('listitem', { name: /^Day 1/ })
    expect(within(day1).getByText(formatPrice(1252, 'EUR'))).toBeInTheDocument()
    expect(within(day1).getByText(/100 km/)).toBeInTheDocument()
    expect(within(day1).getByText(/7 l/)).toBeInTheDocument()
    const day2 = within(section).getByRole('listitem', { name: /^Day 2/ })
    expect(within(day2).getByText(formatPrice(626, 'EUR'))).toBeInTheDocument()
    expect(within(section).getByText('Estimate')).toBeInTheDocument()
    expect(within(section).queryByText(/rate/i)).not.toBeInTheDocument()
  })

  it('shows the charging wording and kWh for an EV', async () => {
    await setupFuel({ vehicle_profile: 'ev' })
    renderAt(PATH)
    const section = await screen.findByRole('region', { name: 'Charging estimate' })
    expect(within(section).getByText(/10\.5 kWh/)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Fuel estimate' })).not.toBeInTheDocument()
  })

  it('names the rate date when the price currency differs from the trip currency', async () => {
    await setupFuel({ fuel_price_currency: 'NOK', fuel_price: '20.0000', fuel_price_rate_date: '2026-11-09' })
    renderAt(PATH)
    const section = await screen.findByRole('region', { name: 'Fuel estimate' })
    expect(within(section).getByText(/rate from/i)).toBeInTheDocument()
    expect(within(section).getByText(/11\/0?9\/2026/)).toBeInTheDocument()
  })

  it.each([
    ['consumption', { fuel_consumption_per_100: null }],
    ['price', { fuel_price: null }],
  ])('hides the estimate while the %s is missing', async (_name, over) => {
    await setupFuel(over, [expense('e1')])
    renderAt(PATH)
    await screen.findByText('Dinner')
    expect(screen.queryByRole('region', { name: /estimate/i })).not.toBeInTheDocument()
  })

  it('explains that the estimate waits for the price conversion, without an amount or Add as expense', async () => {
    await setupFuel({ fuel_price_currency: 'NOK', fuel_price_trip: null })
    renderAt(PATH)
    const section = await screen.findByRole('region', { name: 'Fuel estimate' })
    expect(within(section).getByText(/after the next sync, once the price is converted/)).toBeInTheDocument()
    expect(within(section).queryByText(/€/)).not.toBeInTheDocument()
    expect(within(section).queryByRole('button')).not.toBeInTheDocument()
  })

  it('explains that the estimate waits for routes instead of showing a zero total', async () => {
    await setupFuel()
    await db.route_legs.clear()
    renderAt(PATH)
    const section = await screen.findByRole('region', { name: 'Fuel estimate' })
    expect(within(section).getByText(/once routes between your stops are calculated/)).toBeInTheDocument()
    expect(within(section).queryByText(/0[.,]00/)).not.toBeInTheDocument()
    expect(within(section).queryByRole('button')).not.toBeInTheDocument()
  })

  it('shows no hint without consumption or price even when there are no routes', async () => {
    await setupFuel({ fuel_consumption_per_100: null, fuel_price_trip: null })
    await db.route_legs.clear()
    renderAt(PATH)
    await screen.findByText(/Spent|No expenses yet/)
    expect(screen.queryByRole('region', { name: /estimate/i })).not.toBeInTheDocument()
  })

  it('never changes what was spent, the daily budget comparison or the balances', async () => {
    const shares = [{ user_id: 'u1', share_minor: 2100, weight: null }, { user_id: 'u2', share_minor: 2100, weight: null }]
    await setupFuel({}, [expense('e1', { split_method: 'equal', shares })])
    renderAt(PATH)
    await screen.findByRole('region', { name: 'Fuel estimate' })
    expect(screen.getByText(/^Spent/)).toHaveTextContent(formatPrice(4200, 'EUR'))
    const day = screen.getByRole('region', { name: /^Day 1 · / })
    expect(await within(day).findByText(/42.*of.*120/)).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Balances' })).toHaveTextContent(/21/)
    expect(screen.getByRole('region', { name: 'Balances' })).not.toHaveTextContent(/18[.,]78/)
  })

  describe('add as expense', () => {
    it('opens the sheet with the day amount, fuel and that days date', async () => {
      await setupFuel()
      renderAt(PATH)
      const section = await screen.findByRole('region', { name: 'Fuel estimate' })
      const day2 = within(section).getByRole('listitem', { name: /^Day 2/ })
      await userEvent.click(within(day2).getByRole('button', { name: /^Add as expense/ }))
      const sheet = await screen.findByRole('dialog', { name: 'Add expense' })
      expect(within(sheet).getByLabelText('Amount')).toHaveValue('6.26')
      expect(within(sheet).getByLabelText('Category')).toHaveValue('fuel')
      expect(within(sheet).getByLabelText('Date')).toHaveValue('2026-11-11')
      expect(within(sheet).getByLabelText('Note')).toHaveValue('Fuel estimate')
    })

    it('saves the expense to the outbox with the days participants as the equal split', async () => {
      await setupFuel()
      await db.day_absences.put({ id: 'a1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u2' } as never)
      renderAt(PATH)
      const section = await screen.findByRole('region', { name: 'Fuel estimate' })
      const day1 = within(section).getByRole('listitem', { name: /^Day 1/ })
      await userEvent.click(within(day1).getByRole('button', { name: /^Add as expense/ }))
      const sheet = await screen.findByRole('dialog', { name: 'Add expense' })
      await userEvent.click(await within(sheet).findByRole('radio', { name: 'Equally' }))
      await waitFor(() => expect(within(sheet).getByRole('checkbox', { name: 'Bo' })).not.toBeChecked())
      await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      const [entry] = await db.outbox.toArray()
      expect(entry.data).toMatchObject({
        amount_minor: 1252, currency: 'EUR', category: 'fuel', note: 'Fuel estimate', spent_on: '2026-11-10',
        day_id: 'd1', split_method: 'equal', shares: [{ user_id: 'u1' }],
      })
    })

    it('prefills the trip total', async () => {
      await setupFuel()
      renderAt(PATH)
      const section = await screen.findByRole('region', { name: 'Fuel estimate' })
      await userEvent.click(within(section).getByRole('button', { name: 'Add as expense: trip total' }))
      const sheet = await screen.findByRole('dialog', { name: 'Add expense' })
      expect(within(sheet).getByLabelText('Amount')).toHaveValue('18.78')
      expect(within(sheet).getByLabelText('Category')).toHaveValue('fuel')
      expect((within(sheet).getByLabelText('Date') as HTMLInputElement).value).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    })

    it('uses the charging wording for an EV', async () => {
      await setupFuel({ vehicle_profile: 'ev' })
      renderAt(PATH)
      const section = await screen.findByRole('region', { name: 'Charging estimate' })
      await userEvent.click(within(section).getByRole('button', { name: 'Add as expense: trip total' }))
      expect(await screen.findByLabelText('Note')).toHaveValue('Charging estimate')
    })

    it('creates nothing when the sheet is cancelled', async () => {
      await setupFuel()
      renderAt(PATH)
      const section = await screen.findByRole('region', { name: 'Fuel estimate' })
      await userEvent.click(within(section).getByRole('button', { name: 'Add as expense: trip total' }))
      const sheet = await screen.findByRole('dialog', { name: 'Add expense' })
      await userEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(await db.outbox.count()).toBe(0)
    })

    it('shows no button to viewers', async () => {
      await setupFuel()
      await db.memberships.put({ trip_id: TRIP, role: 'viewer' })
      renderAt(PATH)
      const section = await screen.findByRole('region', { name: 'Fuel estimate' })
      expect(within(section).queryByRole('button')).not.toBeInTheDocument()
    })
  })
})

describe('daily budget in another currency than the trip', () => {
  it('shows the budget chip in its own currency and no limit in day rows or My summary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 10, 12))
    await setup('owner', [expense('e1', { amount_minor: 10000, amount_trip_minor: 10000 })], 6000, 'USD')
    renderAt(PATH)
    const mine = await screen.findByRole('region', { name: 'My summary' }, { timeout: LAZY_CHUNK_TIMEOUT })
    // The expenses can render before the trip row is read.
    expect(await screen.findByText(`Daily budget per person ${formatPrice(6000, 'USD')}`, undefined, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    // The limit also hides while the member list loads: let the local reads settle, so its absence means something.
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)))
    expect(screen.queryByText(/ of /)).not.toBeInTheDocument()
    expect(screen.queryByText(/over budget/i)).not.toBeInTheDocument()
    expect(within(mine).queryByText(/ of /)).not.toBeInTheDocument()
    vi.useRealTimers()
  })
})
