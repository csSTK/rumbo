import { expect, test } from './fixtures/api'

test('an unknown path shows the not-found page with a way home', async ({ page, api }) => {
  api.signedIn()
  await page.goto('/no/such/page')
  await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible()
  await page.getByRole('link', { name: 'Back to your trips' }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
})
