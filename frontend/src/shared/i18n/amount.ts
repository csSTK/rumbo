import { i18n } from './index'
import { isLanguage, type Language } from './languages'

/** The separator that groups thousands when it stands alone before exactly three digits ("1,500" in English). */
const GROUP_SEPARATOR: Record<Language, ',' | '.' | ' ' | null> = { en: ',', de: '.', es: '.', fr: ' ' }

/** Space-like group separators (plain, no-break and narrow no-break space), all treated as one. */
const SPACES = /[ \u00a0\u202f]/

export interface ParseAmountOptions {
  /** Currency decimals; more non-zero decimals than this is an error, never rounded. Omit for no limit. */
  decimals?: number
  /** False for values where "1.799" is a decimal (fuel price, consumption). Default true. */
  thousands?: boolean
}

/** The app (UI) language, 'en' while unknown. */
export function appLanguage(): Language {
  return isLanguage(i18n.language) ? i18n.language : 'en'
}

/** The decimal separator a prefilled edit field uses in this language (it round-trips through `parseAmount`). */
export function decimalSeparator(language: Language = appLanguage()): '.' | ',' {
  return language === 'en' ? '.' : ','
}

const GROUPED = (sep: string) => new RegExp(`^[1-9]\\d{0,2}(?:${sep}\\d{3})+$`)

/**
 * Reads a typed amount into a normalised decimal string ("1234.5") or null when it is not one.
 *
 * - 12,50 and 12.50 are decimals in every language.
 * - 1,500.00 and 1.500,00 (both separators) are read by their last separator.
 * - A single separator before exactly three digits is a thousands group only when it is the UI language's group
 *   separator (1,500 in English, 1.250 in German and Spanish, 1 500 in French) and the integer part has 1 to 3 digits.
 * - Non-zero decimals beyond `decimals` give null (trailing zeros are fine).
 */
export function parseAmount(text: string, language: Language, options: ParseAmountOptions = {}): string | null {
  const { decimals, thousands = true } = options
  let s = text.trim()
  if (!s) return null
  if (SPACES.test(s)) {
    // Spaces only group thousands: "1 500", "1 500,50".
    if (!thousands) return null
    const m = /^([1-9]\d{0,2}(?:[ \u00a0\u202f]\d{3})+)([.,]\d+)?$/.exec(s)
    if (!m) return null
    s = m[1].replace(/[ \u00a0\u202f]/g, '') + (m[2] ?? '')
  }
  if (!/^\d+(?:[.,]\d+)*$/.test(s)) return null

  let int: string
  let frac = ''
  const dots = s.split('.').length - 1
  const commas = s.split(',').length - 1
  if (dots > 0 && commas > 0) {
    if (!thousands) return null
    const decimalSep = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ','
    const groupSep = decimalSep === '.' ? ',' : '.'
    const at = s.lastIndexOf(decimalSep)
    const head = s.slice(0, at)
    if (head.includes(decimalSep) || !GROUPED(groupSep === '.' ? '\\.' : ',').test(head)) return null
    int = head.split(groupSep).join('')
    frac = s.slice(at + 1)
  } else if (dots + commas === 0) {
    int = s
  } else {
    const sep = dots > 0 ? '.' : ','
    const parts = s.split(sep)
    if (parts.length > 2) {
      // Repeated separator: only a well-formed thousands grouping.
      if (!thousands || !GROUPED(sep === '.' ? '\\.' : ',').test(s)) return null
      int = parts.join('')
    } else if (thousands && parts[1].length === 3 && /^[1-9]\d{0,2}$/.test(parts[0]) && GROUP_SEPARATOR[language] === sep) {
      int = parts.join('')
    } else {
      int = parts[0]
      frac = parts[1]
    }
  }
  if (decimals !== undefined && frac.length > decimals) {
    if (/[1-9]/.test(frac.slice(decimals))) return null
    frac = frac.slice(0, decimals)
  }
  return frac ? `${int}.${frac}` : int
}

/** Minor units of a typed amount, exact (no float rounding); null when invalid or with too many decimals. */
export function parseAmountMinor(text: string, language: Language, exponent: number): number | null {
  const normalized = parseAmount(text, language, { decimals: exponent })
  if (normalized === null) return null
  const [int, frac = ''] = normalized.split('.')
  return Number(int + frac.padEnd(exponent, '0'))
}

/** Why a typed amount is refused: 'decimals' when it is a plain number with more decimals than `exponent`, else 'invalid'. */
export function amountProblem(text: string, language: Language, exponent: number): 'decimals' | 'invalid' {
  return parseAmount(text, language) !== null && parseAmount(text, language, { decimals: exponent }) === null ? 'decimals' : 'invalid'
}
