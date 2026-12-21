import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TripPanelHeader } from './TripPanelHeader'
import { seedItinerary } from './testSeed'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => <a href={to} {...rest}>{children}</a>,
}))

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'A very long trip title that goes on and on', start_date: '2027-06-01', end_date: '2027-06-08',
  travel_style: 'road_trip', vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null,
  daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null, version: 1,
  created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', role: 'owner',
}
let notificationCalls = 0
beforeEach(() => {
  notificationCalls = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/notifications')) {
      notificationCalls += 1
      return Response.json({ items: [], unread_count: 2, has_more: false })
    }
    return new Response('{}', { status: 404 })
  }))
})
afterEach(() => vi.unstubAllGlobals())

describe('TripPanelHeader', () => {
  it('shows the trip title, the bell with the unread count and the overflow menu', async () => {
    await seedItinerary(trip, 'owner', [])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await renderWithI18n(<QueryClientProvider client={client}><TripPanelHeader tripId={TRIP_ID} /></QueryClientProvider>)
    expect(await screen.findByText(trip.title)).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Notifications, 2 unread' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'More' })).toBeInTheDocument()
    expect(notificationCalls).toBe(1)
  })

  it('leaves the title to the story cover on Story', async () => {
    await seedItinerary(trip, 'owner', [])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await renderWithI18n(<QueryClientProvider client={client}><TripPanelHeader tripId={TRIP_ID} story /></QueryClientProvider>)
    expect(await screen.findByRole('button', { name: 'More' })).toBeInTheDocument()
    expect(screen.queryByText(trip.title)).not.toBeInTheDocument()
  })
})
