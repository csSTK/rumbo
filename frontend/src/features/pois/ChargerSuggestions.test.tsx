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

function failWith(response: Response | Error) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => (response instanceof Error ? Promise.reject(response) : Promise.resolve(response))),
  )
}

async function setup(language: 'en' | 'de' = 'en') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <ChargerSuggestions tripId={TRIP} legId={LEG} onMarkers={vi.fn()} onPick={vi.fn()} />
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
    await setup('de')
    expect(await openSuggestions('Ladesäulen vorschlagen')).toHaveTextContent(
      'Zu viele Suchen. Versuch es in einer Minute nochmal.',
    )
  })
})
