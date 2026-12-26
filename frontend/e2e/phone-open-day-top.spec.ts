import { expect, test } from './fixtures/api'
import { setPlanView } from './fixtures/planView'
import { LOAD } from './fixtures/phone'
import { rowOffsetInScroller } from './fixtures/rowAtTop'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-05-03', end_date: '2027-05-05', travel_style: 'road_trip', vehicle_profile: 'car',
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
  version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

test.use({ reducedMotion: 'reduce' })

for (const withStays of [false, true]) {
  test(`an opened day row sits at the top edge of the sheet ${withStays ? 'with' : 'without'} stays`, async ({ page, api }) => {
    api.signedIn()
    const server = new FakeSyncServer({ trip, role: 'owner' })
    server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
    server.addPlace('p-sin', 'Sintra', -9.38, 38.8)
    if (withStays) server.addStay('A', TRIP_ID, 0, 'p-lis', 2)
    if (withStays) server.addStay('B', TRIP_ID, 1, 'p-sin', 1)
    for (let i = 0; i < 3; i++) server.addDay(`d${i + 1}`, TRIP_ID, i, withStays ? (i < 2 ? 'A' : 'B') : null)
    server.addStop('s1', 'd1', 0, 'p-lis')
    server.addStop('s2', 'd1', 1, 'p-sin')
    serveSync(api, server)
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
    await setPlanView(page, TRIP_ID, 'days')
    await page.goto(`/trips/${TRIP_ID}`, { timeout: LOAD })
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: 'Day 1', exact: true }).tap({ timeout: LOAD })
    await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible()
    await expect(async () => {
      const { offset, scroller } = await rowOffsetInScroller(sheet.locator('.day-row[data-open]'))
      expect(Math.abs(offset), `row offset in ${scroller}`).toBeLessThanOrEqual(1)
    }).toPass({ timeout: 3000 })
  })
}

for (const viaLink of [false, true]) {
  test(`an opened day row sits at the top edge in the Cities view ${viaLink ? 'opened by a link' : 'after unfolding a city'}`, async ({ page, api }) => {
    api.signedIn()
    const server = new FakeSyncServer({ trip, role: 'owner' })
    server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
    server.addPlace('p-sin', 'Sintra', -9.38, 38.8)
    server.addStay('A', TRIP_ID, 0, 'p-lis', 2)
    server.addStay('B', TRIP_ID, 1, 'p-sin', 1)
    for (let i = 0; i < 3; i++) server.addDay(`d${i + 1}`, TRIP_ID, i, i < 2 ? 'A' : 'B')
    server.addStop('s1', 'd1', 0, 'p-lis')
    server.addStop('s2', 'd1', 1, 'p-sin')
    serveSync(api, server)
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
    await page.goto(`/trips/${TRIP_ID}${viaLink ? '?day=d2' : ''}`, { timeout: LOAD })
    const sheet = page.getByRole('region', { name: 'Day plan' })
    if (!viaLink) {
      await sheet.getByRole('button', { name: /^Lisbon/ }).tap({ timeout: LOAD })
      await sheet.getByRole('button', { name: 'Day 1', exact: true }).tap()
    }
    await expect(sheet.getByRole('list', { name: viaLink ? 'Timeline of Day 2' : 'Timeline of Day 1' })).toBeVisible({ timeout: LOAD })
    await expect(async () => {
      const { offset, scroller } = await rowOffsetInScroller(sheet.locator('.day-row[data-open]'))
      expect(Math.abs(offset), `row offset in ${scroller}`).toBeLessThanOrEqual(1)
    }).toPass({ timeout: 3000 })
  })
}
