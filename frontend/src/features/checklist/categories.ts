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

/** English and German labels per preset, as the backend maps them (`_LABELS`). Lowercase. */
const LABELS: Record<PresetCategory, readonly string[]> = {
  clothes: ['clothes', 'clothing', 'kleidung'],
  toiletries: ['toiletries', 'hygiene', 'kulturbeutel', 'toilettenartikel'],
  health: ['health', 'medication', 'medicine', 'first aid', 'gesundheit', 'medikamente'],
  documents: ['documents', 'dokumente', 'papiere', 'unterlagen'],
  electronics: ['electronics', 'elektronik', 'technik'],
  going_out: ['going out', 'going_out', 'ausgehen'],
  outdoor: ['outdoor', 'outdoors'],
  camping: ['camping'],
  kitchen: ['kitchen', 'küche', 'kueche'],
  kids: ['kids', 'children', 'kinder'],
  misc: ['misc', 'miscellaneous', 'other', 'sonstiges', 'diverses', 'verschiedenes'],
}

export const isPreset = (value: string): value is PresetCategory =>
  (PRESET_CATEGORIES as readonly string[]).includes(value)

const LABEL_KEYS: ReadonlyMap<string, PresetCategory> = new Map(
  PRESET_CATEGORIES.flatMap((key): [string, PresetCategory][] => [
    [key, key],
    ...LABELS[key].map((label): [string, PresetCategory] => [label, key]),
  ]),
)

/**
 * Mirrors `normalize_category` in `backend/src/rumbo/checklist/categories.py`: a preset key or its
 * English or German label (case and whitespace ignored) becomes the key, anything else is trimmed
 * custom text, null stays null. Lets a typed 'Kleidung' group under Clothes before the server answers.
 */
export function normalizeCategory(value: string | null): string | null {
  if (value === null) return null
  const text = value.trim()
  return LABEL_KEYS.get(text.toLowerCase().split(/\s+/).join(' ')) ?? text
}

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
