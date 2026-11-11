import { expect, test } from './fixtures/api'

const me = {
  id: 'u1',
  email: 'ada@example.com',
  display_name: 'Ada',
  home_currency: 'EUR',
  locale: 'en',
  theme: 'system',
}

test('settings: theme switches immediately and changes persist via PATCH /api/me', async ({ page, api, context }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('PATCH', '/api/me', { body: { ...me, theme: 'dark' } })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.goto('/')
  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await expect(page.getByLabel('Name')).toHaveValue('Ada')

  const patch = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/api/me'))
  await page.getByRole('radio', { name: 'Dark' }).click({ force: true })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(page.getByRole('radio', { name: 'Dark' })).toBeChecked()
  const request = await patch
  expect(request.postDataJSON()).toEqual({ theme: 'dark' })
  expect(request.headers()['x-csrf-token']).toBe('csrf-123')

  // The server now stores the saved theme and returns it from /auth/me on the next session load.
  api.mock('GET', '/api/auth/me', { body: { ...me, theme: 'dark' } })
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})

test('settings: AI settings entry point opens /settings/ai', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('GET', '/api/ai-settings', { body: { active_provider: null, providers: [] } })
  api.mock('GET', '/api/ai-settings/usage', {
    body: { days: 30, by_feature: [], totals: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 } },
  })
  await page.goto('/settings')
  await page.getByRole('link', { name: /AI settings/ }).click()
  await expect(page).toHaveURL(/\/settings\/ai$/)
  await expect(page.getByRole('heading', { level: 1, name: 'AI settings' })).toBeVisible()
})

test('settings: the saved dark theme applies on load without opening Settings', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: { ...me, theme: 'dark' } })
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})
