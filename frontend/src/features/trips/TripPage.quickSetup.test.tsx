import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'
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
