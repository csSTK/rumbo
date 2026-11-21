import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { i18n } from '../../shared/i18n'
import { categoryLabel, compareCategories, isPreset, PRESET_CATEGORIES } from './categories'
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

describe('groupByCategory', () => {
  it('lists presets in the fixed order, then custom alphabetically, then no category', () => {
    const groups = groupByCategory([
      item('a', null), item('b', 'zeta'), item('c', 'misc'), item('d', 'Alpha'), item('e', 'clothes'), item('f', 'misc'),
    ])
    expect(groups.map((g) => g.category)).toEqual(['clothes', 'misc', 'Alpha', 'zeta', null])
    expect(groups[1].items.map((i) => i.id)).toEqual(['c', 'f'])
  })
})
