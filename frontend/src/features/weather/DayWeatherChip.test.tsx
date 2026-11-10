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

  it('shows only the parts that exist when values are missing', async () => {
    stubApi({
      'GET /api/trips/t1/weather': () =>
        Response.json([
          { ...W1, day_id: 'a', weather_code: null, temp_max: 10.2, temp_min: null },
          { ...W1, day_id: 'b', weather_code: 0, temp_max: null, temp_min: null },
          { ...W1, day_id: 'c', weather_code: null, temp_max: null, temp_min: null },
        ]),
    })
    const a = renderChip('a')
    const chipA = await screen.findByLabelText(/high 10 degrees/)
    expect(chipA).toHaveTextContent('10°')
    expect(chipA).not.toHaveTextContent('0° / 0°')
    expect(chipA.getAttribute('aria-label')).not.toMatch(/Partly cloudy|low/)
    a.unmount()
    renderChip('b')
    const chipB = await screen.findByLabelText(/^Clear in Porto$/)
    expect(chipB).not.toHaveTextContent('°')
  })

  it('leaves out the location from the label when the location is unknown', async () => {
    stubApi({
      'GET /api/trips/t1/weather': () =>
        Response.json([
          { ...W1, day_id: 'a', location_name: null },
          { ...W1, day_id: 'b', weather_code: null, location_name: null },
        ]),
    })
    const a = renderChip('a')
    const chipA = await screen.findByLabelText(/^Rain, high 15 degrees, low 7 degrees$/)
    expect(chipA.getAttribute('aria-label')).not.toMatch(/null/)
    a.unmount()
    renderChip('b')
    const chipB = await screen.findByLabelText(/^high 15 degrees, low 7 degrees$/)
    expect(chipB.getAttribute('aria-label')).not.toMatch(/null|Forecast/)
  })

  it('renders nothing when every value is missing', async () => {
    const calls = stubApi({
      'GET /api/trips/t1/weather': () =>
        Response.json([{ ...W1, weather_code: null, temp_max: null, temp_min: null }]),
    })
    const { container } = renderChip('d1')
    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    await new Promise((r) => setTimeout(r, 20))
    expect(container).toBeEmptyDOMElement()
  })
})
