import { expect, test } from './fixtures/api'

// The invite page /join/<token> is a lazy route. Reached from inside the app (no document load), the route
// sets the no-referrer meta tag before its chunk loads and the page keeps it while mounted.

const TOKEN = 'tok_AbC123-xyz'
const preview = { trip_title: 'Lofoten', owner_name: 'Ada', role: 'editor', start_date: '2026-07-01', end_date: '2026-07-05', already_member: false }
const META = 'meta[name="referrer"][data-rumbo-no-referrer]'

test('navigating client-side to /join/<token> renders the page with the no-referrer meta', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/trips', { body: [] })
  api.mock('GET', `/api/join/${TOKEN}`, { body: preview })

  await page.goto('/')
  await expect(page.locator(META)).toHaveCount(0)

  let documents = 0
  page.on('request', (r) => {
    if (r.resourceType() === 'document') documents += 1
  })
  await page.evaluate((path) => {
    history.pushState({}, '', path)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, `/join/${TOKEN}`)

  await expect(page.getByRole('heading', { name: 'Lofoten' })).toBeVisible()
  await expect(page.getByText('Ada invited you to join this trip.')).toBeVisible()
  await expect(page.locator(META)).toHaveAttribute('content', 'no-referrer')
  expect(documents).toBe(0)

  // Leaving the page removes the tag again.
  await page.goBack()
  await expect(page.locator(META)).toHaveCount(0)
})
