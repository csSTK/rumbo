import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubApi } from '../assistant/testUtil'
import { db } from '../../shared/offline/db'
import type { DayWeather } from './api'
import { DayWeatherChip } from './DayWeatherChip'

const W1: DayWeather = {
  day_id: 'd1', date: '2026-11-10', weather_code: 61, temp_max: 14.6, temp_min: 7.2,
  precipitation_mm: 4, precipitation_probability: 80, wind_gusts_kmh: 30, location_name: 'Porto',
}

function renderChip(dayId: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <DayWeatherChip tripId="t1" dayId={dayId} />
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  await db.meta.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('DayWeatherChip', () => {
  it('shows condition and max/min for a day with a forecast', async () => {
    stubApi({ 'GET /api/trips/t1/weather': () => Response.json([W1]) })
    renderChip('d1')
    const chip = await screen.findByLabelText(/Rain/)
    expect(chip).toHaveTextContent('15°')
    expect(chip).toHaveTextContent('7°')
  })

  it('renders nothing for a day without data', async () => {
    const calls = stubApi({ 'GET /api/trips/t1/weather': () => Response.json([W1]) })
    const { container } = renderChip('d2')
    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    await new Promise((r) => setTimeout(r, 20))
    expect(container).toBeEmptyDOMElement()
  })

  it('renders nothing when the forecast is empty', async () => {
    const calls = stubApi({ 'GET /api/trips/t1/weather': () => Response.json([]) })
    const { container } = renderChip('d1')
    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    await new Promise((r) => setTimeout(r, 20))
    expect(container).toBeEmptyDOMElement()
  })

  it('serves the last result from the device when offline', async () => {
    stubApi({ 'GET /api/trips/t1/weather': () => Response.json([W1]) })
    const first = renderChip('d1')
    await screen.findByLabelText(/Rain/)
    first.unmount()
    stubApi({ 'GET /api/trips/t1/weather': () => Response.error() })
    renderChip('d1')
    expect(await screen.findByLabelText(/Rain/)).toBeInTheDocument()
  })
})
