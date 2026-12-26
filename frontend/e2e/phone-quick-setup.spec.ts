import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const SEED = {
  id: '22222222-2222-4222-8222-222222222222', title: 'Seed', start_date: null, end_date: null, travel_style: 'road_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null,
}
const PLACES: Record<string, object> = {
  Lis: { id: 'p-lis', name: 'Lisbon', longitude: -9.14, latitude: 38.72, address: 'Lisbon, Portugal', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' },
  Por: { id: 'p-porto', name: 'Porto', longitude: -8.61, latitude: 41.15, address: 'Porto, Portugal', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' },
}

test('phone: create a trip, set places and nights in Quick setup, then reopen it from the menu', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip: SEED })
  server.trips = []
  server.memberships = []
  serveSync(api, server)
  await page.route(/\/api\/trips\/[0-9a-f-]{36}\/feasibility$/, (r) => r.fulfill({ json: [] }))
  await page.route('**/api/places/search*', (r) => {
    const q = new URL(r.request().url()).searchParams.get('q') ?? ''
    return r.fulfill({ json: [PLACES[q.slice(0, 3)] ?? PLACES.Por] })
  })

  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const create = page.getByRole('dialog', { name: 'Where to?' })
  await create.getByLabel('From').fill('2027-06-01')
  await create.getByLabel('To', { exact: true }).fill('2027-06-05')
  await create.getByRole('button', { name: 'Create trip' }).click()

  const quick = page.getByRole('dialog', { name: 'Quick setup' })
  await expect(quick).toBeVisible()
  for (const [query, name, nights] of [['Lis', 'Lisbon', '2'], ['Por', 'Porto', '2']] as const) {
    await quick.getByRole('searchbox', { name: 'Search a place to stay' }).fill(query)
    await quick.getByLabel('Nights', { exact: true }).fill(nights)
    await quick.getByRole('button', { name: new RegExp(name) }).click()
    await expect(quick.getByRole('group', { name: `Nights in ${name}` })).toContainText(nights)
  }
  await quick.getByRole('button', { name: 'Done' }).click()
  await expect(quick).toBeHidden()

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet).toHaveAttribute('data-snap', 'half')
  await expect(sheet.getByRole('group', { name: 'Stay Lisbon' })).toBeVisible()
  await expect(sheet.getByRole('group', { name: 'Stay Porto' })).toBeVisible()
  // Two stays start folded in the Cities view; the day rows are counted in Day by day.
  await sheet.getByRole('button', { name: 'Day by day' }).tap()
  await expect(sheet.getByRole('group', { name: 'Stay Lisbon' }).getByRole('button', { name: /^Day \d/ })).toHaveCount(2)
  await expect(sheet.getByRole('group', { name: 'Stay Porto' }).getByRole('button', { name: /^Day \d/ })).toHaveCount(2)

  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Quick setup' }).click()
  const again = page.getByRole('dialog', { name: 'Quick setup' })
  await expect(again.getByRole('group', { name: 'Nights in Lisbon' })).toContainText('2')
  await expect(again.getByRole('group', { name: 'Nights in Porto' })).toContainText('2')
})
