import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'

const user = { id: 'u1', email: 'ada@example.com', display_name: '' }
const unauthorized = { status: 401, body: { code: 'unauthorized', message: 'Not signed in' } }

/** Two cold document loads (the sign-in page, then the app): triple the test budget, as a loaded dev server needs. */
function twoDocumentLoads() {
  test.slow()
}

/**
 * Signing in with a code or a confirmed link ends in `window.location.replace('/')`: a second full
 * document load whose lazy dev-server modules can take longer than an assertion's 5 s under load.
 * Wait for that navigation to finish first, then for the screen.
 */
async function expectTripListAfterReload(page: Page) {
  await page.waitForURL((url) => url.pathname === '/', { waitUntil: 'load' })
  await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
}

/**
 * The signed-out redirect to /login is client-side, after the lazy app modules and the /me answer have
 * loaded: a navigation wait (test timeout, not the 5 s assertion budget), then the rendered sign-in page,
 * which proves the remembered trip path has been stored before the caller leaves.
 */
async function expectSignInRedirect(page: Page) {
  await page.waitForURL((url) => url.pathname === '/login', { waitUntil: 'load' })
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Rumbo' })).toBeVisible()
}

test('an unauthenticated visitor lands on sign-in', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  await page.goto('/')
  await expectSignInRedirect(page)
})

test('requesting a link shows the check-your-mail screen', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/link', { status: 202 })
  await page.goto('/login')
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Send sign-in link' }).click()
  await expect(page.getByRole('heading', { name: 'Check your mail' })).toBeVisible()
  await expect(page.getByText(/ada@example\.com/)).toBeVisible()
})

test('after requesting a link, the code from another device signs in', async ({ page, api }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/link', { status: 202 })
  api.mock('POST', '/api/auth/code', { status: 204 })
  await page.goto('/login')
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Send sign-in link' }).click()
  await page.getByLabel('Sign-in code').fill('123456')
  api.mock('GET', '/api/auth/me', { body: user }) // the session now exists
  api.mock('GET', '/api/trips', { body: [] })
  const code = page.waitForRequest((r) => r.url().endsWith('/api/auth/code') && r.method() === 'POST')
  await page.getByRole('button', { name: 'Sign in with code' }).click()
  expect((await code).postDataJSON()).toEqual({ code: '123456' })
  await expectTripListAfterReload(page)
})

test('a link opened on another device shows the code instead of signing in', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/verify', {
    body: { status: 'code', code: '482913', device_hint: 'Firefox on Windows', requested_at: '2026-12-06T10:00:00Z' },
  })
  await page.goto('/login/confirm#token=tok-123')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByText('482913')).toBeVisible()
  await expect(page.getByText(/only enter this code on the device where you asked/i)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in on this device anyway' })).toBeVisible()
})

test('reloading /login while a code is awaited keeps the code field', async ({ page, api }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/link', { status: 202 })
  await page.goto('/login')
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Send sign-in link' }).click()
  await expect(page.getByLabel('Sign-in code')).toBeVisible()
  await page.reload({ waitUntil: 'load' })
  await expect(page.getByLabel('Sign-in code')).toBeVisible()
  await expect(page.getByLabel('Email')).toHaveCount(0)
  expect(page.url()).not.toContain('code')
})

test('reloading the code screen of a link opened on another device shows the code again', async ({ page, api }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/verify', {
    body: { status: 'code', code: '482913', device_hint: 'Firefox on Windows', requested_at: '2026-12-06T10:00:00Z' },
  })
  await page.goto('/login/confirm#token=tok-123')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByText('482913')).toBeVisible()
  await page.reload({ waitUntil: 'load' })
  await expect(page.getByText('482913')).toBeVisible()
  await expect(page.getByText(/open the link from the email again/i)).toBeVisible()
  expect(page.url()).not.toContain('482913')
  expect(page.url()).not.toContain('tok-123')
})

test('a wrong code after a reload points to Use a different email, not to a new link', async ({ page, api }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/link', { status: 202 })
  api.mock('POST', '/api/auth/code', { status: 400, body: { code: 'invalid_code', message: 'invalid' } })
  await page.goto('/login')
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Send sign-in link' }).click()
  await expect(page.getByLabel('Sign-in code')).toBeVisible()
  await page.reload({ waitUntil: 'load' })
  await page.getByLabel('Sign-in code').fill('000000')
  await page.getByRole('button', { name: 'Sign in with code' }).click()
  await expect(page.getByRole('alert')).toContainText('wrong or expired')
  // The address is not kept across a reload, so there is nothing to resend to: the hint names the way out.
  await expect(page.getByText(/use 'Use a different email' and enter your address again/i)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send a new link' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Use a different email' }).click()
  await expect(page.getByLabel('Email')).toBeVisible()
  await expect(page.getByLabel('Sign-in code')).toHaveCount(0)
})

test('signing out while a code is marked pending clears it, so the next sign-in page shows the email form', async ({ page, api, context }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', { body: user })
  api.mock('GET', '/api/trips', { body: [] })
  api.mock('POST', '/api/auth/logout', { status: 204 })
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  // A code was awaited in this tab earlier (the flag is the one LoginPage sets after requesting a link).
  await page.evaluate(() => window.sessionStorage.setItem('rumbo.login.codePending', String(Date.now())))
  api.mock('GET', '/api/auth/me', unauthorized)
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByLabel('Email')).toBeVisible()
  await expect(page.getByLabel('Sign-in code')).toHaveCount(0)
  expect(await page.evaluate(() => window.sessionStorage.getItem('rumbo.login.codePending'))).toBeNull()
})

test('reloading the confirm page after its stored code is gone shows the invalid-link state', async ({ page, api }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/verify', {
    body: { status: 'code', code: '482913', device_hint: null, requested_at: '2026-12-06T10:00:00Z' },
  })
  await page.goto('/login/confirm#token=tok-123')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByText('482913')).toBeVisible()
  // The history entry that held the code is lost (a restored session, evicted state): only the address is left.
  await page.evaluate(() => window.history.replaceState(null, ''))
  await page.reload({ waitUntil: 'load' })
  await expect(page.getByRole('alert')).toContainText('expired or invalid')
  await expect(page.getByText('482913')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Request a new link' })).toBeVisible()
})

test('Sign in on this device anyway sends force and lands on the trip list', async ({ page, api }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/verify', {
    body: { status: 'code', code: '482913', device_hint: null, requested_at: '2026-12-06T10:00:00Z' },
  })
  await page.goto('/login/confirm#token=tok-123')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByText('482913')).toBeVisible()
  api.mock('POST', '/api/auth/verify', { status: 204 })
  api.mock('GET', '/api/auth/me', { body: user })
  api.mock('GET', '/api/trips', { body: [] })
  const verify = page.waitForRequest((r) => r.url().endsWith('/api/auth/verify') && r.method() === 'POST')
  await page.getByRole('button', { name: 'Sign in on this device anyway' }).click()
  expect((await verify).postDataJSON()).toEqual({ token: 'tok-123', force: true })
  await expectTripListAfterReload(page)
})

test('a wrong code shows an error and offers a new link', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/link', { status: 202 })
  api.mock('POST', '/api/auth/code', { status: 400, body: { code: 'invalid_code', message: 'invalid' } })
  await page.goto('/login')
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Send sign-in link' }).click()
  await page.getByLabel('Sign-in code').fill('000000')
  await page.getByRole('button', { name: 'Sign in with code' }).click()
  await expect(page.getByRole('alert')).toContainText('wrong or expired')
  await expect(page.getByRole('button', { name: 'Send a new link' })).toBeVisible()
})

test('too many code attempts show the rate-limit text', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/link', { status: 202 })
  api.mock('POST', '/api/auth/code', { status: 429, body: { code: 'rate_limited', message: 'slow down' } })
  await page.goto('/login')
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Send sign-in link' }).click()
  await page.getByLabel('Sign-in code').fill('000000')
  await page.getByRole('button', { name: 'Sign in with code' }).click()
  await expect(page.getByRole('alert')).toContainText('Too many attempts')
})

test('the mailed link opens a confirm page; the button signs in and lands on the trip list', async ({ page, api }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/verify', { status: 204 })
  await page.goto('/login/confirm#token=tok-123')
  await expect(page.getByRole('heading', { level: 1, name: 'Confirm sign-in' })).toBeVisible()
  // Loading the page does not use the token, and the fragment is gone from the address bar.
  expect(page.url()).not.toContain('tok-123')
  api.mock('GET', '/api/auth/me', { body: user }) // the session now exists
  api.mock('GET', '/api/trips', { body: [] })
  const verify = page.waitForRequest((r) => r.url().endsWith('/api/auth/verify') && r.method() === 'POST')
  await page.getByRole('button', { name: 'Sign in' }).click()
  expect((await verify).postDataJSON()).toEqual({ token: 'tok-123' })
  await expectTripListAfterReload(page)
})

test('a used or expired link on the confirm page shows a clear state and offers a new link', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/verify', { status: 400, body: { code: 'invalid_link', message: 'invalid' } })
  await page.goto('/login/confirm#token=tok-used')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toContainText('expired or invalid')
  await page.getByRole('button', { name: 'Request a new link' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByRole('button', { name: 'Send sign-in link' })).toBeVisible()
})

test('the confirm page without a token shows the invalid state', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  await page.goto('/login/confirm')
  await expect(page.getByRole('alert')).toContainText('expired or invalid')
  await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0)
})

test('an expired link shows a clear state and lets the user request a new one', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/link', { status: 202 })
  await page.goto('/login?error=invalid_link')
  await expect(page.getByRole('alert')).toContainText('expired or invalid')
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Send a new link' }).click()
  await expect(page.getByRole('heading', { name: 'Check your mail' })).toBeVisible()
})

test('a failed link request shows an error', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  api.mock('POST', '/api/auth/link', { status: 500, body: { code: 'server_error', message: 'x' } })
  await page.goto('/login')
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Send sign-in link' }).click()
  await expect(page.getByRole('alert')).toContainText('could not send')
})

test('signing out returns to sign-in and sends the CSRF header', async ({ page, api, context }) => {
  api.mock('GET', '/api/auth/me', { body: user })
  api.mock('GET', '/api/trips', { body: [] })
  api.mock('POST', '/api/auth/logout', { status: 204 })
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  api.mock('GET', '/api/auth/me', unauthorized) // after sign-out the session is gone
  const logout = page.waitForRequest((r) => r.url().endsWith('/api/auth/logout'))
  await page.getByRole('button', { name: 'Sign out' }).click()
  expect((await logout).headers()['x-csrf-token']).toBe('csrf-123')
  await expect(page).toHaveURL(/\/login$/)
})

test('with dev login on, the dev button signs in and lands on the trip list', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: true } })
  api.mock('POST', '/api/auth/dev-login', { status: 204 })
  await page.goto('/login')
  await page.getByLabel('Email').fill('ada@example.com')
  api.mock('GET', '/api/auth/me', { body: user }) // the session now exists
  api.mock('GET', '/api/trips', { body: [] })
  await page.getByRole('button', { name: 'Sign in instantly (dev)' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
})

test('without dev login there is no dev button', async ({ page, api }) => {
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Send sign-in link' })).toBeVisible()
  await expect(page.getByRole('button', { name: /sign in instantly/i })).toHaveCount(0)
})

test('signing in from a trip deep link returns to that trip', async ({ page, api }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  await page.goto('/trips/t1')
  await expectSignInRedirect(page)
  // The mailed link opens the app at / with the session cookie set (here: /me now succeeds). Leave the
  // app first: the sign-in page still open would see the session too and use up the remembered trip
  // path, and the freshly loaded app would then find none.
  await page.goto('about:blank')
  api.mock('GET', '/api/auth/me', { body: user })
  api.mock('GET', '/api/trips', { body: [] })
  api.mock('GET', '/api/trips/t1/feasibility', { body: [] })
  await page.goto('/')
  // A navigation wait (not the 5 s assertion): the booted app redirects once its session answer is in.
  await page.waitForURL(/\/trips\/t1$/)
})

test('signing in from a trip deep link keeps its allowlisted search params and drops others', async ({ page, api }) => {
  twoDocumentLoads()
  api.mock('GET', '/api/auth/me', unauthorized)
  api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
  await page.goto('/trips/t1?overview=true&next=https://evil.example')
  await expectSignInRedirect(page)
  await page.goto('about:blank') // as above: only the freshly loaded app may use up the remembered path
  api.mock('GET', '/api/auth/me', { body: user })
  api.mock('GET', '/api/trips', { body: [] })
  api.mock('GET', '/api/trips/t1/feasibility', { body: [] })
  await page.goto('/')
  await page.waitForURL(/\/trips\/t1\?overview=true$/)
})
