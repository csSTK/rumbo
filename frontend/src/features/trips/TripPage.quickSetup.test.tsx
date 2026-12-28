import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { LAZY_CHUNK_TIMEOUT, LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { TripPage } from './TripPage'
import { seedTrip, T } from './quickSetupTestSeed'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => <a href={to} {...rest}>{children}</a>,
  useNavigate: () => vi.fn(),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderPage(props: { setup?: boolean; onSetupSeen?: () => void; openDayId?: string } = {}) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'no' }, { status: 404 }))))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <TripPage tripId={T} {...props} />
    </QueryClientProvider>,
  )
}

const quickDialog = () => screen.findByRole('dialog', { name: 'Quick setup' }, { timeout: LAZY_CHUNK_TIMEOUT })

/** The place search finds Faro; every other request stays unanswered (404). */
function servePlaces() {
  vi.mocked(fetch).mockImplementation((url) =>
    Promise.resolve(
      String(url).startsWith('/api/places/search')
        ? Response.json([{ id: 'p-faro', name: 'Faro', longitude: -7.9, latitude: 37, address: null, country_code: 'PT', timezone: null, category: 'city' }])
        : Response.json({ code: 'nf', message: 'no' }, { status: 404 }),
    ),
  )
}

describe('TripPage Quick setup', () => {
  it('opens Quick setup right after creation and reports that the request was seen once', async () => {
    await seedTrip('owner', { planned: false })
    const seen = vi.fn()
    renderPage({ setup: true, onSetupSeen: seen })
    await quickDialog()
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('closes on Done and shows the Plan tab with the first day open', async () => {
    await seedTrip('owner')
    renderPage({ setup: true })
    const dialog = await quickDialog()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Quick setup' })).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Day 1/ })[0]).toHaveAttribute('aria-expanded', 'true'))
  })

  it('opens the day named by openDayId (from Where I\'ve been)', async () => {
    await seedTrip('owner')
    renderPage({ openDayId: 'd3' })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Day 3/ })[0]).toHaveAttribute('aria-expanded', 'true'), { timeout: LAZY_CHUNK_TIMEOUT })
  })

  it('opens from the overflow menu with the same stays', async () => {
    await seedTrip('owner')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Quick setup' }))
    const dialog = await quickDialog()
    expect(within(dialog).getByText('Lisbon')).toBeInTheDocument()
    expect(within(dialog).getByText('Porto')).toBeInTheDocument()
  })

  it('opens from the Plan tab pill while some days have no stay', async () => {
    await seedTrip('owner')
    await db.days.update('d4', { stay_id: null })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Quick setup' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    await quickDialog()
  })

  it('offers an unplanned trip Quick setup from the Set up your route line', async () => {
    await seedTrip('owner', { planned: false })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Set up your route' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    expect(screen.queryByRole('button', { name: 'Quick setup' })).not.toBeInTheDocument()
    await quickDialog()
  })

  it('writes nothing from the route hint until a place is added, then fills the existing days', async () => {
    await seedTrip('owner', { planned: false })
    await db.days.update('d1', { title: 'Old town' })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Add cities and nights' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    const dialog = await quickDialog()
    expect(await db.outbox.count()).toBe(0)
    servePlaces()
    await userEvent.type(within(dialog).getByRole('searchbox'), 'Faro')
    const result = await within(dialog).findByRole('button', { name: /Faro/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(await db.outbox.count()).toBe(0)
    await userEvent.click(result)
    await waitFor(async () => expect((await db.days.get('d1'))?.stay_id).toBeTruthy(), { timeout: LOCAL_WRITE_TIMEOUT })
    expect((await db.days.get('d1'))?.title).toBe('Old town')
  })

  async function openFromHint() {
    await seedTrip('owner', { planned: false })
    await db.days.update('d1', { title: 'Old town' })
    renderPage()
    const button = await screen.findByRole('button', { name: 'Add cities and nights' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await userEvent.click(button)
    return { button, dialog: await quickDialog() }
  }

  it.each(['Done', 'Escape'])('returns focus to the route hint button when %s closes Quick setup with nothing added', async (how) => {
    const { button, dialog } = await openFromHint()
    if (how === 'Done') await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    else await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Quick setup' })).not.toBeInTheDocument())
    expect(button).toHaveFocus()
  })

  it.each(['Done', 'Escape'])('moves focus to the plan view switch when %s closes Quick setup and the added city removed the route hint', async (how) => {
    const { button, dialog } = await openFromHint()
    servePlaces()
    await userEvent.type(within(dialog).getByRole('searchbox'), 'Faro')
    await userEvent.click(await within(dialog).findByRole('button', { name: /Faro/ }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await waitFor(() => expect(button).not.toBeInTheDocument(), { timeout: LOCAL_WRITE_TIMEOUT })
    // The days can arrive before the stay: close only once the plan behind the sheet lists the city.
    await screen.findByRole('button', { name: 'Cities' }, { timeout: LOCAL_WRITE_TIMEOUT })
    if (how === 'Done') await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    else {
      within(dialog).getByRole('button', { name: 'Done' }).focus()
      await userEvent.keyboard('{Escape}')
    }
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Quick setup' })).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cities' })).toHaveFocus())
  })

  it('shows no Plan tab pill once every day is placed, but the menu entry stays', async () => {
    await seedTrip('owner')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(await screen.findByRole('menuitem', { name: 'Quick setup' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Quick setup' })).not.toBeInTheDocument()
  })

  it('shows viewers neither the menu entry nor the Plan tab entry, nor the sheet', async () => {
    await seedTrip('viewer')
    renderPage({ setup: true })
    await screen.findByText('View only')
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.queryByRole('menuitem', { name: 'Quick setup' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Quick setup' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Set up your route' })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Quick setup' })).not.toBeInTheDocument()
  })
})
