import { type ApiMock, expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles, withoutWebGL } from './fixtures/tiles'

// Smoke test for the Spanish and French UI: the user's locale setting (GET /api/auth/me) selects the language,
// Settings changes it (PATCH /api/me), and a "System" user follows the browser language.
// Labels are taken from src/locales/{es,fr}/*.json; each case also asserts the en string is absent, so an English
// fallback fails it.

// The fixtures assume Lisbon wall-clock time (stops at 09:00, clock pinned to 08:00Z = 09:00 in summer).
test.use({ timezoneId: 'Europe/Lisbon' })

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: '2027-07-12',
  end_date: '2027-07-14',
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  role: 'owner',
}

/** The signed-in user as the server answers it; PATCH /api/me changes it the way the server does. */
interface Account {
  locale: string
  locale_auto: boolean
}

function mockAccount(api: ApiMock, initial: Account): { patches: Record<string, unknown>[] } {
  const state: Account = { ...initial }
  const patches: Record<string, unknown>[] = []
  const me = () => ({ id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', theme: 'system', ...state })
  api.mock('GET', '/api/auth/me', { respond: () => me() })
  api.mock('PATCH', '/api/me', {
    respond: (request) => {
      const patch = request.postDataJSON() as Partial<Account>
      patches.push(patch)
      Object.assign(state, patch)
      // Choosing a language leaves "System"; choosing System sends locale_auto with the resolved locale.
      if (patch.locale_auto === undefined) state.locale_auto = false
      return me()
    },
  })
  return { patches }
}

/** Today (Day 2, on the road) and the trip plan, with the sync server faked. Opened inside the trip dates. */
function backend(api: ApiMock): void {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addPlace('p-s3', 'Cascais', -9.42, 38.7)
  server.addStop('s1', 'd1', 0, 'p-s1', { planned_arrival: '09:00:00' })
  server.addStop('s2', 'd2', 0, 'p-s2', { planned_arrival: '09:30:00' })
  server.addStop('s3', 'd2', 1, 'p-s3', { planned_arrival: '12:30:00' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/schedule`, { status: 404, body: { code: 'not_found', message: 'x' } })
  api.mock('GET', '/api/documents', { body: [] })
}

test.describe('Spanish and French UI', () => {
  test.beforeEach(async ({ page, api, context }) => {
    api.signedIn()
    await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
    await blockTiles(page)
    await withoutWebGL(page)
    backend(api)
  })

  test('Spanish: pick Español in Settings, then Today and the day view are in Spanish', async ({ page, api }) => {
    const { patches } = mockAccount(api, { locale: 'en', locale_auto: false })
    await page.clock.setFixedTime('2027-07-13T08:00:00Z') // Lisbon 09:00, day 2
    await page.goto('/settings')
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()

    const patch = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/api/me'))
    await page.getByLabel('Language').selectOption('es')
    expect((await patch).postDataJSON()).toEqual({ locale: 'es' })
    await expect(page.locator('html')).toHaveAttribute('lang', 'es')
    expect(patches).toEqual([{ locale: 'es' }])

    // Settings in Spanish: the title and the label of the language select.
    await expect(page.getByRole('heading', { level: 1, name: 'Ajustes' })).toBeVisible()
    await expect(page.getByLabel('Idioma')).toHaveValue('es')
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toHaveCount(0)

    // Today: the day heading, the stop list and the formatted date in Spanish.
    await page.goto(`/trips/${TRIP_ID}`)
    // The Today redirect is client-side and waits for the trip to load; wait for it as a navigation, not the 5 s budget.
    await page.waitForURL(new RegExp(`/trips/${TRIP_ID}/today$`))
    await expect(page.locator('html')).toHaveAttribute('lang', 'es')
    await expect(page.getByRole('heading', { level: 2, name: 'Día 2' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 2, name: 'Day 2' })).toHaveCount(0)
    await expect(page.getByText(/^13 jul/)).toBeVisible()
    await expect(page.getByText(/^Jul 13/)).toHaveCount(0)
    await expect(page.getByRole('list', { name: 'Paradas de hoy' })).toBeVisible()
    await expect(page.getByRole('list', { name: "Today's stops" })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Gastos de hoy' }).getByRole('button', { name: 'Añadir gasto' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add expense' })).toHaveCount(0)

    // Day view: day 1 opened from the URL (?day=), its plan region and timeline in Spanish.
    await page.goto(`/trips/${TRIP_ID}?overview=true&day=d1`)
    const sheet = page.getByRole('region', { name: 'Plan del día' })
    await expect(sheet).toBeVisible()
    await expect(page.getByRole('region', { name: 'Day plan' })).toHaveCount(0)
    await expect(sheet.getByRole('list', { name: 'Cronología del día 1' })).toBeVisible()
    await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' })).toHaveCount(0)
  })

  test('French: pick Français in Settings, then Today and the day view are in French', async ({ page, api }) => {
    const { patches } = mockAccount(api, { locale: 'en', locale_auto: false })
    await page.clock.setFixedTime('2027-07-13T08:00:00Z') // Lisbon 09:00, day 2
    await page.goto('/settings')
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()

    const patch = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/api/me'))
    await page.getByLabel('Language').selectOption('fr')
    expect((await patch).postDataJSON()).toEqual({ locale: 'fr' })
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr')
    expect(patches).toEqual([{ locale: 'fr' }])

    // Settings in French: the title and the label of the language select.
    await expect(page.getByRole('heading', { level: 1, name: 'Réglages' })).toBeVisible()
    await expect(page.getByLabel('Langue')).toHaveValue('fr')
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toHaveCount(0)

    // Today: the day heading, the stop list and the formatted date in French.
    await page.goto(`/trips/${TRIP_ID}`)
    // The Today redirect is client-side and waits for the trip to load; wait for it as a navigation, not the 5 s budget.
    await page.waitForURL(new RegExp(`/trips/${TRIP_ID}/today$`))
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr')
    await expect(page.getByRole('heading', { level: 2, name: 'Jour 2' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 2, name: 'Day 2' })).toHaveCount(0)
    await expect(page.getByText(/^13 juil/)).toBeVisible()
    await expect(page.getByText(/^Jul 13/)).toHaveCount(0)
    await expect(page.getByRole('list', { name: 'Étapes du jour' })).toBeVisible()
    await expect(page.getByRole('list', { name: "Today's stops" })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Dépenses du jour' }).getByRole('button', { name: 'Ajouter une dépense' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add expense' })).toHaveCount(0)

    // Day view: day 1 opened from the URL (?day=), its plan region and timeline in French.
    await page.goto(`/trips/${TRIP_ID}?overview=true&day=d1`)
    const sheet = page.getByRole('region', { name: 'Plan du jour' })
    await expect(sheet).toBeVisible()
    await expect(page.getByRole('region', { name: 'Day plan' })).toHaveCount(0)
    await expect(sheet.getByRole('list', { name: 'Chronologie du jour 1' })).toBeVisible()
    await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' })).toHaveCount(0)
  })

  test.describe('System language', () => {
    test.use({ locale: 'fr-FR' })

    test('a System user on a fr-FR browser ends in French and the locale is saved', async ({ page, api }) => {
      const { patches } = mockAccount(api, { locale: 'en', locale_auto: true })
      await page.clock.setFixedTime('2027-07-13T08:00:00Z') // Lisbon 09:00, day 2
      const patch = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/api/me'))
      await page.goto(`/trips/${TRIP_ID}`)
      expect((await patch).postDataJSON()).toEqual({ locale_auto: true, locale: 'fr' })
      await expect(page.locator('html')).toHaveAttribute('lang', 'fr')
      expect(patches).toEqual([{ locale_auto: true, locale: 'fr' }])

      // The Today redirect is client-side and waits for the trip to load; wait for it as a navigation, not the 5 s budget.
    await page.waitForURL(new RegExp(`/trips/${TRIP_ID}/today$`))
      await expect(page.getByRole('heading', { level: 2, name: 'Jour 2' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 2, name: 'Day 2' })).toHaveCount(0)
      await expect(page.getByRole('list', { name: 'Étapes du jour' })).toBeVisible()
      await expect(page.getByRole('list', { name: "Today's stops" })).toHaveCount(0)
    })
  })
})
