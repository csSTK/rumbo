import { test as base, expect, type Request } from '@playwright/test'

import { serveDevServerFromNode } from './devServer'

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

interface MockResponse {
  status?: number
  body?: unknown
  /** Computes the body per request (e.g. a fake server that keeps state). Wins over `body`. */
  respond?: (request: Request) => unknown
}

export interface ApiMock {
  /** Register a response for `method` + `path` (no query string). */
  mock(method: Method, path: string, response?: MockResponse): void
  /** Mock GET /api/auth/me as a signed-in user (and an empty GET /api/trips) so guarded pages render. */
  signedIn(): void
}

/**
 * `page` with /api mocked at the network level. Any /api call without a mock
 * is answered with 501 and fails the test at teardown.
 */
export const test = base.extend<{ api: ApiMock }>({
  // Dev-server requests are answered from Node (see devServer.ts) so a Docker network change on the
  // host cannot abort module loads. Not for the pwa project: it tests the built app and its service worker.
  context: async ({ context, baseURL }, use, testInfo) => {
    if (baseURL && testInfo.project.name !== 'pwa') await serveDevServerFromNode(context, baseURL)
    await use(context)
  },
  api: async ({ page }, use) => {
    // The sync engine pulls as soon as someone is signed in; by default there is nothing to pull.
    const mocks = new Map<string, MockResponse>([
      [
        'GET /api/sync',
        {
          body: {
            cursor: 'c0',
            memberships: [],
            trips: [],
            days: [],
            stops: [],
            places: [],
            route_legs: [],
          },
        },
      ],
    ])
    // The trip list asks for pending trip invitations; by default there are none.
    mocks.set('GET /api/invites', { body: [] })
    // The trip page asks for the AI config to decide whether to show the assistant button.
    mocks.set('GET /api/ai-settings', { body: { active_provider: null, providers: [] } })
    // Settings asks for the forwarding address; by default the inbox is not configured.
    mocks.set('GET /api/inbox/address', { status: 503, body: { code: 'INBOX_NOT_CONFIGURED', message: 'Not configured' } })
    // The Bookings page asks for inbox items to review; by default there are none.
    mocks.set('GET /api/inbox/emails', { body: [] })
    // City-trip legs ask whether transit plans are offered; by default they are not.
    mocks.set('GET /api/auth/config', { body: { dev_login: false, transit_plans: false, transit_sources_url: '' } })
    // The day view asks for the toll table; by default it is empty.
    mocks.set('GET /api/tolls', { body: [] })
    // The toll card asks for the low-emission sticker table; by default it is empty.
    mocks.set('GET /api/low-emission-zones/stickers', { body: [] })
    // Where to? and the templates links ask for the user's templates; by default there are none.
    mocks.set('GET /api/templates', { body: [] })
    // The home screen bell asks for notifications; by default there are none.
    mocks.set('GET /api/notifications', { body: { items: [], unread_count: 0, has_more: false } })
    // Settings asks whether push is set up; by default it is not.
    mocks.set('GET /api/push/public-key', { body: { configured: false, public_key: null } })
    // Settings also asks which push kinds are on; by default all six are.
    mocks.set('GET /api/notifications/preferences', {
      body: {
        items: ['train_status', 'booking_import', 'settle_up', 'document_expiry', 'poll_closed', 'trip_invite'].map(
          (group) => ({ group, enabled: true }),
        ),
      },
    })
    const unmocked: string[] = []

    await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const key = `${request.method()} ${url.pathname}`
      // The trip page lists planner runs for the draft button and the day view lists votes; by default a trip has none.
      const mocked =
        mocks.get(key) ??
        (request.method() === 'GET' && /^\/api\/trips\/[^/]+\/(planner-runs|polls)$/.test(url.pathname) ? { body: [] } : undefined)
      // The day view asks for the stop ETAs; by default a day has none.
      const schedule = request.method() === 'GET' && url.pathname.match(/^\/api\/trips\/[^/]+\/days\/([^/]+)\/schedule$/)
      // The day view also asks for budget hints; by default there are none.
      const hints = request.method() === 'GET' && url.pathname.match(/^\/api\/trips\/[^/]+\/days\/[^/]+\/hints$/)
      // ... and the forecast; by default there is none.
      const weather = request.method() === 'GET' && /^\/api\/trips\/[^/]+\/weather$/.test(url.pathname)
      // ... and the public holidays; by default there are none.
      const holidays = request.method() === 'GET' && /^\/api\/trips\/[^/]+\/holidays$/.test(url.pathname)
      // The day view lists the day's journal photos and its imported track; by default there are none.
      const photos = request.method() === 'GET' && /^\/api\/trips\/[^/]+\/days\/[^/]+\/photos$/.test(url.pathname)
      const trackDays = request.method() === 'GET' && /^\/api\/trips\/[^/]+\/track-days$/.test(url.pathname)
      const track = request.method() === 'GET' && /^\/api\/trips\/[^/]+\/days\/[^/]+\/track$/.test(url.pathname)
      // Every trip screen loads the member list (TripShell stores it for offline use); by default a trip has no members.
      const members = request.method() === 'GET' && /^\/api\/trips\/[^/]+\/members$/.test(url.pathname)
      // The plan view recomputes missing legs when it mounts (useAutoRecomputeLegs); by default nothing is routed.
      const recompute = request.method() === 'POST' && /^\/api\/trips\/[^/]+\/legs\/recompute$/.test(url.pathname)
      // The day view asks the server to fill missing opening hours when an editor opens a day; by default nothing is filled.
      const hoursFill = request.method() === 'POST' && /^\/api\/trips\/[^/]+\/days\/[^/]+\/opening-hours-fill$/.test(url.pathname)
      // The Members page reads my own membership (the Where I've been switch); by default it is on.
      const myMembership = request.method() === 'GET' && /^\/api\/trips\/[^/]+\/members\/me$/.test(url.pathname)
      // The day view looks for my calendar link (rumbo-rmh.13); by default there is none.
      const calendarLink = request.method() === 'GET' && /^\/api\/trips\/[^/]+\/calendar-link$/.test(url.pathname)
      if (!mocked && calendarLink) {
        await route.fulfill({ json: { enabled: false, calendar_id: null, calendar_name: null, status: null, last_pushed_at: null, last_pulled_at: null } })
        return
      }
      if (!mocked && myMembership) {
        await route.fulfill({ json: { role: 'owner', count_in_visited: true } })
        return
      }
      if (!mocked && members) {
        await route.fulfill({ json: [] })
        return
      }
      if (!mocked && hoursFill) {
        await route.fulfill({ json: { filled: 0 } })
        return
      }
      if (!mocked && recompute) {
        await route.fulfill({ json: [] })
        return
      }
      if (!mocked && photos) {
        await route.fulfill({ json: [] })
        return
      }
      if (!mocked && trackDays) {
        await route.fulfill({ json: { day_ids: [] } })
        return
      }
      if (!mocked && track) {
        await route.fulfill({ status: 404, json: { code: 'not_found', message: 'No track' } })
        return
      }
      if (!mocked && (weather || holidays)) {
        await route.fulfill({ json: [] })
        return
      }
      if (!mocked && hints) {
        await route.fulfill({ json: { anchor: null, options: [], links: [] } })
        return
      }
      if (!mocked && schedule) {
        await route.fulfill({ json: { day_id: schedule[1], day_start: '09:00:00', stops: [], issues: [] } })
        return
      }
      if (!mocked) {
        unmocked.push(key)
        await route.fulfill({ status: 501, json: { code: 'unmocked', message: key } })
        return
      }
      const body = mocked.respond ? mocked.respond(request) : mocked.body
      await route.fulfill({ status: mocked.status ?? 200, json: body ?? null })
    })

    await use({
      mock(method, path, response = {}) {
        mocks.set(`${method} ${path}`, response)
      },
      signedIn() {
        mocks.set('GET /api/auth/me', {
          body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' },
        })
        if (!mocks.has('GET /api/trips')) mocks.set('GET /api/trips', { body: [] })
      },
    })

    expect(unmocked, 'API calls without a mock').toEqual([])
  },
})

export { expect }
