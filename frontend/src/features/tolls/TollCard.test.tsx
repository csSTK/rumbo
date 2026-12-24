import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import type { Day, Leg, OriginLeg } from '../trips/api'
import { tollBadgeText, type TollInfo, useTolls } from './api'
import { TollCard } from './TollCard'

const TOLLS: TollInfo[] = [
  { country_code: 'AT', toll_type: 'vignette', info_url: 'https://example.test/at' },
  { country_code: 'DE', toll_type: 'none', info_url: 'https://example.test/de' },
  { country_code: 'FR', toll_type: 'distance', info_url: 'https://example.test/fr' },
]

function day(id: string, stopIds: string[]): Day {
  return { id, stops: stopIds.map((s) => ({ id: s })) } as unknown as Day
}

function leg(from: string, to: string, toll_countries: string[]): Leg {
  return {
    from_stop_id: from, to_stop_id: to, status: 'computed', mode: 'drive',
    distance_m: 1, duration_s: 1, geometry: null, toll_countries,
  }
}

// Day 1: a>b ; Day 2: c>d, with the leg b>c arriving at day 2's first stop.
const DAYS = [day('d1', ['a', 'b']), day('d2', ['c', 'd']), day('d3', ['e', 'f'])]
const LEGS = [leg('a', 'b', ['FR']), leg('b', 'c', ['FR', 'AT']), leg('c', 'd', ['AT']), leg('d', 'e', []), leg('e', 'f', [])]

describe('TollCard', () => {
  it('lists each country with type, days and a link', () => {
    render(<TollCard days={DAYS} legs={LEGS} tolls={TOLLS} />)
    const card = screen.getByRole('region', { name: 'Tolls and vignettes' })
    const at = within(card).getByRole('listitem', { name: /Austria/ })
    expect(within(at).getByText('Vignette required')).toBeInTheDocument()
    expect(within(at).getByText('Day 2')).toBeInTheDocument()
    const link = within(at).getByRole('link', { name: /Austria/ })
    expect(link).toHaveAttribute('href', 'https://example.test/at')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'))
    const fr = within(card).getByRole('listitem', { name: /France/ })
    expect(within(fr).getByText('Distance-based tolls')).toBeInTheDocument()
    expect(within(fr).getByText('Days 1, 2')).toBeInTheDocument()
  })

  it('hides countries without tolls and renders nothing without toll countries', () => {
    const { container, rerender } = render(<TollCard days={DAYS} legs={[leg('a', 'b', ['DE'])]} tolls={TOLLS} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<TollCard days={DAYS} legs={[]} tolls={TOLLS} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('notes that a foreign-only toll applies to foreign-registered vehicles', () => {
    const tolls: TollInfo[] = [...TOLLS, { country_code: 'MD', toll_type: 'vignette', info_url: 'https://example.test/md', foreign_only: true }]
    render(<TollCard days={DAYS} legs={[leg('a', 'b', ['MD', 'AT'])]} tolls={tolls} />)
    const md = screen.getByRole('listitem', { name: /Moldova/ })
    expect(within(md).getByText('Only for foreign-registered vehicles')).toBeInTheDocument()
    const at = screen.getByRole('listitem', { name: /Austria/ })
    expect(within(at).queryByText('Only for foreign-registered vehicles')).not.toBeInTheDocument()
  })

  it('lists a country without a link when its info_url is null', () => {
    const tolls: TollInfo[] = [{ country_code: 'AT', toll_type: 'vignette', info_url: null }]
    render(<TollCard days={DAYS} legs={LEGS} tolls={tolls} />)
    const at = screen.getByRole('listitem', { name: /Austria/ })
    expect(within(at).getByText('Vignette required')).toBeInTheDocument()
    expect(within(at).queryByText('Info')).not.toBeInTheDocument()
    expect(within(at).queryByRole('link')).not.toBeInTheDocument()
  })

  it('does not link a non-http(s) info_url', () => {
    const tolls: TollInfo[] = [{ country_code: 'AT', toll_type: 'vignette', info_url: 'javascript:alert(1)' }]
    render(<TollCard days={DAYS} legs={LEGS} tolls={tolls} />)
    const at = screen.getByRole('listitem', { name: /Austria/ })
    expect(within(at).queryByText('Info')).not.toBeInTheDocument()
    expect(within(at).queryByRole('link')).not.toBeInTheDocument()
  })

  it('renders nothing while the toll table is unknown', () => {
    const { container } = render(<TollCard days={DAYS} legs={LEGS} tolls={undefined} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('tollBadgeText', () => {
  it('names the type per country', () => {
    expect(tollBadgeText(['AT', 'FR', 'DE'], TOLLS)).toBe('Vignette: AT · Tolls: FR')
  })
  it('falls back to a plain list without the table', () => {
    expect(tollBadgeText(['AT', 'FR'], undefined)).toBe('Tolls: AT, FR')
  })
  it('is empty when no country has tolls', () => {
    expect(tollBadgeText(['DE'], TOLLS)).toBe('')
  })
})

describe('useTolls', () => {
  beforeEach(async () => { await db.clearAll() })
  afterEach(() => vi.unstubAllGlobals())
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
  )

  it('fetches the table and keeps it for offline', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(TOLLS))))
    const { result } = renderHook(() => useTolls(), { wrapper })
    await waitFor(() => expect(result.current.data).toEqual(TOLLS))
    expect(await db.getMeta('tolls')).toEqual(TOLLS)
  })

  it('serves the stored table when the request fails (offline)', async () => {
    await db.setMeta('tolls', TOLLS)
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    const { result } = renderHook(() => useTolls(), { wrapper })
    await waitFor(() => expect(result.current.data).toEqual(TOLLS))
  })
})

describe('TollCard origin legs', () => {
  const originStart: OriginLeg = { origin_end: 'start', stop_id: 'a', mode: 'drive', distance_m: 1, duration_s: 1, geometry: null, toll_countries: ['AT'] }
  const originEnd: OriginLeg = { ...originStart, origin_end: 'end', stop_id: 'f', toll_countries: ['FR'] }

  it('lists a country only the origin legs cross, on the first and the last day', () => {
    render(<TollCard days={DAYS} legs={[leg('a', 'b', [])]} originLegs={[originStart, originEnd]} tolls={TOLLS} />)
    expect(within(screen.getByRole('listitem', { name: /Austria/ })).getByText('Day 1')).toBeInTheDocument()
    expect(within(screen.getByRole('listitem', { name: /France/ })).getByText('Day 3')).toBeInTheDocument()
  })
})
