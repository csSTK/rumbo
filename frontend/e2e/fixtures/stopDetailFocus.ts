import type { Page } from '@playwright/test'
import { expect } from './api'
import { FakeSyncServer, serveSync } from './syncServer'

export const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Lisbon weekend', start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

type Api = Parameters<typeof serveSync>[0]

/** One day with six stops, so the 4th stop's detail starts below the visible area of the sheet. */
export function sixStopTrip(api: Api) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  for (let i = 0; i < 6; i++) {
    server.addPlace(`p${i}`, `Place ${i + 1}`, -9.13 + i * 0.01, 38.71)
    server.addStop(`s${i}`, 'd1', i, `p${i}`)
  }
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
}

/** Opens the 4th stop, checks the detail sits inside the scrolling sheet body with the title focused, then Back. */
export async function checkFourthStop(page: Page, timeout: number) {
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click({ timeout })
  await expect(page.getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible()
  const row = sheet.getByRole('button', { name: 'Details for Place 4' })
  await row.click()

  const detail = sheet.getByRole('region', { name: 'Stop details' })
  const back = detail.getByRole('button', { name: 'Back to day' })
  const title = detail.getByRole('heading', { name: 'Place 4' })
  await expect(title).toBeFocused()

  // The nearest scrolling ancestor of the detail is the sheet body; wait for a smooth scroll to settle.
  const fits = (loc: typeof back) =>
    loc.evaluate((el) => {
      let box: Element | null = el
      while (box && !['auto', 'scroll'].includes(getComputedStyle(box).overflowY)) box = box.parentElement
      if (!box) return false
      const c = box.getBoundingClientRect()
      const r = el.getBoundingClientRect()
      return r.top >= c.top - 1 && r.bottom <= c.bottom + 1
    })
  await expect.poll(() => fits(back)).toBe(true)
  await expect.poll(() => fits(title)).toBe(true)
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('H2')

  await back.click()
  await expect(row).toBeFocused()
  await expect.poll(() => fits(row)).toBe(true)
}
