import { expect, test } from './fixtures/api'

const me = {
  id: 'u1',
  email: 'ada@example.com',
  display_name: 'Ada',
  home_currency: 'EUR',
  locale: 'en',
  theme: 'system',
}

const list = {
  items: [
    {
      id: 'n1',
      kind: 'settle_up',
      trip_id: 't1',
      payload: { trip: 'Italy 2026', url: '/settings' },
      read_at: null,
      created_at: '2026-11-12T08:00:00Z',
    },
  ],
  unread_count: 1,
  has_more: false,
}

test('notifications: bell shows the unread count, tapping an item marks it read and opens its link', async ({ page, api, context }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('GET', '/api/notifications', { body: list })
  api.mock('POST', '/api/notifications/n1/read', { body: { ...list.items[0], read_at: '2026-11-13T00:00:00Z' } })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.goto('/')
  await page.getByRole('button', { name: 'Notifications, 1 unread' }).click()
  const dialog = page.getByRole('dialog', { name: 'Notifications' })
  await expect(dialog.getByText('There are open balances in Italy 2026.')).toBeVisible()
  const read = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/notifications/n1/read'))
  await dialog.getByRole('button', { name: /Time to settle up/ }).click()
  expect((await read).headers()['x-csrf-token']).toBe('csrf-123')
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
})

test('notifications: shows an error when the list cannot be loaded', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('GET', '/api/notifications', { status: 429, body: { code: 'rate_limited', message: 'x' } })
  await page.goto('/')
  await page.getByRole('button', { name: 'Notifications' }).click()
  await expect(page.getByRole('alert')).toHaveText('Could not load your notifications.')
})

test('notifications: settings explain that push is not set up on the server', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('GET', '/api/push/public-key', { body: { configured: false, public_key: null } })
  await page.goto('/settings')
  await expect(page.getByText(/Push isn't set up on this server/)).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Notifications on this device' })).toBeDisabled()
})
