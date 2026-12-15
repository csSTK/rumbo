import type { Page, Request } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { mockMembersPage } from './fixtures/members'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const id = '11111111-1111-4111-8111-111111111111'
const trip = {
  id,
  title: 'Lofoten',
  start_date: '2026-07-01',
  end_date: '2026-07-05',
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
const TOKEN = 'tok_AbC123-xyz'
const JOIN_URL = `https://rumbo.example/join/${TOKEN}`
const preview = { trip_title: 'Lofoten', owner_name: 'Ada', role: 'editor', start_date: '2026-07-01', end_date: '2026-07-05' }
const unauthorized = { status: 401, body: { code: 'unauthorized', message: 'Not signed in' } }
const link = {
  id: 'l1',
  role: 'viewer',
  expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  max_uses: 20,
  use_count: 0,
  created_at: '2026-12-10T10:00:00Z',
  members: [] as unknown[],
}

/** Records every POST to /api/join/ so a test can prove nothing was sent before a click. */
function trackJoinPosts(page: Page): Request[] {
  const posts: Request[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname.startsWith('/api/join/')) posts.push(r)
  })
  return posts
}

test('owner creates, copies and revokes an invite link', async ({ page, api, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  api.mock('GET', `/api/trips/${id}/members`, { body: [{ ...ada, role: 'owner' }] })
  api.mock('GET', `/api/trips/${id}/invites`, { body: [] })
  mockMembersPage(api, id)
  api.mock('GET', `/api/trips/${id}/invite-links`, { body: [] })
  api.mock('POST', `/api/trips/${id}/invite-links`, {
    status: 201,
    respond: () => {
      // The list now holds the link (without its token).
      api.mock('GET', `/api/trips/${id}/invite-links`, { body: [link] })
      return { ...link, token: TOKEN, url: JOIN_URL }
    },
  })
  api.mock('DELETE', `/api/trips/${id}/invite-links/l1`, {
    status: 204,
    respond: () => {
      api.mock('GET', `/api/trips/${id}/invite-links`, { body: [] })
      return null
    },
  })

  await page.goto(`/trips/${id}/members`)
  await expect(page.getByRole('heading', { name: 'Invite link' })).toBeVisible()

  await page.getByRole('button', { name: 'Create invite link' }).click()
  const sheet = page.getByRole('dialog', { name: 'New invite link' })
  await sheet.getByLabel('Role').selectOption('viewer')
  const created = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/api/trips/${id}/invite-links`))
  await sheet.getByRole('button', { name: 'Create link' }).click()
  expect((await created).postDataJSON()).toEqual({ role: 'viewer', expires_in_days: 7, max_uses: 20 })

  const result = page.getByRole('dialog', { name: 'Your invite link' })
  await expect(result.getByLabel('Link')).toHaveValue(JOIN_URL)
  await result.getByRole('button', { name: 'Copy' }).click()
  await expect(result.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(JOIN_URL)
  await result.getByRole('button', { name: 'Done' }).click()
  await expect(result).toHaveCount(0)

  const row = page.getByRole('listitem', { name: 'Viewer link' })
  await expect(row).toContainText('Expires in 7 days')
  await expect(row).toContainText('0 of 20 used')
  await expect(row).toContainText('Nobody has joined yet.')
  // The token is shown once and never listed again.
  await expect(page.getByText(TOKEN)).toHaveCount(0)

  // Cancelling the confirm revokes nothing; confirming does.
  await row.getByRole('button', { name: 'Revoke Viewer link' }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('Revoke this link?')
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(row).toBeVisible()

  const revoked = page.waitForRequest((r) => r.method() === 'DELETE' && r.url().endsWith('/invite-links/l1'))
  await row.getByRole('button', { name: 'Revoke Viewer link' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke', exact: true }).click()
  await revoked
  await expect(row).toHaveCount(0)
})

test('a second signed-in user previews the link and joins only on the button', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'editor' }))
  api.mock('GET', `/api/join/${TOKEN}`, { body: { ...preview, already_member: false } })
  api.mock('GET', `/api/trips/${id}/members`, { body: [{ ...ada, role: 'owner' }] })
  api.mock('GET', `/api/trips/${id}/feasibility`, { body: [] })
  api.mock('POST', `/api/join/${TOKEN}`, { body: { trip_id: id, joined: true } })
  const posts = trackJoinPosts(page)

  await page.goto(`/join/${TOKEN}`)
  await expect(page.getByRole('heading', { name: 'Lofoten' })).toBeVisible()
  await expect(page.getByText('Ada invited you to join this trip.')).toBeVisible()
  await expect(page.getByText('You would join as editor.')).toBeVisible()
  const joinButton = page.getByRole('button', { name: 'Join trip' })
  await expect(joinButton).toBeEnabled()
  expect(posts).toHaveLength(0)

  await joinButton.click()
  await expect(page).toHaveURL(new RegExp(`/trips/${id}$`))
  expect(posts).toHaveLength(1)
})

test('an existing member sends no request on load and Open trip is the idempotent join', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'editor' }))
  api.mock('GET', `/api/join/${TOKEN}`, { body: { ...preview, already_member: true } })
  api.mock('GET', `/api/trips/${id}/members`, { body: [{ ...ada, role: 'owner' }] })
  api.mock('GET', `/api/trips/${id}/feasibility`, { body: [] })
  api.mock('POST', `/api/join/${TOKEN}`, { body: { trip_id: id, joined: false } })
  const posts = trackJoinPosts(page)

  await page.goto(`/join/${TOKEN}`)
  await expect(page.getByText('You are already a member of this trip.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Join trip' })).toHaveCount(0)
  const open = page.getByRole('button', { name: 'Open trip' })
  await expect(open).toBeEnabled()
  expect(posts).toHaveLength(0)

  await open.click()
  await expect(page).toHaveURL(new RegExp(`/trips/${id}$`))
  expect(posts).toHaveLength(1)
})

test('a signed-out visitor signs in and comes back to the preview', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('GET', `/api/join/${TOKEN}`, { body: { ...preview, already_member: null } })
  const posts = trackJoinPosts(page)

  await page.goto(`/join/${TOKEN}`)
  await expect(page.getByRole('heading', { name: 'Lofoten' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Join trip' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Sign in to join' }).click()
  await page.waitForURL((url) => url.pathname === '/login', { waitUntil: 'load' })
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Rumbo' })).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('rumbo.returnTo') ?? 'null')?.path)).toBe(`/join/${TOKEN}`)

  // Signing in: the mocked session exists now, and the app returns to the invite, not the trip list.
  api.mock('POST', '/api/auth/link', { status: 202 })
  api.mock('POST', '/api/auth/code', { status: 204 })
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Send sign-in link' }).click()
  await page.getByLabel('Sign-in code').fill('123456')
  api.signedIn()
  api.mock('GET', `/api/join/${TOKEN}`, { body: { ...preview, already_member: false } })
  await page.getByRole('button', { name: 'Sign in with code' }).click()
  await page.waitForURL((url) => url.pathname === `/join/${TOKEN}`, { waitUntil: 'load' })
  await expect(page.getByRole('button', { name: 'Join trip' })).toBeEnabled()
  expect(posts).toHaveLength(0)
})

test('an invalid link shows the no-longer-valid page', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/join/dead-token', {
    status: 404,
    body: { code: 'invite_link_invalid', message: 'Invalid link' },
  })
  const posts = trackJoinPosts(page)

  await page.goto('/join/dead-token')
  await expect(page.getByRole('heading', { name: 'This invite link is no longer valid' })).toBeVisible()
  await expect(page.getByText('Ask the person who shared it for a new link.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Join trip' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Go to start page' })).toBeVisible()
  expect(posts).toHaveLength(0)
})
