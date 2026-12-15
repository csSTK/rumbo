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
  await page.getByRole('radio', { name: 'Dark' }).click()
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

test('settings: the back link at the top of the page returns to the trip list', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('GET', '/api/trips', { body: [] })
  await page.goto('/settings')
  const back = page.getByRole('link', { name: 'Back' })
  await expect(back).toBeVisible()
  await back.click()
  await expect(page).toHaveURL(/\/$/)
})

test('settings: AI settings entry point opens /settings/ai', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('GET', '/api/ai-settings', { body: { active_provider: null, providers: [] } })
  api.mock('GET', '/api/ai-settings/usage', {
    body: { days: 30, by_feature: [], totals: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 } },
  })
  await page.goto('/settings')
  // The booking-import card repeats an 'AI settings' link to the same page when no key is saved (keyless mock below),
  // so the link is scoped to the Assistant card rather than matched page-wide.
  const assistant = page.locator('.settings__card', { has: page.getByRole('heading', { level: 2, name: 'Assistant' }) })
  await assistant.getByRole('link', { name: 'AI settings' }).click()
  await expect(page).toHaveURL(/\/settings\/ai$/)
  await expect(page.getByRole('heading', { level: 1, name: 'AI settings' })).toBeVisible()
})

test('settings: the saved dark theme applies on load without opening Settings', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: { ...me, theme: 'dark' } })
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})

test('settings: sign out on all devices asks first, then ends every session and returns to sign-in', async ({ page, api, context }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/logout-all', { status: 204 })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Sign out on all devices' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('every device, including this one')

  // Cancel keeps the session.
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()

  api.mock('GET', '/api/auth/me', { status: 401, body: { code: 'unauthorized', message: 'Not signed in' } }) // the session is gone
  const request = page.waitForRequest((r) => r.url().endsWith('/api/auth/logout-all'))
  await page.getByRole('button', { name: 'Sign out on all devices' }).click()
  await page.getByRole('button', { name: 'Sign out everywhere' }).click()
  expect((await request).headers()['x-csrf-token']).toBe('csrf-123')
  await expect(page).toHaveURL(/\/login$/)
})

test('settings: a failed sign-out on all devices keeps the user signed in and says so', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('POST', '/api/auth/logout-all', { status: 500, body: { code: 'internal_error', message: 'x' } })
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Sign out on all devices' }).click()
  await page.getByRole('button', { name: 'Sign out everywhere' }).click()
  await expect(page.getByRole('alert')).toContainText('Could not sign you out')
  await expect(page).toHaveURL(/\/settings$/)
})

test('settings: the home country is set and cleared through PATCH /api/me', async ({ page, api, context }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: { ...me, home_country: null } })
  api.mock('PATCH', '/api/me', { body: { ...me, home_country: 'PT' } })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.goto('/settings')
  const select = page.getByLabel('Home country')
  await expect(select).toHaveValue('')
  await select.selectOption('PT')
  const set = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/api/me'))
  await page.getByRole('button', { name: 'Save' }).click()
  expect((await set).postDataJSON()).toMatchObject({ home_country: 'PT' })
  await expect(select).toHaveValue('PT')

  api.mock('PATCH', '/api/me', { body: { ...me, home_country: null } })
  await select.selectOption({ label: 'Not set' })
  const clear = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/api/me'))
  await page.getByRole('button', { name: 'Save' }).click()
  expect((await clear).postDataJSON()).toMatchObject({ home_country: null })
  await expect(select).toHaveValue('')
})
