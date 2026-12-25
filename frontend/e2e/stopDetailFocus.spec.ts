import { expect, test } from './fixtures/api'
import { checkFourthStop, sixStopTrip, TRIP_ID } from './fixtures/stopDetailFocus'

test.setTimeout(90_000)
test('opening the 4th stop shows and focuses its detail; Back returns to its row', async ({ page, api }) => {
  sixStopTrip(api)
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ status: 200, body: '' }))
  await page.setViewportSize({ width: 1280, height: 600 })
  await page.goto(`/trips/${TRIP_ID}`)
  await checkFourthStop(page, 15_000)
  expect(page.url()).toContain(TRIP_ID)
})
