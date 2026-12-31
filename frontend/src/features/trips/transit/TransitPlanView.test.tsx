import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithI18n } from '../../../test/renderWithI18n'
import type { CachedTransitPlan, TransitPart } from './api'
import { TransitPlanView } from './TransitPlanView'

const walk = (distance_m: number): TransitPart => ({
  mode: 'walk',
  from_name: null,
  to_name: null,
  departure: '2027-06-01T09:00:00+02:00',
  arrival: '2027-06-01T09:05:00+02:00',
  duration_s: 300,
  distance_m,
})

const plan = (parts: TransitPart[]): CachedTransitPlan => ({
  status: 'ok',
  departure: '2027-06-01T09:00:00+02:00',
  arrival: '2027-06-01T09:20:00+02:00',
  duration_s: 1200,
  transfers: 0,
  parts,
  sources_url: 'https://transitous.org',
  at: '2027-06-01T09:00:00+02:00',
  fetchedAt: '2027-06-01T08:00:00Z',
})

/** The walking part rows' titles, one per walk part. */
function walkTitles() {
  return screen.getAllByTestId('transit-part').map((row) => within(row).getByText(/zu Fuß|Walk/).textContent ?? '')
}

describe('TransitPlanView distances', () => {
  it('shows walking distances in metres below one kilometre and in kilometres above, in English', async () => {
    await renderWithI18n(<TransitPlanView plan={plan([walk(300), walk(1800)])} zone="Europe/Lisbon" sourcesUrl="" />)
    const titles = walkTitles()
    expect(titles[0]).toMatch(/· 300 m$/)
    expect(titles[1]).toMatch(/· 1\.8 km$/)
  })

  it('rounds short walking distances to 10 m in English', async () => {
    await renderWithI18n(<TransitPlanView plan={plan([walk(124)])} zone="Europe/Lisbon" sourcesUrl="" />)
    expect(walkTitles()[0]).toMatch(/· 120 m$/)
  })

  it('shows walking distances with German decimal commas and a space before the unit', async () => {
    await renderWithI18n(<TransitPlanView plan={plan([walk(300), walk(1800)])} zone="Europe/Lisbon" sourcesUrl="" />, { language: 'de' })
    const titles = walkTitles()
    expect(titles[0]).toMatch(/· 300 m$/)
    expect(titles[1]).toMatch(/· 1,8 km$/)
  })
})
