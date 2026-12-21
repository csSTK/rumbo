import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { TransportRow } from '../bookings/transport'
import type { Day, PlaceBrief, Stay } from '../trips/api'
import { computeReadiness } from '../trips/plan/readiness'
import { ReadinessLine } from '../trips/plan/ReadinessLine'
import { TripStatusCard } from './TripStatusCard'

afterEach(() => vi.unstubAllGlobals())

const place = (id: string, name: string): PlaceBrief => ({ id, name, longitude: 0, latitude: 0, country_code: 'CN', timezone: null })
const stop = { id: 's', kind: 'sight' } as unknown as Day['stops'][number]
const day = (position: number, over: Partial<Day> = {}): Day => ({
  id: `d${position}`,
  trip_id: 't',
  position,
  title: null,
  notes: null,
  overnight_stop_id: null,
  version: 1,
  stops: [],
  ...over,
})
// Seven days: Beijing (days 1-3, lodging booked), Xi'an (4-5) and Shanghai (6-7, last day has no night), no lodging there.
const days = [
  day(0, { lodging_id: 'l', stops: [stop] }),
  day(1, { lodging_id: 'l', stops: [stop] }),
  day(2, { lodging_id: 'l', stops: [stop] }),
  day(3, { stops: [stop] }),
  day(4),
  day(5),
  day(6),
]
const stay = (id: string, name: string, position: number, ds: Day[]): Stay => ({
  id,
  trip_id: 't',
  place_id: id,
  place: place(id, name),
  position,
  nights: ds.length,
  notes: null,
  version: 1,
  days: ds,
})
const stays = [stay('a', 'Beijing', 0, days.slice(0, 3)), stay('b', "Xi'an", 1, days.slice(3, 5)), stay('c', 'Shanghai', 2, days.slice(5))]
const departs = { role: 'departs', booking: { id: 'b1' } } as unknown as TransportRow
const origin = place('o', 'Frankfurt')
const holidays = [{ day_id: 'd4', date: '2026-10-01', country: 'CN', holidays: [{ local_name: '国庆节', name: 'National Day' }] }]

const base = {
  days,
  stays,
  transport: new Map([['d2', [departs]]]),
  origin,
  startDate: '2026-09-28',
  holidays,
  canEdit: true,
  disabled: false,
  onOpenDay: vi.fn(),
  onSend: vi.fn(),
}

describe('TripStatusCard', () => {
  it('lists what is missing with counts', async () => {
    await renderWithI18n(<TripStatusCard {...base} />)
    expect(screen.getByText(/Beijing 3 nights/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Xi'an: 2 nights without a place to sleep$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Shanghai: 1 night without a place to sleep$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /3 transfers without transport/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^3 days without stops$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Day 5: .*National Day/ })).toBeInTheDocument()
  })

  it('opens the first open night of a stay', async () => {
    const onOpenDay = vi.fn()
    await renderWithI18n(<TripStatusCard {...base} onOpenDay={onOpenDay} />)
    await userEvent.click(screen.getByRole('button', { name: /Xi'an: 2 nights/ }))
    expect(onOpenDay).toHaveBeenCalledWith('d3')
  })

  it('opens the first empty day and the holiday day', async () => {
    const onOpenDay = vi.fn()
    await renderWithI18n(<TripStatusCard {...base} onOpenDay={onOpenDay} />)
    await userEvent.click(screen.getByRole('button', { name: /days without stops/ }))
    expect(onOpenDay).toHaveBeenLastCalledWith('d4')
    await userEvent.click(screen.getByRole('button', { name: /National Day/ }))
    expect(onOpenDay).toHaveBeenLastCalledWith('d4')
  })

  it('sends the transfer prompt', async () => {
    const onSend = vi.fn()
    await renderWithI18n(<TripStatusCard {...base} onSend={onSend} />)
    await userEvent.click(screen.getByRole('button', { name: /3 transfers without transport/ }))
    expect(onSend).toHaveBeenCalledWith('Which transfers between my stays still need transport?')
  })

  it('makes no network request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await renderWithI18n(<TripStatusCard {...base} />)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('lets a viewer open days but not send prompts', async () => {
    const onOpenDay = vi.fn()
    await renderWithI18n(<TripStatusCard {...base} canEdit={false} onOpenDay={onOpenDay} />)
    expect(screen.getByText(/3 transfers without transport/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^\d+ transfers? without transport/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Xi'an: 2 nights/ }))
    expect(onOpenDay).toHaveBeenCalledWith('d3')
  })

  it('disables the prompt while the chat is busy', async () => {
    await renderWithI18n(<TripStatusCard {...base} disabled />)
    expect(screen.getByRole('button', { name: /3 transfers without transport/ })).toBeDisabled()
  })

  it('says the plan is complete when nothing is missing', async () => {
    const full = days.map((d) => ({ ...d, lodging_id: 'l', stops: [stop] }))
    await renderWithI18n(
      <TripStatusCard {...base} days={full} stays={[stay('a', 'Beijing', 0, full)]} origin={null} transport={new Map()} holidays={[]} />,
    )
    expect(screen.getByText('Nothing missing, the plan is complete.')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('offers a route prompt when the trip has no stays', async () => {
    const onSend = vi.fn()
    await renderWithI18n(<TripStatusCard {...base} stays={[]} onSend={onSend} />)
    await userEvent.click(screen.getByRole('button', { name: /No route yet/ }))
    expect(onSend).toHaveBeenCalledWith('Help me plan the route for this trip.')
  })

  it('shows the same open-night and empty-day counts as the readiness line for a trip with days outside any stay', async () => {
    // d0 and d1 sit before the first stay (travel days, no place to sleep), Beijing d2-d3, d4 last.
    const ds = [day(0), day(1), day(2, { stops: [stop] }), day(3, { stops: [stop] }), day(4, { stops: [stop] })]
    const st = [stay('a', 'Beijing', 0, ds.slice(2))]
    const input = { days: ds, stays: st, transport: new Map(), origin: null, startDate: null }
    const r = computeReadiness(input)
    expect(r.nightsOpen).toBe(4)
    await renderWithI18n(
      <>
        <ReadinessLine readiness={r} canEdit={false} onAddLodging={vi.fn()} onAddTransport={vi.fn()} onSetUp={vi.fn()} />
        <TripStatusCard {...base} {...input} holidays={[]} />
      </>,
    )
    const card = screen.getByRole('region', { name: 'What is still missing' })
    // 2 nights of Beijing (d2 and d3) plus the 2 nights of the travel days = readiness.nightsOpen
    expect(card).toHaveTextContent('Beijing: 2 nights without a place to sleep')
    expect(card).toHaveTextContent('2 nights without a place to sleep outside your stays')
    expect(card).toHaveTextContent('2 days without stops')
    expect(screen.getByText(/4 nights without a bed/)).toBeInTheDocument()
    expect(r.emptyDays).toBe(2)
  })

  it('shows only the route line for a trip with days but no stays, not the nights outside stays', async () => {
    const ds = [day(0), day(1), day(2)]
    await renderWithI18n(<TripStatusCard {...base} days={ds} stays={[]} transport={new Map()} holidays={[]} />)
    expect(screen.getByRole('button', { name: /No route yet/ })).toBeInTheDocument()
    expect(screen.queryByText(/outside your stays/)).not.toBeInTheDocument()
  })

  it('reads in German', async () => {
    await renderWithI18n(<TripStatusCard {...base} />, { language: 'de' })
    expect(screen.getByRole('button', { name: /^Xi'an: 2 Nächte ohne Schlafplatz$/ })).toBeInTheDocument()
  })
})
