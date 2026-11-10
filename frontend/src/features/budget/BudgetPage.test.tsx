import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { db } from '../../shared/offline/db'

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

async function setup(role: Role, rows: Record<string, unknown>[] = [], budget = 6000) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'road_trip', daily_budget_minor: budget, daily_budget_currency: 'EUR',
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

describe('budget list', () => {
  it('shows spent vs the daily budget per trip day and lists expenses with their category', async () => {
    await setup('owner', [expense('e1'), expense('e2', { category: 'fuel', note: 'Diesel', amount_minor: 1000, amount_trip_minor: 1000 })])
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(within(day).getByText(/52.*of.*60/)).toBeInTheDocument()
    expect(within(day).getByText('Dinner')).toBeInTheDocument()
    expect(within(day).getByText('Food')).toBeInTheDocument()
    expect(within(day).getByText('Fuel')).toBeInTheDocument()
  })

  it('marks a day over budget', async () => {
    await setup('owner', [expense('e1', { amount_minor: 7000, amount_trip_minor: 7000 })])
    renderAt(PATH)
    const day = await screen.findByRole('region', { name: /^Day 1/ })
    expect(within(day).getByText(/over budget/i)).toBeInTheDocument()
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

  it('queues a delete', async () => {
    await setup('owner', [expense('e1')])
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Dinner' }))
    await waitFor(async () => expect(await db.outbox.get('expenses:e1')).toMatchObject({ deleted: true }))
    await waitFor(() => expect(screen.queryByText('Dinner')).not.toBeInTheDocument())
  })
})

describe('add expense sheet', () => {
  async function open() {
    renderAt(PATH)
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }))
    return screen.findByRole('dialog', { name: 'Add expense' })
  }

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

  it('refuses exact amounts that do not add up to the total', async () => {
    await setup('owner')
    const sheet = await open()
    await userEvent.type(within(sheet).getByLabelText('Amount'), '10')
    await userEvent.click(await within(sheet).findByLabelText('Exact amounts'))
    await userEvent.type(await within(sheet).findByLabelText('Amount for Ada'), '4')
    await userEvent.type(within(sheet).getByLabelText('Amount for Bo'), '5')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save expense' }))
    expect(await within(sheet).findByRole('alert')).toHaveTextContent(/add up/i)
    expect(await db.outbox.count()).toBe(0)
    await userEvent.clear(within(sheet).getByLabelText('Amount for Bo'))
    await userEvent.type(within(sheet).getByLabelText('Amount for Bo'), '6')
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
