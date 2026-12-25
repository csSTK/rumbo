import { expect, test } from './fixtures/api'
import { mockMembersPage } from './fixtures/members'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

// An owner must be able to read which account they are about to promote or remove: the name and the full e-mail
// are never cut off and never sit under the role select or a button, in every UI language and at every width.
const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const LONG_EMAIL = 'l3-vera.maria.fernandes@example.com'
const FORTY = 'vera.maria.fernandes.lopez@example-mail.pt'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}
const WIDTHS = [320, 390, 750, 820]
const LOCALES = ['en', 'de', 'es', 'fr']

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    test(`members page keeps names and e-mails readable (${locale}, ${width} px)`, async ({ page, api }) => {
      api.signedIn()
      api.mock('GET', '/api/auth/me', {
        body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale, theme: 'system' },
      })
      await blockTiles(page)
      const server = new FakeSyncServer({ trip, role: 'owner' })
      serveSync(api, server)
      api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
      api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
        body: [
          { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
          { user_id: 'u2', email: FORTY, display_name: 'Vera Maria Fernandes Lopez', role: 'editor' },
          { user_id: 'u3', email: LONG_EMAIL, display_name: null, role: 'viewer' },
        ],
      })
      api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [{ id: 'i1', email: FORTY, role: 'editor', created_at: NOW }] })
      mockMembersPage(api, TRIP_ID, {
        inviteLinks: [{
          id: 'l1', role: 'editor', expires_at: '2027-01-30T10:00:00Z', max_uses: 100, use_count: 3, created_at: NOW,
          members: [{ user_id: 'u2', display_name: 'Vera Maria Fernandes Lopez', email: FORTY }],
        }],
      })

      await page.setViewportSize({ width, height: 844 })
      await page.goto(`/trips/${TRIP_ID}/members`)
      const rows = page.locator('.members__row')
      await expect(rows).toHaveCount(5)
      await page.evaluate(() => document.fonts.ready)

      const problems = await page.evaluate(() => {
        const out: string[] = []
        const hit = (a: DOMRect, b: DOMRect) =>
          a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5
        document.querySelectorAll('.members__row').forEach((row, i) => {
          const controls = [...row.querySelectorAll('.members__select, .members__button')]
          const texts = [...row.querySelectorAll('.members__name, .members__email')]
          for (const el of texts) {
            const label = `row ${i} ${el.className}`
            if (el.scrollWidth > el.clientWidth) out.push(`${label} is cut (${el.scrollWidth} > ${el.clientWidth})`)
            if (getComputedStyle(el).textOverflow === 'ellipsis') out.push(`${label} uses an ellipsis`)
            const box = el.getBoundingClientRect()
            for (const c of controls) if (hit(box, c.getBoundingClientRect())) out.push(`${label} overlaps ${c.className}`)
          }
          const who = row.querySelector('.members__who')
          if (who && who.scrollWidth > who.clientWidth) out.push(`row ${i} name block is cut`)
        })
        const doc = document.documentElement
        if (doc.scrollWidth > doc.clientWidth) out.push('page scrolls sideways')
        return out
      })
      expect(problems).toEqual([])
    })
  }
}
