import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../../shared/offline/db'
import { type DayWeather, weatherQuery } from '../../weather/api'
import type { Stop } from '../api'
import { OutdoorHint } from './OutdoorHint'

const TRIP = 't1'
const stopOf = (kind: string): Stop =>
  ({ id: 's1', place_id: 'p1', kind, place: { id: 'p1', name: 'Parque', timezone: 'Europe/Lisbon' } }) as unknown as Stop

const rainy: DayWeather = {
  day_id: 'd0', date: '2027-06-01', weather_code: 63, temp_max: 15, temp_min: 10, precipitation_mm: 8,
  precipitation_probability: 90, wind_gusts_kmh: 20, location_name: 'Lisbon',
}
const dry: DayWeather = { ...rainy, weather_code: 1, precipitation_mm: 0, precipitation_probability: 5 }

async function renderHint(opts: { category?: string | null; kind?: string; weather?: DayWeather[]; dayDate?: string | null; today?: string }) {
  await db.clearAll()
  await db.places.put({ id: 'p1', version: 1, deleted_at: null, name: 'Parque', category: opts.category === undefined ? "park" : opts.category } as never)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (opts.weather) client.setQueryData(weatherQuery(TRIP).queryKey, { rows: opts.weather, fetchedAt: '2027-06-01T08:00:00Z', fromDevice: false })
  const dayDate = opts.dayDate === undefined ? '2027-06-01' : opts.dayDate
  render(
    <QueryClientProvider client={client}>
      <OutdoorHint tripId={TRIP} dayId="d0" dayDate={dayDate} today={opts.today ?? '2027-06-01'} stop={stopOf(opts.kind ?? 'sight')} />
    </QueryClientProvider>,
  )
}
const settle = () => new Promise((r) => setTimeout(r, 80))

beforeEach(() => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true))
afterEach(() => vi.restoreAllMocks())

describe('OutdoorHint', () => {
  it('shows Outdoor with an accessible rain label for a park on a rainy day today', async () => {
    await renderHint({ weather: [rainy] })
    expect(await screen.findByRole('img', { name: 'Outdoor stop, rain expected' })).toHaveTextContent('Outdoor')
  })

  it('shows it for tomorrow', async () => {
    await renderHint({ weather: [rainy], today: '2027-05-31' })
    expect(await screen.findByText('Outdoor')).toBeInTheDocument()
  })

  it.each([
    ['a dry day', { weather: [dry] }],
    ['a day without forecast', { weather: [{ ...rainy, day_id: 'other' }] }],
    ['a rainy day three days ahead', { weather: [rainy], today: '2027-05-29' }],
    ['a day without a date', { weather: [rainy], dayDate: null }],
    ['a museum on a rainy day', { weather: [rainy], category: 'museum' }],
    ['a park of kind restaurant', { weather: [rainy], kind: 'food' }],
  ])('shows nothing for %s', async (_n, opts) => {
    await renderHint(opts)
    await settle()
    expect(screen.queryByText('Outdoor')).toBeNull()
  })

  it('shows nothing when the place has no stored category', async () => {
    await renderHint({ weather: [rainy], category: null })
    await waitFor(() => expect(screen.queryByText('Outdoor')).toBeNull())
    await settle()
    expect(screen.queryByText('Outdoor')).toBeNull()
  })
})
