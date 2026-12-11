import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { i18n } from '../../shared/i18n'
import { categoryLabel, compareCategories, isPreset, normalizeCategory, PRESET_CATEGORIES } from './categories'
import { groupByCategory, type ChecklistItem } from './api'

// Vitest runs from frontend/.
const backendSource = readFileSync(resolve(process.cwd(), '../backend/src/rumbo/checklist/categories.py'), 'utf8')

function backendKeys(): string[] {
  const block = /PresetCategory = Literal\[([^\]]*)\]/.exec(backendSource)?.[1] ?? ''
  return [...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1])
}

function item(id: string, category: string | null): ChecklistItem {
  return {
    id, version: 1, trip_id: 't', title: id, category, quantity: null, assignee_user_id: null,
    private_user_id: null, checked_at: null, checked_by_user_id: null, position: 0,
  }
}

describe('preset categories', () => {
  it('match the backend preset keys in the same order', () => {
    expect(backendKeys().length).toBeGreaterThan(0)
    expect([...PRESET_CATEGORIES]).toEqual(backendKeys())
  })

  it('have an English and a German label for every key', async () => {
    const en = (await import('../../locales/en/checklist.json')).default.categories as Record<string, string>
    const de = (await import('../../locales/de/checklist.json')).default.categories as Record<string, string>
    for (const key of PRESET_CATEGORIES) {
      expect(en[key]).toBeTruthy()
      expect(de[key]).toBeTruthy()
    }
    expect(Object.keys(en).sort()).toEqual([...PRESET_CATEGORIES].sort())
  })

  it('translates a preset key and shows custom text as is', async () => {
    await i18n.changeLanguage('en')
    const t = i18n.getFixedT(null, 'checklist')
    expect(categoryLabel(t, 'going_out')).toBe('Going out')
    expect(categoryLabel(t, 'Rain gear')).toBe('Rain gear')
    await i18n.changeLanguage('de')
    expect(categoryLabel(i18n.getFixedT(null, 'checklist'), 'clothes')).toBe('Kleidung')
    await i18n.changeLanguage('en')
  })

  it('recognises preset keys only', () => {
    expect(isPreset('clothes')).toBe(true)
    expect(isPreset('Clothes')).toBe(false)
    expect(isPreset('Gear')).toBe(false)
  })

  it('orders presets, then custom alphabetically', () => {
    const sorted = ['zeta', 'misc', 'Alpha', 'clothes', 'kids'].sort(compareCategories)
    expect(sorted).toEqual(['clothes', 'kids', 'misc', 'Alpha', 'zeta'])
  })
})

describe('normalizeCategory', () => {
  it('maps the German and English labels of presets to their key', () => {
    expect(normalizeCategory('Kleidung')).toBe('clothes')
    expect(normalizeCategory('Clothes')).toBe('clothes')
    expect(normalizeCategory('Going out')).toBe('going_out')
    expect(normalizeCategory('ausgehen')).toBe('going_out')
    expect(normalizeCategory('Kulturbeutel')).toBe('toiletries')
    expect(normalizeCategory('Medikamente')).toBe('health')
    expect(normalizeCategory('Küche')).toBe('kitchen')
    expect(normalizeCategory('Sonstiges')).toBe('misc')
  })

  it('ignores case and surrounding or repeated inner whitespace', () => {
    expect(normalizeCategory('  KLEIDUNG  ')).toBe('clothes')
    expect(normalizeCategory('going   OUT')).toBe('going_out')
    expect(normalizeCategory('\tkids\n')).toBe('kids')
  })

  it('keeps custom text trimmed and as typed', () => {
    expect(normalizeCategory('  Rain gear ')).toBe('Rain gear')
    expect(normalizeCategory('Gear')).toBe('Gear')
  })

  it('returns null for null and keeps an empty string empty', () => {
    expect(normalizeCategory(null)).toBeNull()
    expect(normalizeCategory('')).toBe('')
  })

  it('maps every backend label to the same key as the backend', () => {
    const backend = readFileSync(resolve(process.cwd(), '../backend/src/rumbo/checklist/categories.py'), 'utf8')
    const pairs = [...backend.matchAll(/"([a-z_]+)": \(([^)]*)\)/g)]
    expect(pairs.length).toBe(PRESET_CATEGORIES.length)
    for (const [, key, list] of pairs) {
      for (const label of [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])) {
        expect(normalizeCategory(label)).toBe(key)
      }
    }
  })
})

describe('normalizeCategory shared label fixture', () => {
  const fixture = JSON.parse(
    readFileSync(resolve(process.cwd(), '../backend/tests/checklist/category_labels.json'), 'utf8'),
  ) as Record<string, string>

  it('covers every preset in the fixture', () => {
    expect(new Set(Object.values(fixture))).toEqual(new Set(PRESET_CATEGORIES))
  })

  it.each(Object.entries(fixture))('maps %s to %s, ignoring case and surrounding space', (label, key) => {
    expect(normalizeCategory(label)).toBe(key)
    expect(normalizeCategory(`  ${label.toUpperCase()} `)).toBe(key)
  })

  it('keeps unknown Spanish and French text as custom', () => {
    expect(normalizeCategory('Ropa interior')).toBe('Ropa interior')
    expect(normalizeCategory(' Sac de couchage ')).toBe('Sac de couchage')
  })
})

describe('groupByCategory', () => {
  it('lists presets in the fixed order, then custom alphabetically, then no category', () => {
    const groups = groupByCategory([
      item('a', null), item('b', 'zeta'), item('c', 'misc'), item('d', 'Alpha'), item('e', 'clothes'), item('f', 'misc'),
    ])
    expect(groups.map((g) => g.category)).toEqual(['clothes', 'misc', 'Alpha', 'zeta', null])
    expect(groups[1].items.map((i) => i.id)).toEqual(['c', 'f'])
  })
})
