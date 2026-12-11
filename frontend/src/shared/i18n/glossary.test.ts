import { describe, expect, it } from 'vitest'
import { i18n } from './index'
import es from '../../locales/glossary.es.json'
import fr from '../../locales/glossary.fr.json'
import bad from './__fixtures__/glossary/es/bad.json'

interface Glossary {
  register: string
  terms: Record<string, { use: string; avoid: string[] }>
}

const glossaries: Record<string, Glossary> = { es, fr }

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function strings(value: unknown, path = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[path, value]]
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => strings(v, path ? `${path}.${k}` : k))
  }
  return []
}

/** Catalog values that contain an avoided word as a whole word (case-insensitive). */
export function findAvoided(catalog: unknown, glossary: Glossary): string[] {
  const hits: string[] = []
  for (const [path, text] of strings(catalog)) {
    for (const [term, { avoid }] of Object.entries(glossary.terms)) {
      for (const word of avoid) {
        const re = new RegExp(`(?<![\\p{L}\\p{N}])${escape(word)}(?![\\p{L}\\p{N}])`, 'iu')
        if (re.test(text)) hits.push(`${path}: "${word}" (avoid for ${term})`)
      }
    }
  }
  return hits
}

const REQUIRED = [
  'trip', 'stay', 'day', 'lodging', 'stop', 'booking', 'transfer', 'transport', 'budget', 'expense',
  'packing_list', 'wishlist', 'poll', 'vote', 'member', 'owner', 'editor', 'viewer', 'itinerary',
  'draft', 'assistant', 'sign_in', 'offline',
]

const catalogs = import.meta.glob<Record<string, unknown>>('../../locales/{en,de,es,fr}/*.json', {
  eager: true,
  import: 'default',
})

describe('language glossaries', () => {
  it('both files have a register note and the same term set covering the key terms', () => {
    expect(Object.keys(es.terms).sort()).toEqual(Object.keys(fr.terms).sort())
    for (const g of Object.values(glossaries)) {
      expect(g.register.length).toBeGreaterThan(10)
      for (const term of REQUIRED) {
        expect(g.terms[term]?.use, term).toBeTruthy()
        expect(Array.isArray(g.terms[term].avoid), term).toBe(true)
      }
    }
  })

  it('never lists a preferred translation as an avoided word', () => {
    for (const g of Object.values(glossaries)) {
      const uses = Object.values(g.terms).map((t) => t.use.toLowerCase())
      for (const { avoid } of Object.values(g.terms)) {
        for (const word of avoid) expect(uses).not.toContain(word.toLowerCase())
      }
    }
  })

  it('no es/fr catalog value contains an avoided word', () => {
    const paths = Object.keys(catalogs)
    // the glob shape is right: it finds real catalogs (en always exists), so this is not vacuous
    expect(paths.filter((p) => p.includes('/locales/en/')).length).toBeGreaterThan(10)
    for (const [path, catalog] of Object.entries(catalogs)) {
      const lang = /\/locales\/(es|fr)\//.exec(path)?.[1]
      if (!lang) {
        // exercise the matcher on real-looking catalogs of other languages: no hits expected
        expect(findAvoided(catalog, glossaries.es), path).toEqual([])
        continue
      }
      expect(findAvoided(catalog, glossaries[lang]), path).toEqual([])
    }
  })

  it('reports an avoided word in a fixture catalog, whole words only', () => {
    expect(findAvoided(bad, es)).toEqual(['title: "periplo" (avoid for trip)'])
    expect(findAvoided({ a: 'Periplos y viajes' }, es)).toEqual([])
    expect(findAvoided({ a: 'PERIPLO' }, es)).toHaveLength(1)
  })

  it('the glossary is not picked up as a language or namespace', () => {
    expect(i18n.hasResourceBundle('glossary', 'translation')).toBe(false)
    for (const lang of ['glossary', 'glossary.es', 'glossary.fr']) {
      expect(i18n.hasResourceBundle(lang, 'common')).toBe(false)
    }
    const resources = Object.keys((i18n.options.resources ?? {}) as object)
    expect(resources.filter((l) => l.startsWith('glossary'))).toEqual([])
    expect(i18n.hasResourceBundle('es', 'glossary')).toBe(false)
  })
})
