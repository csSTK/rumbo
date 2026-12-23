import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { blockTiles, boxSettled, LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { FakeSyncServer } from './fixtures/syncServer'

// The sync panel above the trip page makes the page, and with it the day sheet's room, shorter (rumbo-vsk.3, .157).
const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: 'car',
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
}

/** One finger on the handle, moved by `steps` of 10 px and held: the height is read while it is still down. */
async function dragAndHold(page: Page, by: number) {
  const box = (await page.getByRole('button', { name: 'Resize sheet' }).boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 0 }] })
  const steps = Math.abs(by) / 10
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + (by * i) / steps, id: 0 }] })
    await page.waitForTimeout(16)
  }
  return async () => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await cdp.detach()
  }
}

test('the day sheet follows the finger below the sync panel, and grows again when the panel goes', async ({ page, api }) => {
  test.setTimeout(MAP_SPEC_TIMEOUT)
  await page.setViewportSize({ width: 375, height: 667 })
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.legs = []
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/sync', { respond: () => server.pull() })
  api.mock('POST', '/api/sync', {
    respond: (request) => ({
      results: (request.postDataJSON() as { changes: { table: string; id: string }[] }).changes.map((c) => ({
        table: c.table, id: c.id, status: 'conflict', row: { ...server.stops.find((s) => s.id === c.id), version: 9, notes: 'Their note' },
      })),
    }),
  })

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click({ timeout: LOAD })
  await sheet.getByRole('button', { name: 'Details for Lisbon' }).click()
  await sheet.getByRole('button', { name: 'Edit' }).click()
  await sheet.getByLabel('Notes').fill('My note')
  await sheet.getByRole('button', { name: 'Save' }).click()
  const panel = page.getByRole('region', { name: 'Sync problems' })
  await expect(panel).toContainText('Their note')

  const header = page.locator('.trip-page__header')
  /** The height on screen; it must be the one the sheet is set to (nothing clips it). */
  const height = async () => {
    const [box, set] = [(await sheet.boundingBox())!, await sheet.evaluate((el) => parseFloat(el.style.height))]
    expect(Math.abs(box.height - set), 'the sheet is as tall as it is set').toBeLessThan(1)
    return box.height
  }
  const top = (await boxSettled(sheet)).y
  const headerBox = (await header.boundingBox())!
  expect(top, 'the sheet stays below the header').toBeGreaterThanOrEqual(headerBox.y + headerBox.height - 1)
  const tallest = await height()

  let release = await dragAndHold(page, 80)
  expect(Math.abs((await height()) - (tallest - 80)), 'dragged down with the finger').toBeLessThan(4)
  await release()
  await boxSettled(sheet)
  await page.getByRole('button', { name: 'Resize sheet' }).press('ArrowDown')
  await boxSettled(sheet)
  const peek = await height()
  expect(peek).toBeLessThan(tallest - 80)
  release = await dragAndHold(page, -80)
  expect(Math.abs((await height()) - (peek + 80)), 'dragged up with the finger').toBeLessThan(4)
  await release()
  await boxSettled(sheet)

  await panel.getByRole('button', { name: 'Keep theirs' }).click()
  await expect(panel).toHaveCount(0)
  await page.getByRole('button', { name: 'Resize sheet' }).press('ArrowUp')
  await page.getByRole('button', { name: 'Resize sheet' }).press('ArrowUp')
  await expect.poll(async () => (await sheet.boundingBox())!.height).toBeGreaterThan(tallest + 100)
  const full = (await boxSettled(sheet)).y
  const bar = (await header.boundingBox())!
  expect(Math.abs(full - (bar.y + bar.height)), 'full sits just below the header').toBeLessThan(2)
})
