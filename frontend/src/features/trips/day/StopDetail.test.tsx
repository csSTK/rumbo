import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import { renderWithI18n } from '../../../test/renderWithI18n'
import type { Stop } from '../api'
import { StopDetail } from './StopDetail'

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await db.clearAll()
})

const stop = (opening_hours: string | null) =>
  ({
    id: 's1', day_id: 'd1', position: 0, place_id: 'p1', kind: 'sight', planned_arrival: null, planned_departure: null,
    duration_minutes: null, notes: null,
    place: { id: 'p1', name: 'Museum', longitude: 0, latitude: 0, country_code: 'PT', timezone: null, opening_hours },
  }) as unknown as Stop

async function view(hours: string | null) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <StopDetail tripId="t1" date="2026-12-14" stop={stop(hours)} canEdit={false} onBack={vi.fn()} onSave={vi.fn()} onRemove={vi.fn()} />
    </QueryClientProvider>,
  )
}

describe('StopDetail opening hours', () => {
  it('shows the hours of the stop date offline', async () => {
    await view('Mo-Su 10:00-18:00')
    expect(await screen.findByText('Open 10:00–18:00')).toBeInTheDocument()
  })

  it('shows Hours unknown for a place without a rule', async () => {
    await view(null)
    expect(await screen.findByText('Hours unknown')).toBeInTheDocument()
  })
})

describe('StopDetail focus', () => {
  // jsdom has no scrollIntoView; define it per test and remove it again.
  function stubScroll() {
    const fn = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { value: fn, configurable: true, writable: true })
    return fn
  }
  afterEach(() => {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  function stubMotion(reduce: boolean) {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: reduce && q.includes('reduce'), media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }))
  }

  it('scrolls the detail into view smoothly and focuses the title when it opens', async () => {
    const scroll = stubScroll()
    stubMotion(false)
    await view('Mo-Su 10:00-18:00')
    expect(screen.getByRole('heading', { name: 'Museum' })).toHaveFocus()
    expect(scroll).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' })
  })

  it('scrolls without animation under reduced motion', async () => {
    const scroll = stubScroll()
    stubMotion(true)
    await view('Mo-Su 10:00-18:00')
    expect(scroll).toHaveBeenCalledWith({ block: 'start', behavior: 'auto' })
  })
})
