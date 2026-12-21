import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { Day, Leg } from '../trips/api'
import { tollBadgeText, type TollInfo } from './api'
import { TollCard } from './TollCard'

const TOLLS: TollInfo[] = [
  { country_code: 'AT', toll_type: 'vignette', info_url: 'https://example.test/at' },
  { country_code: 'FR', toll_type: 'distance', info_url: null },
]
const DAYS = [{ id: 'd1', stops: [{ id: 'a' }, { id: 'b' }] }, { id: 'd2', stops: [{ id: 'c' }] }] as unknown as Day[]
const LEGS = [
  { from_stop_id: 'a', to_stop_id: 'b', status: 'computed', mode: 'drive', distance_m: 1, duration_s: 1, geometry: null, toll_countries: ['FR', 'AT'] },
  { from_stop_id: 'b', to_stop_id: 'c', status: 'computed', mode: 'drive', distance_m: 1, duration_s: 1, geometry: null, toll_countries: ['AT'] },
] as unknown as Leg[]

describe('tolls in German', () => {
  it('names countries and labels in German', async () => {
    await renderWithI18n(<TollCard days={DAYS} legs={LEGS} tolls={TOLLS} />, { language: 'de' })
    const card = screen.getByRole('region', { name: 'Maut und Vignetten' })
    const at = within(card).getByRole('listitem', { name: 'Österreich' })
    expect(within(at).getByText('Vignette erforderlich')).toBeInTheDocument()
    expect(within(at).getByText('Tage 1, 2')).toBeInTheDocument()
    expect(within(at).getByRole('link', { name: 'Mautinfos für Österreich (öffnet in neuem Tab)' })).toBeInTheDocument()
    expect(within(card).getByRole('listitem', { name: 'Frankreich' })).toBeInTheDocument()
    expect(within(card).getByText('Streckenmaut')).toBeInTheDocument()
  })

  it('notes foreign-only tolls in German du-form', async () => {
    const tolls: TollInfo[] = [...TOLLS, { country_code: 'MD', toll_type: 'vignette', info_url: null, foreign_only: true }]
    const mdLeg = { ...LEGS[0], toll_countries: ['MD'] } as Leg
    await renderWithI18n(<TollCard days={DAYS} legs={[mdLeg]} tolls={tolls} />, { language: 'de' })
    const md = screen.getByRole('listitem', { name: 'Republik Moldau' })
    expect(within(md).getByText('Nur für ausländisch zugelassene Fahrzeuge')).toBeInTheDocument()
  })

  it('words the day badge in German', async () => {
    await renderWithI18n(<span />, { language: 'de' })
    expect(tollBadgeText(['AT', 'FR'], TOLLS)).toBe('Vignette: AT · Maut: FR')
  })
})
