import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkCatalogParity, pluralCategories, type Catalogs } from './catalogParity'
import { LANGUAGES } from './languages'

const root = join(__dirname, '../../locales')

function readCatalogs(): Catalogs {
  const out: Catalogs = {}
  for (const language of readdirSync(root)) {
    if (!statSync(join(root, language)).isDirectory()) continue
    out[language] = {}
    for (const file of readdirSync(join(root, language))) {
      if (file.endsWith('.json')) out[language][file.slice(0, -5)] = JSON.parse(readFileSync(join(root, language, file), 'utf8'))
    }
  }
  return out
}

describe('catalogs on disk', () => {
  const catalogs = readCatalogs()

  it('has a directory for every language in LANGUAGES', () => {
    for (const language of LANGUAGES) expect(Object.keys(catalogs), language).toContain(language)
  })

  it('matches en in keys, placeholders and plural suffixes for every language', () => {
    expect(checkCatalogParity(catalogs, LANGUAGES)).toEqual([])
  })
})

describe('plural categories', () => {
  it('are one/other for en and de and one/many/other for es and fr', () => {
    expect(pluralCategories('en')).toEqual(['one', 'other'])
    expect(pluralCategories('de')).toEqual(['one', 'other'])
    expect(pluralCategories('es')).toEqual(['many', 'one', 'other'])
    expect(pluralCategories('fr')).toEqual(['many', 'one', 'other'])
  })
})

describe('checkCatalogParity on fixtures', () => {
  const en = {
    trips: {
      title: 'Hello {{name}}',
      nested: { a: 'A' },
      nights_one: '{{count}} night',
      nights_other: '{{count}} nights',
      reason_other: 'Other',
    },
    extra: { x: 'X' },
  }
  const es = {
    trips: {
      title: 'Hola {{name}}',
      nested: { a: 'A' },
      nights_one: '{{count}} noche',
      nights_many: '{{count}} de noches',
      nights_other: '{{count}} noches',
      reason_other: 'Otro',
    },
    extra: { x: 'X' },
  }
  const check = (catalogs: Catalogs, required: readonly string[] = ['en', 'es']) => checkCatalogParity(catalogs, required)

  it('passes a complete es catalog', () => {
    expect(check({ en, es })).toEqual([])
  })

  it('reports a missing key with language, namespace and key', () => {
    const broken = { ...es, trips: { ...es.trips, nested: {} } }
    expect(check({ en, es: broken })).toEqual(['es/trips: missing key "nested.a"'])
  })

  it('reports a renamed placeholder', () => {
    const broken = { ...es, trips: { ...es.trips, title: 'Hola {{nombre}}' } }
    expect(check({ en, es: broken })).toEqual(['es/trips: key "title" has placeholders {nombre}, en has {name}'])
  })

  it('reports a missing _many', () => {
    const { nights_many: _omit, ...rest } = es.trips
    expect(check({ en, es: { ...es, trips: rest } })).toEqual([
      'es/trips: plural key "nights" has suffixes (one, other), needs (many, one, other)',
    ])
  })

  it('reports a surplus _many in a language without it', () => {
    const de = { ...en, trips: { ...en.trips, nights_many: '{{count}} x' } }
    expect(check({ en, de }, ['en', 'de'])).toEqual([
      'de/trips: plural key "nights" has suffixes (many, one, other), needs (one, other)',
    ])
  })

  it('reports an extra key', () => {
    const broken = { ...es, extra: { x: 'X', y: 'Y' } }
    expect(check({ en, es: broken })).toEqual(['es/extra: extra key "y" (not in en)'])
  })

  it('reports a missing namespace file of a required language', () => {
    expect(check({ en, es: { trips: es.trips } })).toEqual(['es/extra: namespace file missing'])
  })

  it('lets a language outside LANGUAGES be partial but not wrong', () => {
    const partial = { trips: { title: 'Bonjour {{name}}', nights_one: '{{count}} nuit', nights_many: 'x', nights_other: 'y' } }
    expect(check({ en, fr: partial }, ['en'])).toEqual([])
    const wrong = { trips: { title: 'Bonjour', stray: 'x' } }
    expect(check({ en, fr: wrong }, ['en'])).toEqual([
      'fr/trips: key "title" has placeholders {}, en has {name}',
      'fr/trips: extra key "stray" (not in en)',
    ])
  })
})
