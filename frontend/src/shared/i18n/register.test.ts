import { describe, expect, it } from 'vitest'

const catalogs = import.meta.glob<Record<string, unknown>>('../../locales/{es,fr}/*.json', {
  eager: true,
  import: 'default',
})

function strings(value: unknown, path = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[path, value]]
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => strings(v, path ? `${path}.${k}` : k))
  }
  return []
}

const word = (w: string) => `(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])`

/** Formal-address markers per language: es usted/ustedes, fr vous/votre/vos (and verb forms). */
const FORMAL: Record<string, RegExp> = {
  es: new RegExp(`${word('usted(?:es)?')}`, 'iu'),
  fr: new RegExp(`${word('(?:vous|votre|vos)')}`, 'iu'),
}

/** Catalog paths whose text legitimately contains a formal-looking word (compound nouns). */
const ALLOWED = [/rendez-vous/i]

export function formalHits(lang: string, catalog: unknown): string[] {
  const hits: string[] = []
  for (const [path, text] of strings(catalog)) {
    const cleaned = ALLOWED.reduce((s, re) => s.replace(new RegExp(re, 'gi'), ''), text)
    if (FORMAL[lang].test(cleaned)) hits.push(`${path}: ${text}`)
  }
  return hits
}

describe('es/fr register', () => {
  it('finds the catalogs', () => {
    expect(Object.keys(catalogs).length).toBeGreaterThan(40)
  })

  it('no es or fr catalog value addresses the user formally', () => {
    for (const [path, catalog] of Object.entries(catalogs)) {
      const lang = /\/locales\/(es|fr)\//.exec(path)![1]
      expect(formalHits(lang, catalog), path).toEqual([])
    }
  })

  it('detects formal address but allows listed compounds', () => {
    expect(formalHits('es', { a: 'Puede usar usted esto' })).toHaveLength(1)
    expect(formalHits('es', { a: 'Ustedes pueden' })).toHaveLength(1)
    expect(formalHits('fr', { a: 'Votre voyage' })).toHaveLength(1)
    expect(formalHits('fr', { a: 'Vous pouvez' })).toHaveLength(1)
    expect(formalHits('fr', { a: 'Point de rendez-vous' })).toEqual([])
    expect(formalHits('fr', { a: 'Chez nous' })).toEqual([])
  })
})

const NBSP = ' '
const NNBSP = ' '

/** French typography hits: a plain space before : ? ! ; (needs NBSP / NNBSP) or a straight apostrophe. */
export function frTypographyHits(catalog: unknown): string[] {
  const hits: string[] = []
  for (const [path, text] of strings(catalog)) {
    const plain = text.replace(/\{\{[^}]*\}\}/g, 'X')
    if (/ [:?!;]/.test(plain) || plain.includes("'")) hits.push(`${path}: ${text}`)
  }
  return hits
}

describe('fr typography', () => {
  it('no fr catalog value uses a plain space before : ? ! ; or a straight apostrophe', () => {
    for (const [path, catalog] of Object.entries(catalogs)) {
      if (!path.includes('/locales/fr/')) continue
      expect(frTypographyHits(catalog), path).toEqual([])
    }
  })

  it('reports bad input and accepts correct typography', () => {
    expect(frTypographyHits({ a: 'Ajouté : x' })).toHaveLength(1)
    expect(frTypographyHits({ a: 'Vraiment ?' })).toHaveLength(1)
    expect(frTypographyHits({ a: "l'envie" })).toHaveLength(1)
    expect(frTypographyHits({ a: `Ajouté${NBSP}: x` })).toEqual([])
    expect(frTypographyHits({ a: `Vraiment${NNBSP}? l’envie` })).toEqual([])
  })
})
