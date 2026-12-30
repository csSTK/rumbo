import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '../../shared/api/queryClient'
import { CAMPER_POI_CATEGORIES, CITY_POI_CATEGORIES, POI_CATEGORIES, POI_CHIP_LABEL, POI_STOP_KIND, poiAlongQuery, poiCategoryLabel, poiCategoriesFor, poiNearbyQuery } from './api'
import { i18n } from '../../shared/i18n'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** A client with the app's retry policy, so the test sees what a POI query really does. */
function appPolicyClient() {
  const retry = queryClient.getDefaultOptions().queries?.retry
  return new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 1 } } })
}

function stubStatus(status: number) {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      urls.push(url)
      return Promise.resolve(Response.json({ code: 'x', message: 'x' }, { status }))
    }),
  )
  return urls
}

describe('POI queries and the retry policy', () => {
  it('makes a single request for nearby search when the server answers 429', async () => {
    const urls = stubStatus(429)
    await expect(appPolicyClient().fetchQuery(poiNearbyQuery([8.5, 47.3], ['campsite']))).rejects.toThrow()
    expect(urls).toHaveLength(1)
  })

  it('makes a single request for a leg search when the server answers 429', async () => {
    const urls = stubStatus(429)
    await expect(appPolicyClient().fetchQuery(poiAlongQuery('trip-1', 'leg-1', ['fuel']))).rejects.toThrow()
    expect(urls).toHaveLength(1)
  })

  it('makes a single request when the server answers another 4xx', async () => {
    const urls = stubStatus(404)
    await expect(appPolicyClient().fetchQuery(poiNearbyQuery([8.5, 47.3], ['fuel']))).rejects.toThrow()
    expect(urls).toHaveLength(1)
  })

  it('retries a 5xx answer a limited number of times', async () => {
    const urls = stubStatus(502)
    await expect(appPolicyClient().fetchQuery(poiNearbyQuery([8.5, 47.3], ['charging']))).rejects.toThrow()
    expect(urls.length).toBeGreaterThan(1)
    expect(urls.length).toBeLessThanOrEqual(4)
  })
})

describe('camper POI categories', () => {
  it('maps overnight parking to a sleep stop and dump stations to other', () => {
    expect(POI_STOP_KIND.overnight_parking).toBe('sleep')
    expect(POI_STOP_KIND.dump_station).toBe('other')
  })

  it('offers the camper chips only for camper trips', () => {
    expect(poiCategoriesFor('camper')).toEqual(['campsite', 'overnight_parking', 'dump_station', 'fuel', 'charging'])
    for (const p of ['car', 'ev', 'motorbike', null, undefined] as const) {
      expect(poiCategoriesFor(p)).toEqual(['campsite', 'fuel', 'charging'])
    }
    expect(POI_CATEGORIES).toEqual(['campsite', 'fuel', 'charging'])
  })
})

describe('POI_CHIP_LABEL', () => {
  it('has a label for every road, camper and city category', () => {
    const all = new Set([...POI_CATEGORIES, ...CAMPER_POI_CATEGORIES, ...CITY_POI_CATEGORIES])
    for (const c of all) expect(POI_CHIP_LABEL[c]).toBeTruthy()
    expect(POI_CHIP_LABEL.overnight_parking).toBe('Overnight parking')
  })
})

// The same glob as in toolStatus.test.ts and the ci.yml frontend filter (fsBackendPaths reads it).
const TOOLS_GLOB = '../backend/src/rumbo/assistant/tools/*.py'
const POI_BASE = '../backend/src/rumbo/integrations/pois/base.py'

function nearbyCategories(): string[] {
  const dir = join(process.cwd(), dirname(TOOLS_GLOB))
  const list = /^NearbyCategory = Literal\[([^\]]*)\]/m.exec(readFileSync(join(dir, 'read.py'), 'utf8'))
  const enumSource = readFileSync(join(process.cwd(), POI_BASE), 'utf8')
  return [...(list?.[1] ?? '').matchAll(/PoiCategory\.([A-Z_]+)/g)].map(
    (m) => new RegExp(`^ {4}${m[1]} = "([a-z_]+)"`, 'm').exec(enumSource)![1],
  )
}

describe('poiCategoryLabel', () => {
  afterEach(() => i18n.changeLanguage('en'))

  it.each(['en', 'de', 'es', 'fr'])('labels every category search_nearby can return in %s', async (language) => {
    await i18n.changeLanguage(language)
    const categories = nearbyCategories()
    expect(categories).toEqual(expect.arrayContaining(['cafe', 'hotel', 'hostel', 'guest_house', 'campsite']))
    for (const c of categories) {
      const label = poiCategoryLabel(c)
      expect(label, c).toEqual(expect.any(String))
      expect(label).not.toMatch(/chips\.|lodging\./)
    }
  })

  it('has no label for an unknown value', () => {
    expect(poiCategoryLabel('weird_osm_tag')).toBeNull()
    expect(poiCategoryLabel(null)).toBeNull()
  })
})
