import { expect, test } from './fixtures/api'
import { countDexieRows } from './fixtures/dexie'

const me = {
  id: 'u1',
  email: 'ada@example.com',
  display_name: 'Ada',
  home_currency: 'EUR',
  locale: 'en',
  theme: 'system',
}

// 1x1 transparent PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const stored = {
  id: 'd1',
  kind: 'passport',
  title: 'Passport Ada',
  expires_on: '2030-05-01',
  trip_id: null,
  content_type: 'image/png',
  size: PNG.length,
  created_at: '2026-11-01T10:00:00Z',
}

test('documents: open from settings, upload, view inline', async ({ page, api, context }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  let docs: unknown[] = []
  api.mock('GET', '/api/documents', { respond: () => docs })
  api.mock('POST', '/api/documents', {
    status: 201,
    respond: () => {
      docs = [stored]
      return stored
    },
  })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.route('**/api/documents/d1/file', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG }),
  )

  await page.goto('/settings')
  await page.getByRole('link', { name: 'Documents' }).click()
  await expect(page).toHaveURL(/\/documents$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Documents' })).toBeVisible()
  await expect(page.getByText('No documents yet.')).toBeVisible()

  await page.getByRole('button', { name: 'Add document' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add document' })
  await dialog.getByLabel('File').setInputFiles({ name: 'passport.png', mimeType: 'image/png', buffer: PNG })
  await dialog.getByLabel('Title').fill('Passport Ada')
  await dialog.getByLabel('Type').selectOption('passport')
  await dialog.getByLabel('Expires on').fill('2030-05-01')
  const post = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/documents'))
  await dialog.getByRole('button', { name: 'Upload' }).click()
  expect((await post).headers()['x-csrf-token']).toBe('csrf-123')

  const passports = page.getByRole('group', { name: 'Passports' })
  await expect(passports.getByText('Passport Ada')).toBeVisible()
  await expect(passports.getByText(/^Expires /)).toBeVisible()

  await passports.getByRole('button', { name: 'Open' }).click()
  const viewer = page.getByRole('dialog', { name: 'Passport Ada' })
  await expect(viewer.getByRole('img', { name: 'Passport Ada' })).toBeVisible()
  await viewer.getByRole('button', { name: 'Close' }).click()
  await expect(viewer).toBeHidden()
})

test('documents: a refused upload shows the server message', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/documents', { body: [] })
  api.mock('POST', '/api/documents', {
    status: 413,
    body: { code: 'file_too_large', message: 'The file is larger than 10 MB.' },
  })
  await page.goto('/documents')
  await page.getByRole('button', { name: 'Add document' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add document' })
  await dialog.getByLabel('File').setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: PNG })
  await dialog.getByRole('button', { name: 'Upload' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('The file is larger than 10 MB.')
})

test('documents: an offline copy opens without the network', async ({ page, api, context }) => {
  api.signedIn()
  api.mock('GET', '/api/documents', { body: [stored] })
  let fileRequests = 0
  await page.route('**/api/documents/d1/file', (route) => {
    fileRequests += 1
    return route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
  })
  await page.goto('/documents')
  const row = page.getByRole('listitem').filter({ hasText: 'Passport Ada' })
  await row.getByRole('checkbox', { name: 'Available offline' }).click()
  await expect(row.getByRole('checkbox', { name: 'Available offline' })).toBeChecked()
  expect(fileRequests).toBe(1)

  await context.setOffline(true)
  await row.getByRole('button', { name: 'Open' }).click()
  await expect(page.getByRole('dialog', { name: 'Passport Ada' }).getByRole('img')).toBeVisible()
  expect(fileRequests).toBe(1)
})

test('documents: the back link at the top returns to settings', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('GET', '/api/documents', { body: [] })
  api.mock('GET', '/api/trips', { body: [] })
  await page.goto('/documents')
  await expect(page.getByRole('heading', { level: 1, name: 'Documents' })).toBeVisible()
  const back = page.getByRole('link', { name: 'Back', exact: true })
  await expect(back).toBeVisible()
  await back.click()
  await expect(page).toHaveURL(/\/settings$/)
})

test('documents: a copy of a document deleted on another device goes on the next app start', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  api.mock('GET', '/api/trips', { body: [] })
  let docs: unknown[] = [stored]
  api.mock('GET', '/api/documents', { respond: () => docs })
  await page.route('**/api/documents/d1/file', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG }),
  )
  await page.goto('/documents')
  const toggle = page.getByRole('checkbox', { name: 'Available offline' })
  await toggle.click()
  await expect(toggle).toBeChecked()

  // Control: a reload alone keeps the copy.
  const listed = page.waitForResponse((r) => r.url().endsWith('/api/documents'))
  await page.goto('/settings')
  await listed
  await expect.poll(() => countDexieRows(page, 'document_files')).toBe(1)

  docs = []
  await page.reload()
  await expect.poll(() => countDexieRows(page, 'document_files')).toBe(0)
})
