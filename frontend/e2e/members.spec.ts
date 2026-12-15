import { expect, test } from './fixtures/api'
import { mockMembersPage } from './fixtures/members'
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
  mockMembersPage(api, id)
  api.mock('GET', `/api/trips/${id}/members`, {
    body: [{ ...ada, role: 'owner' }, { ...bob, role: 'owner' }],
  })
  api.mock('GET', `/api/trips/${id}/invites`, { body: [] })
  api.mock('POST', `/api/trips/${id}/members`, {
    status: 201,
    body: { id: 'i1', email: 'cy@example.com', role: 'viewer', status: 'pending', created_at: '2026-11-10T10:00:00Z' },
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
  await page.getByRole('button', { name: 'Invite', exact: true }).click()
  await expect(page.getByText('Invited cy@example.com')).toBeVisible()

  await page.getByRole('button', { name: 'Leave trip' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Leave trip' }).click()
  await expect(page.getByRole('alert')).toContainText('at least one owner')
})

test('viewer sees a read-only list', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'viewer' }))
  mockMembersPage(api, id, { role: 'viewer' })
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

test('invitee accepts an invitation from the trip list', async ({ page, api }) => {
  api.signedIn()
  const invite = {
    id: 'i1',
    trip_id: id,
    trip_title: 'Lofoten',
    role: 'editor',
    invited_by_name: 'Ada',
    created_at: '2026-11-10T10:00:00Z',
  }
  api.mock('GET', '/api/invites', { body: [invite] })
  api.mock('POST', '/api/invites/i1/accept', { body: { ...trip, role: 'editor' } })

  await page.goto('/')
  const card = page.getByRole('listitem', { name: 'Invitation to Lofoten' })
  await expect(card).toContainText('Ada invited you as editor')
  api.mock('GET', '/api/invites', { body: [] })
  await page.getByRole('button', { name: 'Accept invitation to Lofoten' }).click()
  await expect(card).toHaveCount(0)
})

test('owner revokes a pending invitation', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  mockMembersPage(api, id)
  api.mock('GET', `/api/trips/${id}/members`, { body: [{ ...ada, role: 'owner' }] })
  api.mock('GET', `/api/trips/${id}/invites`, {
    body: [{ id: 'i1', email: 'cy@example.com', role: 'viewer', status: 'pending', created_at: '2026-11-10T10:00:00Z' }],
  })
  api.mock('DELETE', `/api/trips/${id}/invites/i1`, { status: 204 })

  await page.goto(`/trips/${id}/members`)
  const pending = page.getByRole('listitem', { name: 'Invitation for cy@example.com' })
  await expect(pending).toBeVisible()
  api.mock('GET', `/api/trips/${id}/invites`, { body: [] })
  await pending.getByRole('button', { name: /Revoke/ }).click()
  await expect(pending).toHaveCount(0)
})

test('sole owner sees a hint instead of Leave', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  mockMembersPage(api, id)
  api.mock('GET', `/api/trips/${id}/members`, { body: [{ ...ada, role: 'owner' }, { ...bob, role: 'editor' }] })
  api.mock('GET', `/api/trips/${id}/invites`, { body: [] })

  await page.goto(`/trips/${id}/members`)
  await expect(page.getByRole('listitem', { name: 'Bob' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Leave trip' })).toHaveCount(0)
  await expect(page.getByText('To leave, make someone else an owner first.')).toBeVisible()
})

test('cancelling the Remove and Leave confirmations sends no request', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  mockMembersPage(api, id)
  api.mock('GET', `/api/trips/${id}/members`, { body: [{ ...ada, role: 'owner' }, { ...bob, role: 'owner' }] })
  api.mock('GET', `/api/trips/${id}/invites`, { body: [] })
  const deletes: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'DELETE') deletes.push(r.url())
  })

  await page.goto(`/trips/${id}/members`)
  await expect(page.getByRole('listitem', { name: 'Bob' })).toBeVisible()
  for (const name of ['Leave trip', 'Remove Bob']) {
    await page.getByRole('button', { name }).click()
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
  }
  expect(deletes).toEqual([])
})
