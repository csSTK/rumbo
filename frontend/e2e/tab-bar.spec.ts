import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
}

function backend(api: Parameters<typeof serveSync>[0]) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
}

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('navigates between Plan, Map, Budget and Bookings with the tab bar', async ({ page, api }) => {
    backend(api)
    await page.goto(`/trips/${TRIP_ID}`)
    const bar = page.getByRole('navigation', { name: 'Trip' })
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await expect(bar).toBeVisible()
    await expect(sheet).toHaveAttribute('data-snap', 'half')
    await expect(bar.getByRole('button', { name: 'Plan' })).toHaveAttribute('aria-current', 'page')
    // Budget and Bookings left the header.
    await expect(page.locator('.trip-page__nav').getByRole('link', { name: 'Budget' })).toHaveCount(0)

    // Map collapses the sheet to its peek; the bar stays clear of it.
    await bar.getByRole('button', { name: 'Map' }).click()
    await expect(sheet).toHaveAttribute('data-snap', 'peek')
    await expect(bar.getByRole('button', { name: 'Map' })).toHaveAttribute('aria-current', 'page')
    const gap = await page.evaluate(() => {
      const s = document.querySelector('.glass-sheet')!.getBoundingClientRect()
      const b = document.querySelector('.tab-bar')!.getBoundingClientRect()
      return { sheetBottom: s.bottom, barTop: b.top, barHeight: b.height, barBottomGap: window.innerHeight - b.bottom }
    })
    expect(gap.sheetBottom).toBeLessThanOrEqual(gap.barTop)
    expect(gap.barHeight).toBe(64)
    expect(gap.barBottomGap).toBe(12)

    await bar.getByRole('button', { name: 'Plan' }).click()
    await expect(sheet).toHaveAttribute('data-snap', 'half')

    // Budget: the bar stays and shows the current tab; Map goes back to the trip with the sheet collapsed.
    await bar.getByRole('link', { name: 'Budget' }).click()
    await expect(page.getByRole('heading', { name: 'Budget' })).toBeVisible()
    await expect(bar.getByRole('link', { name: 'Budget' })).toHaveAttribute('aria-current', 'page')
    await bar.getByRole('link', { name: 'Map' }).click()
    await expect(page.getByRole('region', { name: 'Day plan' })).toHaveAttribute('data-snap', 'peek')

    await bar.getByRole('link', { name: 'Bookings' }).click()
    await expect(page.getByRole('heading', { name: 'Bookings' })).toBeVisible()
    await expect(bar.getByRole('link', { name: 'Bookings' })).toHaveAttribute('aria-current', 'page')
    await bar.getByRole('link', { name: 'Plan' }).click()
    await expect(page.getByRole('region', { name: 'Day plan' })).toHaveAttribute('data-snap', 'half')
  })

  test('tabs are keyboard operable with a visible focus ring', async ({ page, api }) => {
    backend(api)
    await page.goto(`/trips/${TRIP_ID}`)
    const map = page.getByRole('navigation', { name: 'Trip' }).getByRole('button', { name: 'Map' })
    await map.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('region', { name: 'Day plan' })).toHaveAttribute('data-snap', 'peek')
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => getComputedStyle(document.activeElement!).boxShadow)).not.toBe('none')
  })
})

test('desktop has no tab bar and has no section links in the header (the rail has them)', async ({ page, api }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  backend(api)
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Trip', exact: true })).toHaveCount(0)
  await expect(page.locator('.trip-page__nav')).toHaveCount(0)
  const rail = page.getByRole('navigation', { name: 'Trip sections' })
  await expect(rail.getByRole('link', { name: 'Budget' })).toBeVisible()
  await expect(rail.getByRole('link', { name: 'Bookings' })).toBeVisible()
})
