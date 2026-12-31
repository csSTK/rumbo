import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { visitedMetaKey, type VisitedPayload } from './api'
import { renderVisitedPage as renderPage } from './renderVisitedPage'
import { EMPTY, PAYLOAD } from './visitedFixture'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))

const mapProps = vi.hoisted(() => ({ current: null as null | { countryCodes: string[]; places: { id: string }[]; onPlaceSelect: (p: unknown) => void } }))
vi.mock('./VisitedMap', () => ({
  default: (props: NonNullable<typeof mapProps.current>) => {
    mapProps.current = props
    return <div data-testid="visited-map" />
  },
}))

beforeEach(async () => {
  apiFetch.mockReset()
  mapProps.current = null
  await db.meta.clear()
})

describe('VisitedPage', () => {
  it('renders the stats of the payload and the map region', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    await renderPage()
    expect(await screen.findByLabelText('Summary')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: "Where I've been" })).toBeInTheDocument()
    const stats = screen.getByLabelText('Summary')
    expect(within(stats).getByText('Countries').nextSibling).toHaveTextContent('2')
    expect(within(stats).getByText('Nights').nextSibling).toHaveTextContent('12')
    expect(within(stats).getByText('Driven').nextSibling).toHaveTextContent('1,234 km')
    expect(within(stats).getByText('Other transport').nextSibling).toHaveTextContent('560 km')
    expect(within(stats).getByText('First trip').nextSibling).toHaveTextContent('Iberia, 05/01/2025')
    expect(within(stats).getByText('Latest trip').nextSibling).toHaveTextContent('Algarve, 06/03/2026')
    expect(screen.getByRole('region', { name: /World map/ })).toBeInTheDocument()
  })

  it('names the summary figures as a region labelled by a heading', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    await renderPage()
    const region = await screen.findByRole('region', { name: 'Summary' })
    expect(within(region).getByRole('heading', { level: 2, name: 'Summary' })).toBeInTheDocument()
    expect(within(region).getByText('Countries').nextSibling).toHaveTextContent('2')
  })

  it('has a back link to Home at the top', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    await renderPage()
    expect(await screen.findByRole('link', { name: 'Back' })).toHaveAttribute('href', '/')
  })

  it('goes back to the page that opened it when there is one', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    const router = await renderPage()
    await screen.findByLabelText('Summary')
    await router.navigate({ to: '/trips/$tripId', params: { tripId: 't1' } })
    await router.navigate({ to: '/visited' })
    await userEvent.click(await screen.findByRole('link', { name: 'Back' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/trips/t1'))
  })

  it('goes Home when the page is the first entry of the tab', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    const router = await renderPage()
    await screen.findByLabelText('Summary')
    await userEvent.click(screen.getByRole('link', { name: 'Back' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
  })

  it('changes stats, countries and the codes passed to the map when a year chip is picked', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    await renderPage()
    await screen.findByLabelText('Summary')
    expect(mapProps.current?.countryCodes).toEqual(['PT', 'ES'])
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: '2026' }))
    const stats = screen.getByLabelText('Summary')
    expect(within(stats).getByText('Countries').nextSibling).toHaveTextContent('1')
    expect(within(stats).getByText('Nights').nextSibling).toHaveTextContent('3')
    expect(screen.queryByRole('heading', { name: 'Spain' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
    expect(mapProps.current?.countryCodes).toEqual(['PT'])
    expect(mapProps.current?.places.map((p) => p.id)).toEqual(['p3'])
  })

  it('lists the trips per country and links each trip', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    await renderPage()
    const spain = (await screen.findByRole('heading', { name: 'Spain' })).closest('li')!
    expect(within(spain).getByText('1 trip')).toBeInTheDocument()
    expect(within(spain).getByRole('link', { name: /Iberia/ })).toHaveAttribute('href', '/trips/t1')
    const portugal = screen.getByRole('heading', { name: 'Portugal' }).closest('li')!
    expect(within(portugal).getByText('2 trips')).toBeInTheDocument()
    expect(within(portugal).getByRole('link', { name: /Algarve/ })).toHaveAttribute('href', '/trips/t2')
  })

  it('shows may be outdated for a stale payload', async () => {
    await db.setMeta(visitedMetaKey, { payload: PAYLOAD, fetchedAt: '2026-12-01T10:00:00.000Z' })
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await renderPage()
    expect(await screen.findByText(/This may be outdated/)).toBeInTheDocument()
    expect(screen.getByLabelText('Summary')).toBeInTheDocument()
  })

  it('offers a retry on the stale note that refetches and clears the note', async () => {
    await db.setMeta(visitedMetaKey, { payload: PAYLOAD, fetchedAt: '2026-12-01T10:00:00.000Z' })
    apiFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    apiFetch.mockResolvedValue(PAYLOAD)
    await renderPage()
    expect(await screen.findByText(/This may be outdated/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText(/may be outdated/)).not.toBeInTheDocument())
    expect(screen.getByLabelText('Summary')).toBeInTheDocument()
    expect(apiFetch).toHaveBeenCalledTimes(2)
  })

  it('disables and marks the retry busy while the refetch runs, and enables it again when the retry fails', async () => {
    await db.setMeta(visitedMetaKey, { payload: PAYLOAD, fetchedAt: '2026-12-01T10:00:00.000Z' })
    apiFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    let settle!: (ok: boolean) => void
    apiFetch.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        settle = (ok) => (ok ? resolve(PAYLOAD) : reject(new TypeError('Failed to fetch')))
      }),
    )
    await renderPage()
    await screen.findByText(/This may be outdated/)
    const retry = screen.getByRole('button', { name: 'Try again' })
    await userEvent.click(retry)
    expect(retry).toBeDisabled()
    expect(retry).toHaveAttribute('aria-busy', 'true')
    settle(false)
    await waitFor(() => expect(retry).toBeEnabled())
    expect(retry).toHaveAttribute('aria-busy', 'false')
    expect(screen.getByText(/This may be outdated/)).toBeInTheDocument()
  })

  it('shows no note for fresh data', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    await renderPage()
    await screen.findByLabelText('Summary')
    expect(screen.queryByText(/may be outdated/)).not.toBeInTheDocument()
  })

  it('shows the empty state when nothing counts yet', async () => {
    apiFetch.mockResolvedValue(EMPTY satisfies VisitedPayload)
    await renderPage()
    expect(await screen.findByText('Nothing here yet')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Plan a trip' })).toHaveAttribute('href', '/')
    expect(screen.queryByTestId('visited-map')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Year' })).not.toBeInTheDocument()
  })

  it('says so when offline with nothing stored', async () => {
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await renderPage()
    expect(await screen.findByText(/You're offline/)).toBeInTheDocument()
  })

  it('offers a retry when the server fails and nothing is stored', async () => {
    const { ApiError } = await import('../../shared/api/apiFetch')
    apiFetch.mockRejectedValueOnce(new ApiError(500, { code: 'internal', message: 'boom' }))
    apiFetch.mockResolvedValue(PAYLOAD)
    await renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByLabelText('Summary')).toBeInTheDocument()
  })

  it('opens the trip and day of a tapped place', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    const router = await renderPage()
    await screen.findByLabelText('Summary')
    mapProps.current!.onPlaceSelect(PAYLOAD.places[1])
    await waitFor(() => expect(router.state.location.pathname).toBe('/trips/t1'))
    expect(router.state.location.search).toEqual({ day: 'd2' })
  })

  it('opens the latest visit of a place, or the latest one in the picked year', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    const router = await renderPage()
    await screen.findByLabelText('Summary')
    mapProps.current!.onPlaceSelect(PAYLOAD.places[2])
    await waitFor(() => expect(router.state.location.pathname).toBe('/trips/t2'))
    expect(router.state.location.search).toEqual({ day: 'd4' })
  })
})
