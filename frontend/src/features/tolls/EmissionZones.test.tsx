import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it } from 'vitest'
import { i18n } from '../../shared/i18n'
import type { Day, Leg, LezZone, OriginLeg } from '../trips/api'
import { stickersQuery, type StickerInfo, type TollInfo } from './api'
import { lezRows } from './EmissionZones'
import { TollCard } from './TollCard'

const STICKERS: StickerInfo[] = [
  { country_code: 'FR', sticker: 'crit_air', requirement: 'sticker', info_url: 'https://example.test/fr', as_of: '2026-12-07' },
  { country_code: 'AT', sticker: 'umweltpickerl', requirement: 'sticker', info_url: 'javascript:alert(1)', as_of: '2026-12-07' },
]
const TOLLS: TollInfo[] = [{ country_code: 'FR', toll_type: 'distance', info_url: 'https://example.test/toll-fr' }]

const zone = (name: string, country_code: string, website: string | null = null): LezZone => ({ osm_ref: `${country_code}-${name}`, name, country_code, website })

function day(id: string, stopIds: string[]): Day {
  return { id, stops: stopIds.map((s) => ({ id: s })) } as unknown as Day
}
function leg(from: string, to: string, zones: LezZone[] | null | undefined, toll_countries: string[] = []): Leg {
  return {
    from_stop_id: from, to_stop_id: to, status: 'computed', mode: 'drive',
    distance_m: 1, duration_s: 1, geometry: null, toll_countries, low_emission_zones: zones,
  }
}

const DAYS = [day('d1', ['a', 'b']), day('d2', ['c', 'd']), day('d3', ['e', 'f'])]

function renderCard(legs: Leg[], tolls: TollInfo[] | undefined = TOLLS, stickers: StickerInfo[] = STICKERS) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(stickersQuery.queryKey, stickers)
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return render(<TollCard days={DAYS} legs={legs} tolls={tolls} />, { wrapper })
}

beforeEach(() => { void i18n.changeLanguage('en') })

describe('lezRows', () => {
  it('groups zones per country with the day numbers and ignores null and empty snapshots', () => {
    const rows = lezRows(DAYS, [
      leg('a', 'b', [zone('Paris', 'FR'), zone('Lyon', 'FR')]),
      leg('b', 'c', [zone('Paris', 'FR')]),
      leg('c', 'd', null),
      leg('d', 'e', []),
      leg('e', 'f', [zone('Wien', 'AT')]),
    ])
    expect(rows.map((r) => r.code)).toEqual(['AT', 'FR'])
    const fr = rows.find((r) => r.code === 'FR')!
    expect(fr.zones.map((z) => [z.name, z.days])).toEqual([['Lyon', [1]], ['Paris', [1, 2]]])
    expect(rows.find((r) => r.code === 'AT')!.zones[0].days).toEqual([3])
  })

  it('keeps zones without a name (null from the sync schema) and sorts them first', () => {
    const nameless = { osm_ref: '', name: null, country_code: 'FR', website: null } as LezZone
    const rows = lezRows(DAYS, [leg('a', 'b', [zone('Paris', 'FR'), nameless, { ...nameless, osm_ref: 'FR-2' }])])
    expect(rows[0].zones.map((z) => z.name)).toEqual(['', '', 'Paris'])
  })

  it('is empty when every snapshot is null or empty', () => {
    expect(lezRows(DAYS, [leg('a', 'b', null), leg('b', 'c', []), leg('c', 'd', undefined)])).toEqual([])
  })
})

describe('Low-emission zones section', () => {
  it('lists zones per country with days, sticker, how-to, official link and as-of date', () => {
    renderCard([leg('a', 'b', [zone('Paris', 'FR')]), leg('b', 'c', [zone('Paris', 'FR'), zone('Lyon', 'FR')])])
    const section = screen.getByRole('region', { name: 'Low-emission zones' })
    const fr = within(section).getByRole('listitem', { name: 'France' })
    expect(within(fr).getByText("Crit'Air")).toBeInTheDocument()
    expect(within(fr).getByText(/Paris/)).toHaveTextContent('Paris · Days 1, 2')
    expect(within(fr).getByText(/Lyon/)).toHaveTextContent('Lyon · Day 2')
    expect(within(fr).getByText(/Crit'Air certificate is required/)).toBeInTheDocument()
    expect(within(fr).getByText('As of 12/07/2026')).toBeInTheDocument()
    const link = within(fr).getByRole('link', { name: 'Official info: low-emission zone France (opens in a new tab)' })
    expect(link).toHaveAttribute('href', 'https://example.test/fr')
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'))
  })

  it('words a weak requirement carefully and shows no link for a javascript: url', () => {
    renderCard([leg('a', 'b', [zone('Wien', 'AT')])])
    const at = screen.getByRole('listitem', { name: 'Austria' })
    expect(within(at).getByText('Umweltpickerl')).toBeInTheDocument()
    expect(within(at).getByText(/may need/i)).toBeInTheDocument()
    expect(within(at).queryByRole('link')).not.toBeInTheDocument()
  })

  it('says check local rules for a country without an entry and links a valid zone website only', () => {
    renderCard([leg('a', 'b', [zone('Milano', 'IT', 'https://example.test/milano')]), leg('b', 'c', [zone('Roma', 'IT', 'javascript:alert(1)')])])
    const it_ = screen.getByRole('listitem', { name: 'Italy' })
    expect(within(it_).getByText('Low-emission zone, check local rules')).toBeInTheDocument()
    const links = within(it_).getAllByRole('link')
    expect(links).toHaveLength(1)
    expect(links[0]).toHaveAttribute('href', 'https://example.test/milano')
  })

  it('shows without toll countries, even before the toll table is known', () => {
    renderCard([leg('a', 'b', [zone('Paris', 'FR')])], undefined)
    expect(screen.getByRole('region', { name: 'Low-emission zones' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Tolls and vignettes' })).not.toBeInTheDocument()
  })

  it('shows next to the toll section when both apply', () => {
    renderCard([leg('a', 'b', [zone('Paris', 'FR')], ['FR'])])
    expect(screen.getByRole('region', { name: 'Tolls and vignettes' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Low-emission zones' })).toBeInTheDocument()
  })

  it('renders no section when all snapshots are null or empty', () => {
    const { container } = renderCard([leg('a', 'b', null), leg('b', 'c', [])], [])
    expect(container).toBeEmptyDOMElement()
  })

  it('words the section in German', async () => {
    await i18n.changeLanguage('de')
    renderCard([leg('a', 'b', [zone('Paris', 'FR')])])
    const section = screen.getByRole('region', { name: 'Umweltzonen' })
    const fr = within(section).getByRole('listitem', { name: 'Frankreich' })
    expect(within(fr).getByText('Paris · Tag 1')).toBeInTheDocument()
    expect(within(fr).getByText('Stand 07.12.2026')).toBeInTheDocument()
  })
})

describe('lezRows origin legs', () => {
  it('lists a zone only an origin leg crosses on the day of its stop', () => {
    const z = zone('Umweltzone München', 'DE')
    const originStart: OriginLeg = { origin_end: 'start', stop_id: 'c', mode: 'drive', distance_m: 1, duration_s: 1, geometry: null, toll_countries: [], low_emission_zones: [z] }
    const rows = lezRows(DAYS, [], [originStart])
    expect(rows).toHaveLength(1)
    expect(rows[0].zones[0]).toMatchObject({ name: 'Umweltzone München', days: [2] })
  })
})
