import { expect, test } from './fixtures/api'

const none = { provider: null, hint: null, status: null, providers_available: ['google', 'caldav'] }
const connected = { provider: 'caldav', hint: 'ada@icloud.com', status: 'active', providers_available: ['google', 'caldav'] }

test('calendar sync: connect CalDAV with a faked provider and see the hint', async ({ page, api, context }) => {
  api.signedIn()
  api.mock('GET', '/api/me/calendar-account', { body: none })
  api.mock('POST', '/api/me/calendar-account/caldav', { status: 201, body: connected })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.goto('/settings/calendar')
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar sync' })).toBeVisible()
  await page.getByLabel('Server URL').fill('https://caldav.icloud.com')
  await page.getByLabel('Username').fill('ada@icloud.com')
  await page.getByLabel('App password').fill('app-secret')
  const post = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/calendar-account/caldav'))
  await page.getByRole('button', { name: 'Connect CalDAV' }).click()
  const request = await post
  expect(request.postDataJSON()).toEqual({ url: 'https://caldav.icloud.com', username: 'ada@icloud.com', password: 'app-secret' })
  expect(request.headers()['x-csrf-token']).toBe('csrf-123')
  await expect(page.getByText('ada@icloud.com')).toBeVisible()
  await expect(page.getByText('app-secret')).toHaveCount(0)
})

test('calendar sync: the OAuth return shows the connected state and clears the URL', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/me/calendar-account', { body: { ...connected, provider: 'google', hint: 'ada@gmail.com' } })
  await page.goto('/settings/calendar?result=connected')
  await expect(page.getByText('Your calendar is connected.')).toBeVisible()
  await expect(page.getByText('ada@gmail.com')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible()
  await expect(page).toHaveURL(/\/settings\/calendar$/)
})
