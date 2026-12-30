import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { ChargerSuggestions } from './ChargerSuggestions'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const TRIP = '11111111-1111-4111-8111-111111111111'
const LEG = '22222222-2222-4222-8222-222222222222'

const CHARGING = {
  ev_range_km: 30,
  targets: [
    {
      distance_km: 24,
      longitude: -9.25,
      latitude: 38.75,
      chargers: [
        {
          id: 'poi-ionity',
          name: 'Ionity Sintra',
          longitude: -9.26,
          latitude: 38.76,
          address: null,
          country_code: 'PT',
          timezone: 'Europe/Lisbon',
          category: 'charging',
          opening_hours: null,
          details: {},
          distance_from_route_m: 350,
        },
      ],
    },
  ],
}

function failWith(response: Response | Error) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => (response instanceof Error ? Promise.reject(response) : Promise.resolve(response))),
  )
}

/** Answers every request with the suggestions and returns the requested URLs. */
function answerWithChargers() {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) => {
      urls.push(String(input))
      return Promise.resolve(Response.json(CHARGING))
    }),
  )
  return urls
}

async function setup({
  language = 'en',
  onMarkers = vi.fn(),
  onPick = vi.fn(),
}: { language?: 'en' | 'de'; onMarkers?: (markers: unknown[]) => void; onPick?: (charger: unknown) => void } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <ChargerSuggestions tripId={TRIP} legId={LEG} onMarkers={onMarkers} onPick={onPick} />
    </QueryClientProvider>,
    { language },
  )
}

async function openSuggestions(name = 'Suggest chargers') {
  await userEvent.click(screen.getByRole('button', { name }))
  return screen.findByRole('alert')
}

describe('ChargerSuggestions errors', () => {
  it('asks the user to try again in a minute when the search is rate limited (429)', async () => {
    failWith(Response.json({ code: 'rate_limited', message: 'Too many POI searches' }, { status: 429 }))
    await setup()
    expect(await openSuggestions()).toHaveTextContent('Too many searches. Try again in a minute.')
    expect(screen.queryByText('Could not load charger suggestions. Try again later.')).not.toBeInTheDocument()
  })

  it('explains why there are no suggestions for the leg (422)', async () => {
    failWith(Response.json({ code: 'validation_error', message: 'Leg is within EV range' }, { status: 422 }))
    await setup()
    expect(await openSuggestions()).toHaveTextContent(
      'No charger suggestions for this leg. It may be within your EV range or have no route yet.',
    )
  })

  it('shows the load failure for a provider error (502)', async () => {
    failWith(Response.json({ code: 'bad_gateway', message: 'POI search failed' }, { status: 502 }))
    await setup()
    expect(await openSuggestions()).toHaveTextContent('Could not load charger suggestions. Try again later.')
  })

  it('shows the connection message when the request never reaches the server', async () => {
    failWith(new TypeError('Failed to fetch'))
    await setup()
    expect(await openSuggestions()).toHaveTextContent(
      'Could not reach the server. Check your connection and try again.',
    )
  })

  it('shows the rate limit message in German (du-form)', async () => {
    failWith(Response.json({ code: 'rate_limited', message: 'Too many POI searches' }, { status: 429 }))
    await setup({ language: 'de' })
    expect(await openSuggestions('Ladesäulen vorschlagen')).toHaveTextContent(
      'Zu viele Suchen. Versuch es in einer Minute nochmal.',
    )
  })
})

describe('ChargerSuggestions list', () => {
  it('requests the leg\'s charging suggestions and lists chargers per target with their distance from the route', async () => {
    const urls = answerWithChargers()
    await setup()
    await userEvent.click(screen.getByRole('button', { name: 'Suggest chargers' }))
    expect(await screen.findByRole('button', { name: /Ionity Sintra/ })).toBeInTheDocument()
    expect(screen.getByText(/after 24 km/i)).toBeInTheDocument()
    expect(screen.getByText(/350 m/)).toBeInTheDocument()
    expect(urls.some((url) => url.includes(`/legs/${LEG}/charging-suggestions`))).toBe(true)
  })

  it('shows the chargers on the map through onMarkers', async () => {
    answerWithChargers()
    const onMarkers = vi.fn()
    await setup({ onMarkers })
    await userEvent.click(screen.getByRole('button', { name: 'Suggest chargers' }))
    await screen.findByRole('button', { name: /Ionity Sintra/ })
    expect(onMarkers).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'poi-ionity', name: 'Ionity Sintra', lngLat: [-9.26, 38.76], poi: true }),
    ])
  })
})

describe('ChargerSuggestions pick', () => {
  it('passes the picked charger to onPick, confirms it and closes the list', async () => {
    answerWithChargers()
    const onPick = vi.fn()
    await setup({ onPick })
    await userEvent.click(screen.getByRole('button', { name: 'Suggest chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: /Ionity Sintra/ }))
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: 'poi-ionity', name: 'Ionity Sintra' }))
    expect(await screen.findByText('Added Ionity Sintra to the day.')).toHaveAttribute('role', 'status')
    expect(screen.queryByRole('button', { name: /Ionity Sintra/ })).not.toBeInTheDocument()
  })

  it('allows only one pick per warning', async () => {
    answerWithChargers()
    const onPick = vi.fn()
    await setup({ onPick })
    await userEvent.click(screen.getByRole('button', { name: 'Suggest chargers' }))
    await userEvent.click(await screen.findByRole('button', { name: /Ionity Sintra/ }))
    expect(screen.getByRole('button', { name: 'Suggest chargers' })).toBeDisabled()
    expect(onPick).toHaveBeenCalledTimes(1)
  })
})

describe('ChargerSuggestions offline', () => {
  it('disables the suggest button and explains that a connection is needed', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await setup()
    expect(screen.getByRole('button', { name: 'Suggest chargers' })).toBeDisabled()
    expect(screen.getByText('Suggestions need a connection.')).toBeInTheDocument()
  })
})
