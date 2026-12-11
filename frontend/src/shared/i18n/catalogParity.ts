/**
 * Pure catalog parity check: every language is compared with English (the source). Used by the
 * catalogParity test over the real `src/locales/` tree and over fixture catalogs.
 *
 * Rules per language and namespace file:
 * - the key set equals en's (plural keys compare by base name, see below);
 * - each value has the same `{{placeholders}}` set (for plural keys: the union over the variants);
 * - each plural key has exactly the suffixes of `Intl.PluralRules(lang)` (en/de: one, other;
 *   es/fr: one, many, other);
 * - a language in `required` (LANGUAGES) must have every en namespace; any other directory may be
 *   partial (gradual catalogs), but still may not have keys en lacks.
 */

export type Catalogs = Record<string, Record<string, unknown>>

/** The plural categories i18next needs a `_<category>` key for, in this language. */
export function pluralCategories(language: string): string[] {
  return [...new Intl.PluralRules(language).resolvedOptions().pluralCategories].sort()
}

/** Flat `a.b.c` -> string value map of one catalog. */
export function flatten(obj: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>()
  if (typeof obj !== 'object' || obj === null) return out
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'object' && v !== null) {
      for (const [ik, iv] of flatten(v, `${prefix}${k}.`)) out.set(ik, iv)
    } else out.set(`${prefix}${k}`, String(v))
  }
  return out
}

export function placeholders(value: string): string[] {
  return [...new Set([...value.matchAll(/\{\{\s*([^}\s,]+)[^}]*\}\}/g)].map((m) => m[1]))].sort()
}

function split(key: string): { base: string; suffix: string | null } {
  const m = /^(.*)_(zero|one|two|few|many|other)$/.exec(key)
  return m ? { base: m[1], suffix: m[2] } : { base: key, suffix: null }
}

/**
 * Plural bases of the English catalog: a base with both `_one` and `_other` keys. A lone `_one` or
 * `_other` is a plain key (e.g. `lodging_add` / `lodging_add_one` are two phrasings, not a plural).
 */
function pluralBases(en: Map<string, string>): Set<string> {
  const seen = new Map<string, Set<string>>()
  for (const key of en.keys()) {
    const { base, suffix } = split(key)
    if (suffix === 'one' || suffix === 'other') (seen.get(base) ?? seen.set(base, new Set()).get(base)!).add(suffix)
  }
  return new Set([...seen].filter(([, s]) => s.size === 2).map(([base]) => base))
}

/** An en value that is only `{{message}}` passes the server's message through; a translation replaces it. */
const isPassthrough = (value: string) => value.trim() === '{{message}}'

interface Entry {
  passthrough: boolean
  placeholders: Set<string>
  suffixes: Set<string>
}

/** Groups keys: plural keys by base name (suffixes collected), all others by their own key. */
function group(flat: Map<string, string>, plural: Set<string>): Map<string, Entry> {
  const out = new Map<string, Entry>()
  for (const [key, value] of flat) {
    const { base, suffix } = split(key)
    const isPlural = suffix !== null && plural.has(base)
    const id = isPlural ? base : key
    const entry = out.get(id) ?? { passthrough: false, placeholders: new Set(), suffixes: new Set() }
    if (isPassthrough(value)) entry.passthrough = true
    for (const p of placeholders(value)) entry.placeholders.add(p)
    if (isPlural) entry.suffixes.add(suffix)
    out.set(id, entry)
  }
  return out
}

const list = (items: Iterable<string>) => [...items].sort().join(', ')

/**
 * Returns one message per problem, each naming language, namespace and key. `en` must be in `catalogs`.
 * `required` are the languages that must be complete (LANGUAGES); others may be partial.
 */
export function checkCatalogParity(catalogs: Catalogs, required: readonly string[]): string[] {
  const problems: string[] = []
  const en = catalogs.en
  if (!en) return ['en: source catalog missing']
  const enFiles = Object.keys(en)
  const enGroups = new Map<string, Map<string, Entry>>()
  const enPlural = new Map<string, Set<string>>()
  for (const ns of enFiles) {
    const flat = flatten(en[ns])
    enPlural.set(ns, pluralBases(flat))
    enGroups.set(ns, group(flat, enPlural.get(ns)!))
  }

  for (const [language, files] of Object.entries(catalogs)) {
    const categories = new Set(pluralCategories(language))
    const complete = required.includes(language)
    for (const ns of Object.keys(files)) {
      if (!enGroups.has(ns)) problems.push(`${language}/${ns}: namespace has no en file`)
    }
    for (const ns of enFiles) {
      const where = `${language}/${ns}`
      const theirs = files[ns]
      if (theirs === undefined) {
        if (complete) problems.push(`${where}: namespace file missing`)
        continue
      }
      const enGroup = enGroups.get(ns)!
      const mine = group(flatten(theirs), enPlural.get(ns)!)
      for (const [key, entry] of mine) {
        const source = enGroup.get(key)
        if (!source) {
          problems.push(`${where}: extra key "${key}" (not in en)`)
          continue
        }
        if (!source.passthrough && list(entry.placeholders) !== list(source.placeholders)) {
          problems.push(
            `${where}: key "${key}" has placeholders {${list(entry.placeholders)}}, en has {${list(source.placeholders)}}`,
          )
        }
        if (source.suffixes.size > 0 && list(entry.suffixes) !== list(categories)) {
          problems.push(`${where}: plural key "${key}" has suffixes (${list(entry.suffixes)}), needs (${list(categories)})`)
        }
      }
      if (complete) {
        for (const key of enGroup.keys()) {
          if (!mine.has(key)) problems.push(`${where}: missing key "${key}"`)
        }
      }
    }
  }
  return problems
}

