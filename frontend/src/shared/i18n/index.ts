/**
 * i18n (react-i18next). Copy lives in `src/locales/<language>/<namespace>.json` for every language in
 * LANGUAGES (`languages.ts`); English is the source and the fallback for any key missing in another language.
 *
 * Add a namespace: create `src/locales/<language>/<ns>.json` for en and every other language. They
 * are picked up automatically (import.meta.glob below, bundled, so it works offline); there is no
 * registry or declaration file to edit. `catalogParity.test.ts` checks that each language in LANGUAGES
 * has the same files and keys as en, the same `{{placeholders}}` per key and the plural suffixes of its
 * `Intl.PluralRules` (a language dir outside LANGUAGES may be partial). Keys are not type-checked (TypeScript cannot enumerate the files); instead the
 * Vitest setup (`src/test/missingKeyGuard.ts`) makes any `t()` of a key missing in en throw, so
 * component tests catch typos and unwritten keys. A key missing only in another language falls back to en.
 *
 * Use: `const { t } = useTranslation('<ns>')`, then `t('some.key')`, `t('other:key')` for another
 * namespace, `t('x', { name })` for `{{name}}`. Plurals: `"items_one"` / `"items_other"` keys with
 * `t('items', { count })` (suffixes per language: en/de _one/_other, es/fr also _many). Dates, numbers and currency: never
 * `toLocale*String`; use `useFormatters()` (or `createFormatters(lang)` outside React). Code that
 * is not a component uses the global `i18n.t(...)`, but the calling component must use
 * `useTranslation`/`useFormatters` so it re-renders on language change.
 *
 * Language: user setting (meQuery locale) > locale cached in Dexie meta (applies offline before
 * /auth/me) > system (browser) language, first supported base tag > en. `setLanguage()` applies without reload, sets <html lang> and
 * caches it. Tests: `await renderWithI18n(ui, { language: 'de' })` from `src/test/renderWithI18n`;
 * the test setup resets to en after each test.
 */
import i18next from 'i18next'
import { initReactI18next, useTranslation } from 'react-i18next'
import { useMemo } from 'react'
import { db } from '../offline/db'
import { createFormatters } from './formatters'
import { LANGUAGES, isLanguage, type Language } from './languages'

export { createFormatters, type Formatters } from './formatters'
export { LANGUAGES, isLanguage, type Language } from './languages'

const LOCALE_META_KEY = 'locale'

const files = import.meta.glob<Record<string, unknown>>('../../locales/*/*.json', {
  eager: true,
  import: 'default',
})

const resources: Record<string, Record<string, Record<string, unknown>>> = {}
for (const [path, catalog] of Object.entries(files)) {
  const match = /\/locales\/([^/]+)\/([^/]+)\.json$/.exec(path)
  if (match) (resources[match[1]] ??= {})[match[2]] = catalog
}

/**
 * The first browser language tag whose base language (`fr-CA` -> `fr`) is one of `languages`
 * (default: LANGUAGES), else en. `languages` is injectable for tests.
 */
export function resolveSystemLanguage(
  tags: readonly string[],
  languages: readonly string[] = LANGUAGES,
): Language {
  for (const tag of tags) {
    const base = tag.toLowerCase().split('-')[0]
    if (languages.includes(base)) return base as Language
  }
  return 'en'
}

/** user setting > cached > browser (first supported language, see resolveSystemLanguage) > en. */
export function resolveLanguage(opts: { user?: unknown; cached?: unknown; browser?: readonly string[] }): Language {
  if (isLanguage(opts.user)) return opts.user
  if (isLanguage(opts.cached)) return opts.cached
  return resolveSystemLanguage(opts.browser ?? [])
}

function browserLanguages(): readonly string[] {
  return typeof navigator === 'undefined' ? [] : (navigator.languages ?? [navigator.language])
}

export const i18n = i18next.createInstance()
void i18n.use(initReactI18next).init({
  resources,
  lng: resolveLanguage({ browser: browserLanguages() }),
  fallbackLng: 'en',
  supportedLngs: Object.keys(resources),
  defaultNS: 'common',
  ns: Object.keys(resources.en ?? {}),
  interpolation: { escapeValue: false },
  initAsync: false,
  react: { useSuspense: false },
})
if (typeof document !== 'undefined') document.documentElement.lang = i18n.language

/** Counts `setLanguage` calls, so a cached-language read that settles after one of them is dropped. */
let languageSetCount = 0

/** Applies a language without reload: re-renders subscribers, sets <html lang>, caches it in Dexie. */
export async function setLanguage(language: Language): Promise<void> {
  languageSetCount += 1
  await i18n.changeLanguage(language)
  if (typeof document !== 'undefined') document.documentElement.lang = language
  try {
    await db.setMeta(LOCALE_META_KEY, language)
  } catch {
    // storage may be unavailable; the language still applies for this session
  }
}

/**
 * Applies the language cached in Dexie meta (offline start, before /auth/me). A read that settles after
 * a `setLanguage` call, or after `isCurrent` turns false, applies nothing.
 */
export async function restoreCachedLanguage(isCurrent: () => boolean = () => true): Promise<void> {
  const setCountAtStart = languageSetCount
  let cached: unknown
  try {
    cached = await db.getMeta(LOCALE_META_KEY)
  } catch {
    return
  }
  if (!isCurrent() || setCountAtStart !== languageSetCount) return
  if (isLanguage(cached) && cached !== i18n.language) {
    await i18n.changeLanguage(cached)
    if (typeof document !== 'undefined') document.documentElement.lang = cached
  }
}

/** Longest the boot waits for the cached language; on timeout the app mounts in the browser language. */
export const CACHED_LANGUAGE_TIMEOUT_MS = 500

/**
 * `restoreCachedLanguage` raced against a timeout, so a Dexie read that never settles (seen on some
 * iOS PWA storage states) cannot keep the app from mounting. Never rejects. A restore that settles after
 * the timeout is dropped, so the app keeps the language it mounted with.
 */
export function restoreCachedLanguageWithin(timeoutMs = CACHED_LANGUAGE_TIMEOUT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve()
    }, timeoutMs)
  })
  return Promise.race([restoreCachedLanguage(() => !timedOut), timeout])
    .catch(() => undefined)
    .finally(() => clearTimeout(timer))
}

/** Locale-aware formatters for the active language; re-renders on language change. */
export function useFormatters() {
  const { i18n: instance } = useTranslation()
  const language = isLanguage(instance.language) ? instance.language : 'en'
  return useMemo(() => createFormatters(language), [language])
}

export function currentFormatters() {
  return createFormatters(isLanguage(i18n.language) ? i18n.language : 'en')
}
