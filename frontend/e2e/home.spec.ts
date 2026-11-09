import { expect, test } from './fixtures/api'

test('start page shows the tagline and subline', async ({ page, api }) => {
  api.signedIn()
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
  await expect(
    page.getByText('Plan road trips and backpacking trips together, offline-ready.'),
  ).toBeVisible()
})
