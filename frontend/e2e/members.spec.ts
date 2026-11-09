import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const id = '11111111-1111-4111-8111-111111111111'
const trip = {
  id,
  title: 'Lofoten',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: '2026-11-09T10:00:00Z',
  updated_at: '2026-11-09T10:00:00Z',
}
const ada = { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada' }
const bob = { user_id: 'u2', email: 'bob@example.com', display_name: 'Bob' }

test('owner invites a member and sees the last-owner error', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  api.mock('GET', `/api/trips/${id}/members`, {
    body: [{ ...ada, role: 'owner' }, { ...bob, role: 'editor' }],
  })
  api.mock('POST', `/api/trips/${id}/members`, {
    status: 201,
    body: { user_id: 'u3', email: 'cy@example.com', display_name: 'cy', role: 'viewer' },
  })
  api.mock('DELETE', `/api/trips/${id}/members/u1`, {
    status: 409,
    body: { code: 'conflict', message: 'A trip needs at least one owner' },
  })

  await page.goto(`/trips/${id}/members`)
  await expect(page.getByRole('heading', { name: 'Members' })).toBeVisible()
  await expect(page.getByRole('listitem', { name: 'Bob' })).toBeVisible()

  await page.getByLabel('Email').fill('cy@example.com')
  await page.getByLabel('Invite role').selectOption('viewer')
  await page.getByRole('button', { name: 'Invite' }).click()
  await expect(page.getByText('Invited cy@example.com')).toBeVisible()

  await page.getByRole('button', { name: 'Leave trip' }).click()
  await expect(page.getByRole('alert')).toContainText('at least one owner')
})

test('viewer sees a read-only list', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'viewer' }))
  api.mock('GET', `/api/trips/${id}/members`, {
    body: [{ ...ada, role: 'viewer' }, { ...bob, role: 'owner' }],
  })

  await page.goto(`/trips/${id}/members`)
  await expect(page.getByRole('listitem', { name: 'Bob' })).toBeVisible()
  await expect(page.getByLabel('Email')).toHaveCount(0)
  await expect(page.getByRole('combobox')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Remove/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Leave trip' })).toBeVisible()
})
