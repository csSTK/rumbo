import { expect, test } from './fixtures/api'

const callApi = (page: import('@playwright/test').Page) =>
  page.evaluate(async () => {
    const response = await fetch('/api/ping')
    return { status: response.status, body: await response.json() }
  })

test('a mocked API call returns the mocked response', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/ping', { status: 200, body: { pong: true } })
  await page.goto('/')
  expect(await callApi(page)).toEqual({ status: 200, body: { pong: true } })
})

// Passes only if the test fails: an unmocked /api call must fail the test.
test('an unmocked API call fails the test', async ({ page, api }) => {
  api.signedIn()
  test.fail()
  await page.goto('/')
  await callApi(page)
})
