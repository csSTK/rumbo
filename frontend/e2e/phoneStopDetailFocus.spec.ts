import { test } from './fixtures/api'
import { blockTiles, LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { checkFourthStop, sixStopTrip, TRIP_ID } from './fixtures/stopDetailFocus'

test.describe('stop detail on a phone', () => {
  test.setTimeout(MAP_SPEC_TIMEOUT)

  test('opening the 4th stop shows and focuses its detail; Back returns to its row', async ({ page, api }) => {
    sixStopTrip(api)
    await blockTiles(page)
    await page.goto(`/trips/${TRIP_ID}`, { timeout: LOAD })
    await checkFourthStop(page, LOAD)
  })
})
