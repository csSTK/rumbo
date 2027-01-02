import { test as base, expect, type Request } from '@playwright/test'

import { serveDevServerFromNode } from './devServer'

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

interface MockResponse {
  status?: number
  body?: unknown
  /** Computes the body per request (e.g. a fake server that keeps state). Wins over `body`. */
  respond?: (request: Request) => unknown
}

/**
 * A default answer for a /api call that no spec registered. `path` is matched against the pathname;
 * the first entry whose method and path match answers the request.
 */
interface DefaultAnswer {
  method: Method
  path: RegExp
  status?: number
  body?: unknown
  /** Computes the body from the path match (e.g. the day id). Wins over `body`. */
  respond?: (match: RegExpMatchArray) => unknown
}

export interface ApiMock {
  /** Register a response for `method` + `path` (no query string). */
  mock(method: Method, path: string, response?: MockResponse): void
  /** Mock GET /api/auth/me as a signed-in user (and an empty GET /api/trips) so guarded pages render. */
  signedIn(): void
}

/**
 * The answers for /api calls without a registered mock. Registered mocks always win; otherwise the
 * first entry with the same method and a matching path answers. Entries never overlap, so their order
 * does not change any answer.
 */
const DEFAULT_ANSWERS: DefaultAnswer[] = [
  // The sync engine pulls as soon as someone is signed in; by default there is nothing to pull.
  {
    method: 'GET',
    path: /^\/api\/sync$/,
    body: { cursor: 'c0', memberships: [], trips: [], days: [], stops: [], places: [], route_legs: [] },
  },
  // The trip list asks for pending trip invitations; by default there are none.
  { method: 'GET', path: /^\/api\/invites$/, body: [] },
  // The trip page asks for the AI config to decide whether to show the assistant button.
  { method: 'GET', path: /^\/api\/ai-settings$/, body: { active_provider: null, providers: [] } },
  // Settings asks for the forwarding address; by default the inbox is not configured.
  {
    method: 'GET',
    path: /^\/api\/inbox\/address$/,
    status: 503,
    body: { code: 'INBOX_NOT_CONFIGURED', message: 'Not configured' },
  },
  // City-trip legs ask whether transit plans are offered; by default they are not.
  {
    method: 'GET',
    path: /^\/api\/auth\/config$/,
    body: { dev_login: false, transit_plans: false, transit_sources_url: '' },
  },
  // The day view asks for the toll table; by default it is empty.
  { method: 'GET', path: /^\/api\/tolls$/, body: [] },
  // The toll card asks for the low-emission sticker table; by default it is empty.
  { method: 'GET', path: /^\/api\/low-emission-zones\/stickers$/, body: [] },
  // Where to? and the templates links ask for the user's templates; by default there are none.
  { method: 'GET', path: /^\/api\/templates$/, body: [] },
  // The home screen bell asks for notifications; by default there are none.
  { method: 'GET', path: /^\/api\/notifications$/, body: { items: [], unread_count: 0, has_more: false } },
  // Settings asks whether push is set up; by default it is not.
  { method: 'GET', path: /^\/api\/push\/public-key$/, body: { configured: false, public_key: null } },
  // Settings also asks which push kinds are on; by default all six are.
  {
    method: 'GET',
    path: /^\/api\/notifications\/preferences$/,
    body: {
      items: ['train_status', 'booking_import', 'settle_up', 'document_expiry', 'poll_closed', 'trip_invite'].map(
        (group) => ({ group, enabled: true }),
      ),
    },
  },
  // The trip page lists planner runs for the draft button and the day view lists votes; by default a trip has none.
  { method: 'GET', path: /^\/api\/trips\/[^/]+\/(planner-runs|polls)$/, body: [] },
  // The day view asks for the stop ETAs; by default a day has none.
  {
    method: 'GET',
    path: /^\/api\/trips\/[^/]+\/days\/([^/]+)\/schedule$/,
    respond: (match) => ({ day_id: match[1], day_start: '09:00:00', stops: [], issues: [] }),
  },
  // The day view also asks for budget hints; by default there are none.
  {
    method: 'GET',
    path: /^\/api\/trips\/[^/]+\/days\/[^/]+\/hints$/,
    body: { anchor: null, options: [], links: [] },
  },
  // ... and the forecast; by default there is none.
  { method: 'GET', path: /^\/api\/trips\/[^/]+\/weather$/, body: [] },
  // ... and the public holidays; by default there are none.
  { method: 'GET', path: /^\/api\/trips\/[^/]+\/holidays$/, body: [] },
  // The day view lists the day's journal photos and its imported track; by default there are none.
  { method: 'GET', path: /^\/api\/trips\/[^/]+\/days\/[^/]+\/photos$/, body: [] },
  { method: 'GET', path: /^\/api\/trips\/[^/]+\/track-days$/, body: { day_ids: [] } },
  { method: 'GET', path: /^\/api\/trips\/[^/]+\/days\/[^/]+\/track$/, status: 404, body: { code: 'not_found', message: 'No track' } },
  // Every trip screen loads the member list (TripShell stores it for offline use); by default a trip has no members.
  { method: 'GET', path: /^\/api\/trips\/[^/]+\/members$/, body: [] },
  // The plan view recomputes missing legs when it mounts (useAutoRecomputeLegs); by default nothing is routed.
  { method: 'POST', path: /^\/api\/trips\/[^/]+\/legs\/recompute$/, body: [] },
  // The day view asks the server to fill missing opening hours when an editor opens a day; by default nothing is filled.
  { method: 'POST', path: /^\/api\/trips\/[^/]+\/days\/[^/]+\/opening-hours-fill$/, body: { filled: 0 } },
  // The Members page reads my own membership (the Where I've been switch); by default it is on.
  { method: 'GET', path: /^\/api\/trips\/[^/]+\/members\/me$/, body: { role: 'owner', count_in_visited: true } },
  // The day view looks for my calendar link (rumbo-rmh.13); by default there is none.
  {
    method: 'GET',
    path: /^\/api\/trips\/[^/]+\/calendar-link$/,
    body: { enabled: false, calendar_id: null, calendar_name: null, status: null, last_pushed_at: null, last_pulled_at: null },
  },
]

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
    // Responses registered by the spec through api.mock() or signedIn(); they win over DEFAULT_ANSWERS.
    const mocks = new Map<string, MockResponse>()
    const unmocked: string[] = []

    await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const key = `${request.method()} ${url.pathname}`
      const registered = mocks.get(key)
      if (registered) {
        const body = registered.respond ? registered.respond(request) : registered.body
        await route.fulfill({ status: registered.status ?? 200, json: body ?? null })
        return
      }
      for (const answer of DEFAULT_ANSWERS) {
        if (answer.method !== request.method()) continue
        const match = answer.path.exec(url.pathname)
        if (!match) continue
        const body = answer.respond ? answer.respond(match) : answer.body
        await route.fulfill({ status: answer.status ?? 200, json: body ?? null })
        return
      }
      unmocked.push(key)
      await route.fulfill({ status: 501, json: { code: 'unmocked', message: key } })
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
