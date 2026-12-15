// Official travel advice per country: the UK Foreign Office (English UI) and the German Auswaertiges Amt
// (German UI). Plain links, no tracking parameters. Slugs are curated for the usual backpacker and city-trip
// destinations ([gov.uk slug, auswaertiges-amt slug without '-node']); a country without a row links to the
// index page of its source, so the link never goes to a made-up address.

import type { Language } from '../../shared/i18n'

const UK_BASE = 'https://www.gov.uk/foreign-travel-advice'
const DE_BASE = 'https://www.auswaertiges-amt.de/de/service/laender'

const SLUGS: Readonly<Record<string, readonly [uk: string | null, de: string | null]>> = {
  AL: ['albania', 'albanien'],
  AM: ['armenia', 'armenien'],
  AR: ['argentina', 'argentinien'],
  AT: ['austria', 'oesterreich'],
  AU: ['australia', 'australien'],
  BA: ['bosnia-and-herzegovina', 'bosnienundherzegowina'],
  BE: ['belgium', 'belgien'],
  BG: ['bulgaria', 'bulgarien'],
  BO: ['bolivia', 'bolivien'],
  BR: ['brazil', 'brasilien'],
  CA: ['canada', 'kanada'],
  CH: ['switzerland', 'schweiz'],
  CI: ['cote-d-ivoire', 'cotedivoire'],
  CL: ['chile', 'chile'],
  CN: ['china', 'china'],
  CO: ['colombia', 'kolumbien'],
  CR: ['costa-rica', 'costarica'],
  CZ: ['czech-republic', 'tschechien'],
  DE: ['germany', null],
  DK: ['denmark', 'daenemark'],
  EC: ['ecuador', 'ecuador'],
  EG: ['egypt', 'aegypten'],
  ES: ['spain', 'spanien'],
  FI: ['finland', 'finnland'],
  FR: ['france', 'frankreich'],
  GB: [null, 'vereinigteskoenigreich'],
  GE: ['georgia', 'georgien'],
  GR: ['greece', 'griechenland'],
  GT: ['guatemala', 'guatemala'],
  HR: ['croatia', 'kroatien'],
  HU: ['hungary', 'ungarn'],
  ID: ['indonesia', 'indonesien'],
  IE: ['ireland', 'irland'],
  IL: ['israel', 'israel'],
  IN: ['india', 'indien'],
  IS: ['iceland', 'island'],
  IT: ['italy', 'italien'],
  JO: ['jordan', 'jordanien'],
  JP: ['japan', 'japan'],
  KE: ['kenya', 'kenia'],
  KG: ['kyrgyzstan', 'kirgisistan'],
  KH: ['cambodia', 'kambodscha'],
  KR: ['south-korea', 'suedkorea'],
  KZ: ['kazakhstan', 'kasachstan'],
  LA: ['laos', 'laos'],
  LK: ['sri-lanka', 'srilanka'],
  MA: ['morocco', 'marokko'],
  ME: ['montenegro', 'montenegro'],
  MK: ['north-macedonia', 'nordmazedonien'],
  MM: ['burma', 'myanmar'],
  MN: ['mongolia', 'mongolei'],
  MX: ['mexico', 'mexiko'],
  MY: ['malaysia', 'malaysia'],
  NA: ['namibia', 'namibia'],
  NL: ['netherlands', 'niederlande'],
  NO: ['norway', 'norwegen'],
  NP: ['nepal', 'nepal'],
  NZ: ['new-zealand', 'neuseeland'],
  PE: ['peru', 'peru'],
  PH: ['philippines', 'philippinen'],
  PL: ['poland', 'polen'],
  PT: ['portugal', 'portugal'],
  RO: ['romania', 'rumaenien'],
  RS: ['serbia', 'serbien'],
  SE: ['sweden', 'schweden'],
  SG: ['singapore', 'singapur'],
  SI: ['slovenia', 'slowenien'],
  TH: ['thailand', 'thailand'],
  TR: ['turkey', 'tuerkei'],
  TW: ['taiwan', 'taiwan'],
  TZ: ['tanzania', 'tansania'],
  US: ['usa', 'usa'],
  UZ: ['uzbekistan', 'usbekistan'],
  VN: ['vietnam', 'vietnam'],
  ZA: ['south-africa', 'suedafrika'],
  AE: ['united-arab-emirates', 'vereinigtearabischeemirate'],
}

/** Which official travel advice each UI language links to: the German Foreign Office for German, gov.uk otherwise. */
const ADVICE_SOURCE: Record<Language, 'auswaertiges-amt' | 'gov-uk'> = {
  en: 'gov-uk',
  de: 'auswaertiges-amt',
  es: 'gov-uk',
  fr: 'gov-uk',
}

/** The official travel advice page of a country for the UI language; the source's index page without a known slug. */
export function adviceUrl(code: string, language: string): string {
  const row = Object.hasOwn(SLUGS, code.trim().toUpperCase()) ? SLUGS[code.trim().toUpperCase()] : null
  const source = Object.hasOwn(ADVICE_SOURCE, language) ? ADVICE_SOURCE[language as Language] : 'gov-uk'
  if (source === 'auswaertiges-amt') return row?.[1] ? `${DE_BASE}/${row[1]}-node` : DE_BASE
  return row?.[0] ? `${UK_BASE}/${row[0]}` : UK_BASE
}
