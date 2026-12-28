import type { Locator } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { fourFlights, inboxFile, NOW, serveInbox } from './fixtures/inbox'
import { LOAD } from './fixtures/phone'

test.beforeEach(async ({ page }) => {
  await pinClock(page, NOW)
})

test('the review is one column; edit, done and add work by touch', async ({ page, api }) => {
  const { sent } = serveInbox(api, [inboxFile('f1', fourFlights())])
  await page.goto('/inbox')

  const add = page.getByRole('button', { name: 'Add 4 flights' })
  await expect(add).toBeVisible({ timeout: LOAD })
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
  expect(await fits()).toBe(true)
  // the back link sits at the top, without the desktop band above it
  expect((await page.getByRole('link', { name: 'Settings' }).boundingBox())!.y).toBeLessThan(48)
  // one column: the trip block ends above the first leg, the buttons start below the last, all equally wide
  const box = async (locator: Locator) => {
    const b = (await locator.boundingBox())!
    return { left: b.x, right: b.x + b.width, top: b.y, bottom: b.y + b.height }
  }
  const leg = (number: string) => page.getByRole('listitem').filter({ has: page.getByRole('checkbox', { name: new RegExp(`^Add ${number},`) }) }).last()
  const trip = await box(page.getByRole('combobox', { name: 'Add to trip' }))
  const first = await box(leg('TK 1662'))
  const last = await box(leg('TK 1663'))
  const addBox = await box(add)
  const ignore = await box(page.getByRole('button', { name: 'Ignore file' }))
  expect((await box(page.getByText(/^Fits your trip dates/))).bottom).toBeLessThan(first.top)
  expect(addBox.top).toBeGreaterThan(last.bottom)
  for (const row of [first, last]) {
    expect(row.left).toBeCloseTo(trip.left, 0)
    expect(row.right).toBeCloseTo(trip.right, 0)
  }
  expect(ignore.left).toBeCloseTo(trip.left, 0)
  expect(addBox.right).toBeCloseTo(trip.right, 0)

  await page.getByRole('button', { name: 'Edit TK 88' }).tap()
  await page.getByLabel('Seat').fill('14C')
  expect(await fits()).toBe(true)
  await page.getByRole('button', { name: 'Done' }).tap()
  await expect(page.getByLabel('Seat')).toHaveCount(0)

  await add.scrollIntoViewIfNeeded()
  await expect(add).toBeInViewport()
  await add.tap()
  await expect(page.getByRole('heading', { name: '4 flights added to China in April' })).toBeVisible()
  expect(sent[1]!.booking).toMatchObject({ details: { seat: '14C' } })
})
