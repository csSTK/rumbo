import type { TFunction } from 'i18next'

/**
 * Preset packing categories as stable keys, in the backend's order
 * (`backend/src/rumbo/checklist/categories.py`; a test compares both lists). The server stores
 * the key; the UI shows `categories.<key>` from the catalog. Anything else is custom text.
 */
export const PRESET_CATEGORIES = [
  'clothes',
  'toiletries',
  'health',
  'documents',
  'electronics',
  'going_out',
  'outdoor',
  'camping',
  'kitchen',
  'kids',
  'misc',
] as const

export type PresetCategory = (typeof PRESET_CATEGORIES)[number]

export const isPreset = (value: string): value is PresetCategory =>
  (PRESET_CATEGORIES as readonly string[]).includes(value)

/** The text to show for a stored category: the translated label of a preset key, custom text as is. */
export function categoryLabel(t: TFunction<'checklist'>, value: string): string {
  return isPreset(value) ? t(`categories.${value}`) : value
}

/** Presets in their fixed order, then custom text alphabetically. */
export function compareCategories(a: string, b: string): number {
  const ra = isPreset(a) ? PRESET_CATEGORIES.indexOf(a) : -1
  const rb = isPreset(b) ? PRESET_CATEGORIES.indexOf(b) : -1
  if (ra >= 0 && rb >= 0) return ra - rb
  if (ra >= 0) return -1
  if (rb >= 0) return 1
  return a.localeCompare(b)
}

/** Same order for nullable categories: no category goes last. */
export function compareNullableCategories(a: string | null, b: string | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null)
  return compareCategories(a, b)
}
