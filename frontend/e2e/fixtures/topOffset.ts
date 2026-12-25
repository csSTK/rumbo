import type { Page } from '@playwright/test'
import { blockTiles } from './phone'
import { withoutWebGL } from './tiles'
import { mockMembersPage } from './members'
import { FakeSyncServer, serveSync } from './syncServer'
import type { test } from './api'

export const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
export const TOP_OFFSET_PATHS = ['/today', '/bookings', '/budget', '/checklist', '/wishlist', '/essentials', '/members']

const trip = {
  id: TRIP_ID, title: 'Lisbon weekend', start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

type Api = Parameters<Parameters<typeof test>[2]>[0]['api']

export async function setupTopOffset(page: Page, api: Api) {
  api.signedIn()
  await blockTiles(page)
  await withoutWebGL(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [] })
  mockMembersPage(api, TRIP_ID)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
}

/** The first back link of the page and the padding-top of its page section. */
export function readTop(page: Page) {
  return page.evaluate(() => {
    const back = document.querySelector<HTMLElement>('[class$="__back"]')
    const section = back?.closest('section') ?? null
    return {
      y: back ? back.getBoundingClientRect().top : -1,
      paddingTop: section ? parseFloat(getComputedStyle(section).paddingTop) : -1,
    }
  })
}
