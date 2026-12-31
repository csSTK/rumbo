import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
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

describe('StopDetail open confirmation', () => {
  async function detail(opts: { confirmed?: string | null; canEdit?: boolean; date?: string | null; rule?: string | null }) {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onSave = vi.fn()
    const value = { ...stop(opts.rule === undefined ? 'Mo off' : opts.rule), hours_confirmed_for: opts.confirmed ?? null }
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <StopDetail tripId="t1" date={opts.date === undefined ? '2026-12-14' : opts.date} stop={value} canEdit={opts.canEdit ?? true} onBack={vi.fn()} onSave={onSave} onRemove={vi.fn()} />
      </QueryClientProvider>,
    )
    return onSave
  }
  const action = () => screen.queryByRole('button', { name: "It's open / I've booked" })
  const undo = () => screen.queryByRole('button', { name: 'Undo confirmation that Museum is open' })

  it('confirms the stop for its date', async () => {
    const onSave = await detail({})
    await userEvent.click(action()!)
    expect(onSave).toHaveBeenCalledWith({ hours_confirmed_for: '2026-12-14' })
  })

  it('keeps the hours, says it was confirmed and undoes it', async () => {
    const onSave = await detail({ confirmed: '2026-12-14' })
    expect(screen.getByText('Confirmed as open')).toBeInTheDocument()
    expect(await screen.findByText('Closed on Mondays')).toBeInTheDocument()
    expect(action()).not.toBeInTheDocument()
    await userEvent.click(undo()!)
    expect(onSave).toHaveBeenCalledWith({ hours_confirmed_for: null })
  })

  it('offers the action again when the confirmation is for another date', async () => {
    await detail({ confirmed: '2026-12-13' })
    expect(action()).toBeInTheDocument()
    expect(screen.queryByText('Confirmed as open')).not.toBeInTheDocument()
  })

  it('moves focus to the replacing button and announces the note in a region that was already there', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    function Detail() {
      const [confirmed, setConfirmed] = useState<string | null>(null)
      const value = { ...stop('Mo off'), hours_confirmed_for: confirmed }
      return <StopDetail tripId="t1" date="2026-12-14" stop={value} canEdit onBack={vi.fn()} onSave={(body) => setConfirmed(body.hours_confirmed_for ?? null)} onRemove={vi.fn()} />
    }
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <Detail />
      </QueryClientProvider>,
    )
    const region = document.querySelector('.open-confirmation [role=status]')!
    expect(region).toBeEmptyDOMElement()
    expect(screen.getByRole('heading', { name: 'Museum' })).toHaveFocus()
    await userEvent.click(action()!)
    expect(region).toHaveTextContent('Confirmed as open')
    expect(undo()).toHaveFocus()
    await userEvent.click(undo()!)
    expect(region).toBeEmptyDOMElement()
    expect(action()).toHaveFocus()
  })

  it('does not take focus when the confirmation arrives from elsewhere', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let sync: (value: string) => void = () => {}
    function Detail() {
      const [confirmed, setConfirmed] = useState<string | null>(null)
      sync = setConfirmed
      const value = { ...stop('Mo off'), hours_confirmed_for: confirmed }
      return <StopDetail tripId="t1" date="2026-12-14" stop={value} canEdit onBack={vi.fn()} onSave={vi.fn()} onRemove={vi.fn()} />
    }
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <Detail />
      </QueryClientProvider>,
    )
    act(() => sync('2026-12-14'))
    expect(screen.getByText('Confirmed as open')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Museum' })).toHaveFocus()
  })

  it('shows a viewer the state but no control', async () => {
    await detail({ confirmed: '2026-12-14', canEdit: false })
    expect(screen.getByText('Confirmed as open')).toBeInTheDocument()
    expect(undo()).not.toBeInTheDocument()
    expect(action()).not.toBeInTheDocument()
  })

  it('offers nothing without a date or without opening hours', async () => {
    await detail({ date: null })
    expect(action()).not.toBeInTheDocument()
  })

  it('offers nothing for a place without a rule', async () => {
    await detail({ rule: null })
    expect(action()).not.toBeInTheDocument()
  })
})

describe('StopDetail editing', () => {
  const base = () => ({ ...stop(null), kind: 'sight', planned_arrival: '10:00:00', planned_departure: '11:00:00', notes: 'mine' }) as Stop

  async function mount(value: Stop) {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onSave = vi.fn()
    const ui = (s: Stop) => (
      <QueryClientProvider client={client}>
        <StopDetail tripId="t1" date="2026-12-14" stop={s} canEdit onBack={vi.fn()} onSave={onSave} onRemove={vi.fn()} />
      </QueryClientProvider>
    )
    const r = await renderWithI18n(ui(value))
    return { onSave, rerender: (s: Stop) => r.rerender(ui(s)) }
  }

  it('fills the form from the stop as it is when Edit is pressed', async () => {
    const { rerender } = await mount(base())
    rerender({ ...base(), notes: 'theirs', planned_arrival: '12:30:00' } as Stop)
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByLabelText('Notes')).toHaveValue('theirs')
    expect(screen.getByLabelText('Arrival')).toHaveValue('12:30')
  })

  it('sends only the changed field when only the kind changes', async () => {
    const { onSave, rerender } = await mount(base())
    rerender({ ...base(), notes: 'theirs' } as Stop)
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await userEvent.selectOptions(screen.getByLabelText('Kind'), 'food')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenCalledWith({ kind: 'food' })
  })

  it('saves 22:00-01:00 and shows it as ending the next day', async () => {
    const { onSave, rerender } = await mount({ ...base(), planned_arrival: null, planned_departure: null } as Stop)
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await userEvent.type(screen.getByLabelText('Arrival'), '22:00')
    await userEvent.type(screen.getByLabelText('Departure'), '01:00')
    expect(screen.getByText('Ends the next day')).toBeInTheDocument()
    expect(screen.getByLabelText('Departure')).toHaveAccessibleDescription('Ends the next day')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenCalledWith({ planned_arrival: '22:00', planned_departure: '01:00' })
    rerender({ ...base(), planned_arrival: '22:00:00', planned_departure: '01:00:00' } as Stop)
    expect(screen.getByText('22:00 – 01:00 (next day)')).toBeInTheDocument()
  })

  it('shows no next-day hint when the departure is later than the arrival', async () => {
    await mount(base())
    expect(screen.getByText('10:00 – 11:00')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.queryByText('Ends the next day')).not.toBeInTheDocument()
  })

  it('starts the next Edit from the stored values after Cancel', async () => {
    await mount(base())
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await userEvent.clear(screen.getByLabelText('Notes'))
    await userEvent.type(screen.getByLabelText('Notes'), 'draft I discard')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByLabelText('Notes')).toHaveValue('mine')
  })
})
