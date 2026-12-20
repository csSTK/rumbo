// Bundled country basics for backpackers: plug types, mains voltage, emergency numbers, driving side,
// currency and tipping habit per ISO 3166-1 alpha-2 country. Static and curated, so it works offline and
// never leaves the device. Like backend/src/rumbo/pois/emission_stickers.py, every row carries its `as_of`
// date and a short `source` note, and the table is a starting point, not legal or safety advice.
//
// Sources (checked 2026-12-20; `UNVERIFIED` lists per row what no source covered):
// - plug letters and voltage: IEC "World Plugs" 2020 country entries, read from the per-country IEC citations in
//   the Wikipedia article "Mains electricity by country" (iec.ch refuses automated requests). Where IEC gives no
//   voltage or has no row, worldstandards.eu "Plug & voltage by country" (rows named in `WORLDSTANDARDS`)
//   decides; a field neither covers, or where the two disagree, keeps the earlier value and is listed in
//   `UNVERIFIED`.
// - emergency numbers: the UK FCDO travel advice "Emergency services in <country>" and its health section
//   (gov.uk content API). Every ambulance, fire, police or all-services number the FCDO gives is in the row under the
//   same kind, including local-format numbers and international ones (`+` form, shown with spaces). Numbers the
//   FCDO does not give stay only when the Wikipedia "List of emergency telephone numbers" (which cites embassies and
//   governments) lists them under the same kind and the FCDO has no entry for that kind: those kind:number pairs are
//   `WIKIPEDIA_ONLY`, count as unverified, and the card marks exactly those numbers (per number, `isUnconfirmedNumber`)
//   with a muted 'not confirmed' note, listing confirmed numbers of the same row first. Places the FCDO has no page
//   for (UK, Crown dependencies, US territories, Aland, Greenland) take an official government page instead when one
//   could be fetched: `OFFICIAL_EMERGENCY` holds its URL and the quoted sentence, the row's `source` names it and
//   its numbers are not marked. Where no source gives a number the row is empty and `NO_NUMBER` says why; the card
//   then shows 'No central emergency number published' instead of numbers. A kind can hold several numbers.
// - driving side: Wikipedia "Left- and right-hand traffic" (worldwide distribution by country) and, for Norfolk
//   Island, Cocos, Christmas Island, Tokelau, Svalbard and the French Southern Territories, the infobox of the
//   Wikipedia article of the territory.
// - currency: ISO 4217 list one published by SIX (2026-09-17).
// - tipping: common travel guides (a rounded rule of thumb), not checked against a published source; `as_of` and
//   `UNVERIFIED` do not cover it.
// Limits: one row per country, the dominant voltage when a country mixes two (Brazil 127/220 V is
// listed as 127 V), territories use their own row. The table is a starting point, not legal or safety advice.
//
// Coverage: every country code backend/src/rumbo/integrations/zone_countries.py can return, plus XK
// (Kosovo, from integrations/country.py); `countryBasics.test.ts` checks it by reading that file.

export type PlugLetter = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L' | 'M' | 'N' | 'O'
export type EmergencyKind = 'general' | 'police' | 'ambulance' | 'fire'
export type DrivingSide = 'left' | 'right'
export type Tipping = 'none' | 'round_up' | '5_10' | '10_15' | '15_20'

export interface EmergencyNumber {
  kind: EmergencyKind
  /** Digits with an optional leading + (international form): valid in a tel: link. */
  number: string
  /** Readable form with spaces, only for long or international numbers. */
  display?: string
}

export interface CountryBasics {
  plugs: PlugLetter[]
  /** Nominal mains voltage in volts. */
  voltage: number
  /** Empty when no published source gives an emergency number: the card then shows none. */
  emergency: EmergencyNumber[]
  driving: DrivingSide
  /** ISO 4217 currency code. */
  currency: string
  tipping: Tipping
  /** Date the row was last checked, YYYY-MM-DD. */
  as_of: string
  /** Short note on where the row comes from. */
  source: string
}

const AS_OF = '2026-12-20'
// Rows with an unverified field keep the date of the earlier, unchecked table.
const UNCHECKED_AS_OF = '2026-12-01'
const SOURCE = 'IEC World Plugs 2020, FCDO emergency services, ISO 4217 (SIX 2026-09-17), travel guides'

// Fields of a row that no published source covered (kept from the earlier table), per country code.
export const UNVERIFIED: Record<string, string> = {
  AQ: 'plugs, voltage, driving side, currency',
  AX: 'plugs, voltage, driving side',
  BE: 'emergency (Wikipedia only)',
  CA: 'driving side',
  CX: 'emergency (Wikipedia only)',
  CZ: 'emergency (Wikipedia only)',
  EH: 'driving side',
  ET: 'emergency (Wikipedia only)',
  FJ: 'emergency (Wikipedia only)',
  FO: 'emergency (Wikipedia only)',
  GH: 'emergency (Wikipedia only)',
  GQ: 'emergency (Wikipedia only)',
  GR: 'emergency (Wikipedia only)',
  GS: 'plugs, voltage, currency, emergency (Wikipedia only)',
  HR: 'emergency (Wikipedia only)',
  HU: 'emergency (Wikipedia only)',
  IM: 'emergency (Wikipedia only)',
  IN: 'emergency (Wikipedia only)',
  IO: 'plugs, voltage',
  LR: 'emergency (Wikipedia only), voltage',
  LS: 'emergency (Wikipedia only)',
  LY: 'emergency (Wikipedia only)',
  MC: 'emergency (Wikipedia only)',
  ME: 'emergency (Wikipedia only)',
  MH: 'emergency (Wikipedia only)',
  MK: 'emergency (Wikipedia only)',
  MO: 'voltage',
  MP: 'plugs, voltage, emergency (Wikipedia only)',
  NI: 'emergency (Wikipedia only)',
  PR: 'emergency (Wikipedia only)',
  PS: 'currency',
  RU: 'emergency (Wikipedia only)',
  SA: 'emergency (Wikipedia only)',
  SC: 'emergency (Wikipedia only)',
  SJ: 'plugs, voltage',
  SY: 'emergency (Wikipedia only)',
  TF: 'plugs, voltage',
  TK: 'emergency (Wikipedia only)',
  UM: 'plugs, voltage',
  VA: 'emergency (Wikipedia only)',
  WS: 'emergency (Wikipedia only)',
  XK: 'driving side, currency',
  ZW: 'emergency (Wikipedia only)',
}

// Emergency numbers of a row that only the Wikipedia list gives (kind:number, `_` stands for a space).
export const WIKIPEDIA_ONLY: Record<string, string> = {
  BE: 'p:101',
  CX: 'g:000',
  CZ: 'p:158 a:155 f:150',
  ET: 'f:939',
  FJ: 'p:917',
  FO: 'g:112',
  GH: 'a:193',
  GQ: 'f:115',
  GR: 'p:100 a:166 f:199',
  GS: 'g:999',
  HR: 'p:192 a:194 f:193',
  HU: 'p:107 a:104 f:105',
  IM: 'g:999',
  IN: 'p:100 f:101',
  LR: 'g:911',
  LS: 'p:123 a:121 f:122',
  LY: 'p:1515 a:193',
  MC: 'p:17',
  ME: 'p:122 a:124 f:123',
  MH: 'g:911',
  MK: 'g:112 f:193',
  MP: 'g:911',
  NI: 'p:118 a:128 f:115',
  PR: 'g:911',
  RU: 'p:102 a:103 f:101',
  SA: 'p:999 a:997 f:998',
  SC: 'a:151',
  SY: 'p:112 a:110 f:113',
  TK: 'p:+690_2116 a:+690_2112',
  VA: 'g:112',
  WS: 'p:995 a:996 f:994',
  ZW: 'p:995 a:994 f:993',
}

// Emergency numbers of a row confirmed by an official government page, fetched 2026-12-20 (quoted sentence in the
// note). These rows left `WIKIPEDIA_ONLY`; the FCDO has no travel advice page of its own for them.
export const OFFICIAL_EMERGENCY: Record<string, string> = {
  AS: 'https://www.dhs.gov/see-something-say-something/reporting/american-samoa ("If there is an emergency, call 911.")',
  AX: 'https://www.kokar.ax/noednummer-och-alarmsignaler?lang=en ("General emergency number 112 will also work.")',
  GB: 'https://www.gov.uk/guidance/get-urgent-help-and-report-a-crime-homes-for-ukraine ("call: 999", "112 is also a common emergency telephone number")',
  GG: 'https://www.gov.gg/article/120203/Emergencies ("dial 999 or 112 for any of the emergency services")',
  GL: 'https://travel.gc.ca/assistance/embassies-consulates/greenland ("Dial 112 for emergency assistance.")',
  GU: 'https://www.dhs.gov/see-something-say-something/reporting/guam ("If there is an emergency, call 911.")',
  JE: 'https://www.gov.je/LifeEvents/MovingToJersey/WhenYouArrive/pages/contactemergencyservices.aspx ("you should dial 999 or 112")',
  VI: 'https://www.dhs.gov/see-something-say-something/reporting/usvi ("If there is an emergency, call 911.")',
}

// Why a row has no emergency number.
export const NO_NUMBER: Record<string, string> = {
  AQ: 'no published number for Antarctica',
  CC: 'no published number found',
  GM: 'FCDO: no emergency number, only individual stations',
  GN: 'FCDO: no emergency services',
  KP: 'no FCDO section and Wikipedia lists local numbers only',
  NF: 'no published number found',
  PN: 'FCDO: no mobile network, only a doctor VoIP line',
  SJ: 'no published number found',
  SS: 'FCDO: no central emergency numbers',
  TF: 'no published number found',
  UM: 'no published number found',
}

// Rows whose voltage or plugs come from worldstandards.eu because IEC has no value.
const WORLDSTANDARDS: Record<string, string> = {
  AI: 'worldstandards.eu',
  AU: 'worldstandards.eu',
  BQ: 'worldstandards.eu',
  BY: 'worldstandards.eu',
  CC: 'worldstandards.eu',
  CO: 'worldstandards.eu',
  CX: 'worldstandards.eu',
  CY: 'worldstandards.eu',
  DO: 'worldstandards.eu',
  EH: 'worldstandards.eu',
  GF: 'worldstandards.eu',
  GU: 'worldstandards.eu',
  HN: 'worldstandards.eu',
  ID: 'worldstandards.eu',
  IM: 'worldstandards.eu',
  KZ: 'worldstandards.eu',
  LT: 'worldstandards.eu',
  MD: 'worldstandards.eu',
  MF: 'worldstandards.eu',
  MQ: 'worldstandards.eu',
  MY: 'worldstandards.eu',
  NF: 'worldstandards.eu',
  PA: 'worldstandards.eu',
  PF: 'worldstandards.eu',
  PH: 'worldstandards.eu',
  RE: 'worldstandards.eu',
  RU: 'worldstandards.eu',
  SB: 'worldstandards.eu',
  SH: 'worldstandards.eu',
  SX: 'worldstandards.eu',
  TH: 'worldstandards.eu',
  TK: 'worldstandards.eu',
  TL: 'worldstandards.eu',
  TR: 'worldstandards.eu',
  TV: 'worldstandards.eu',
  UA: 'worldstandards.eu',
  VA: 'worldstandards.eu',
  VG: 'worldstandards.eu',
  VI: 'worldstandards.eu',
  VU: 'worldstandards.eu',
  WF: 'worldstandards.eu',
  YT: 'worldstandards.eu',
}

const EMERGENCY_KINDS: Record<string, EmergencyKind> = { g: 'general', p: 'police', a: 'ambulance', f: 'fire' }
const TIPPING: Record<string, Tipping> = { n: 'none', r: 'round_up', s: '5_10', t: '10_15', f: '15_20' }

// code: [plug letters, volts, 'kind:number ...' (g general, p police, a ambulance, f fire), driving side
// (L/R), currency, tipping (n none, r round up, s 5-10 %, t 10-15 %, f 15-20 %)]
type Spec = [plugs: string, voltage: number, emergency: string, driving: 'L' | 'R', currency: string, tipping: string]

const SPECS: Record<string, Spec> = {
  AD: ['CF', 230, 'p:110 a:116 f:118', 'R', 'EUR', 'r'],
  AE: ['G', 230, 'p:999 a:998 f:997', 'R', 'AED', 's'],
  AF: ['CF', 220, 'p:119', 'R', 'AFN', 'r'],
  AG: ['AB', 230, 'g:999 g:911', 'L', 'XCD', 't'],
  AI: ['A', 110, 'g:911', 'L', 'XCD', 't'],
  AL: ['CF', 230, 'p:112 a:127 f:128', 'R', 'ALL', 'r'],
  AM: ['CF', 230, 'g:911', 'R', 'AMD', 's'],
  AO: ['C', 220, 'p:110 a:112 f:118', 'R', 'AOA', 's'],
  AQ: ['C', 230, '', 'R', 'USD', 'n'],
  AR: ['I', 220, 'p:911 p:101 a:107 a:911 f:100', 'R', 'ARS', 't'],
  AS: ['AB', 120, 'g:911', 'R', 'USD', 'r'],
  AT: ['CF', 230, 'g:112 p:133 a:144 f:122', 'R', 'EUR', 'r'],
  AU: ['I', 230, 'g:000', 'L', 'AUD', 'n'],
  AW: ['ABF', 127, 'p:100 a:911 f:911', 'R', 'AWG', 't'],
  AX: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  AZ: ['CF', 220, 'p:102 a:103 f:101', 'R', 'AZN', 's'],
  BA: ['CF', 230, 'p:122 a:124 f:123', 'R', 'BAM', 'r'],
  BB: ['AB', 115, 'p:211 a:511 f:311', 'L', 'BBD', 't'],
  BD: ['CDG', 220, 'g:999', 'L', 'BDT', 'r'],
  BE: ['CE', 230, 'g:112 p:101', 'R', 'EUR', 'r'],
  BF: ['CE', 220, 'p:17 a:18 f:18', 'R', 'XOF', 'r'],
  BG: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  BH: ['G', 230, 'g:999', 'R', 'BHD', 's'],
  BI: ['CE', 220, 'g:112', 'R', 'BIF', 'r'],
  BJ: ['CE', 220, 'p:117 a:118 f:118', 'R', 'XOF', 'r'],
  BL: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  BM: ['AB', 120, 'g:911', 'L', 'BMD', 'f'],
  BN: ['G', 240, 'p:993 a:991 f:995', 'L', 'BND', 'n'],
  BO: ['AC', 230, 'p:110 a:118 f:119', 'R', 'BOB', 's'],
  BQ: ['ABCF', 127, 'p:911 a:911 a:913 f:911 f:912', 'R', 'USD', 't'],
  BR: ['CN', 127, 'p:190 p:911 a:192 f:193', 'R', 'BRL', 's'],
  BS: ['AB', 120, 'g:911 g:919', 'L', 'BSD', 'f'],
  BT: ['CDFGM', 230, 'p:113 a:112 f:110', 'L', 'BTN', 'r'],
  BW: ['DGM', 230, 'p:999 a:997 f:998', 'L', 'BWP', 'r'],
  BY: ['CF', 230, 'p:102 a:103 f:101', 'R', 'BYN', 'r'],
  BZ: ['ABG', 110, 'g:911 g:90', 'R', 'BZD', 't'],
  CA: ['AB', 120, 'g:911', 'R', 'CAD', 'f'],
  CC: ['I', 230, '', 'L', 'AUD', 'n'],
  CD: ['CE', 220, 'p:112 f:118', 'R', 'CDF', 'r'],
  CF: ['CE', 220, 'g:117 a:610600 f:118', 'R', 'XAF', 'r'],
  CG: ['CE', 230, 'p:+242_06_665_4804', 'R', 'XAF', 'r'],
  CH: ['CJ', 230, 'g:112 p:117 a:144 f:118', 'R', 'CHF', 'r'],
  CI: ['CE', 230, 'p:110 p:111 p:170 a:185 f:180', 'R', 'XOF', 'r'],
  CK: ['I', 240, 'g:999', 'L', 'NZD', 'n'],
  CL: ['CL', 220, 'p:133 a:131 f:132', 'R', 'CLP', 's'],
  CM: ['CE', 220, 'p:117 a:112 f:119', 'R', 'XAF', 'r'],
  CN: ['AI', 220, 'p:110 a:120 f:119', 'R', 'CNY', 'n'],
  CO: ['AB', 110, 'p:123 a:123 f:119', 'R', 'COP', 's'],
  CR: ['AB', 120, 'g:911', 'R', 'CRC', 's'],
  CU: ['AB', 110, 'p:106 a:104 f:105', 'R', 'CUP', 's'],
  CV: ['CF', 220, 'p:132 a:130 f:131', 'R', 'CVE', 'r'],
  CW: ['AB', 127, 'p:911 a:912 f:911', 'R', 'XCG', 't'],
  CX: ['I', 230, 'g:000', 'L', 'AUD', 'n'],
  CY: ['G', 230, 'g:112', 'L', 'EUR', 'r'],
  CZ: ['CE', 230, 'g:112 p:158 a:155 f:150', 'R', 'CZK', 's'],
  DE: ['CF', 230, 'p:110 a:112 f:112', 'R', 'EUR', 'r'],
  DJ: ['CE', 220, 'p:17 a:21_35_09_62 a:21_35_27_12 f:18', 'R', 'DJF', 'r'],
  DK: ['CEFK', 230, 'g:112', 'R', 'DKK', 'n'],
  DM: ['DG', 230, 'g:999', 'L', 'XCD', 't'],
  DO: ['AB', 120, 'g:911', 'R', 'DOP', 't'],
  DZ: ['CF', 230, 'p:17 p:1548 a:1021 a:16 f:14', 'R', 'DZD', 's'],
  EC: ['AB', 120, 'g:911', 'R', 'USD', 's'],
  EE: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  EG: ['CF', 220, 'p:122 a:123 f:180', 'R', 'EGP', 't'],
  EH: ['CE', 230, 'g:150', 'R', 'MAD', 'r'],
  ER: ['CL', 230, 'p:113 a:122244 f:116', 'R', 'ERN', 'r'],
  ES: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  ET: ['CFL', 220, 'p:911 a:907 f:939', 'R', 'ETB', 'r'],
  FI: ['CF', 230, 'g:112', 'R', 'EUR', 'n'],
  FJ: ['I', 240, 'g:911 p:917 f:910', 'L', 'FJD', 'n'],
  FK: ['G', 240, 'g:999', 'L', 'FKP', 'r'],
  FM: ['AB', 120, 'g:911', 'R', 'USD', 'r'],
  FO: ['CEFK', 230, 'g:112', 'R', 'DKK', 'n'],
  FR: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  GA: ['C', 220, 'p:177 a:117 a:1300 a:0174 a:0880 a:011760873 a:1333 f:177', 'R', 'XAF', 'r'],
  GB: ['G', 230, 'g:999', 'L', 'GBP', 't'],
  GD: ['G', 230, 'p:911 a:434 a:724 a:774 f:911', 'L', 'XCD', 't'],
  GE: ['CF', 220, 'g:112', 'R', 'GEL', 's'],
  GF: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  GG: ['G', 230, 'g:999 g:112', 'L', 'GBP', 't'],
  GH: ['DG', 230, 'g:999 g:112 p:192 a:193', 'R', 'GHS', 's'],
  GI: ['CG', 240, 'g:999', 'R', 'GIP', 'r'],
  GL: ['CEFK', 230, 'g:112', 'R', 'DKK', 'n'],
  GM: ['G', 230, '', 'R', 'GMD', 'r'],
  GN: ['CFK', 220, '', 'R', 'GNF', 'r'],
  GP: ['CE', 230, 'g:112 p:17 a:15 a:18 f:18', 'R', 'EUR', 'r'],
  GQ: ['CE', 220, 'p:666_404040 p:666_303030 a:3101 f:115', 'R', 'XAF', 'r'],
  GR: ['CF', 230, 'g:112 p:100 a:166 f:199', 'R', 'EUR', 'r'],
  GS: ['G', 230, 'g:999', 'L', 'GBP', 'n'],
  GT: ['AB', 120, 'p:110 a:122 a:123 f:122 f:123', 'R', 'GTQ', 't'],
  GU: ['AB', 110, 'g:911', 'R', 'USD', 'f'],
  GW: ['C', 220, 'p:117 a:1313 f:1313', 'R', 'XOF', 'r'],
  GY: ['ABDG', 240, 'p:911 a:913 f:912', 'L', 'GYD', 't'],
  HK: ['DG', 220, 'g:999', 'L', 'HKD', 's'],
  HN: ['AB', 120, 'g:911', 'R', 'HNL', 't'],
  HR: ['CF', 230, 'g:112 p:192 a:194 f:193', 'R', 'EUR', 'r'],
  HT: ['AB', 110, 'p:122 a:116 f:115', 'R', 'HTG', 't'],
  HU: ['CF', 230, 'g:112 p:107 a:104 f:105', 'R', 'HUF', 't'],
  ID: ['CF', 230, 'p:110 a:118 f:112', 'L', 'IDR', 'r'],
  IE: ['G', 230, 'g:112 g:999', 'L', 'EUR', 's'],
  IL: ['H', 230, 'p:100 a:101 f:102', 'R', 'ILS', 't'],
  IM: ['G', 230, 'g:999', 'L', 'GBP', 't'],
  IN: ['CDM', 230, 'g:112 p:100 f:101', 'L', 'INR', 's'],
  IO: ['G', 230, 'p:+246_370_29_38', 'R', 'USD', 'n'],
  IQ: ['CDG', 230, 'p:911 a:122 f:115', 'R', 'IQD', 'r'],
  IR: ['CF', 220, 'p:110 a:115 f:125', 'R', 'IRR', 'r'],
  IS: ['CF', 230, 'g:112', 'R', 'ISK', 'n'],
  IT: ['CFL', 230, 'p:112 a:118 f:115', 'R', 'EUR', 'r'],
  JE: ['G', 230, 'g:999 g:112', 'L', 'GBP', 't'],
  JM: ['AB', 110, 'p:119 a:110 f:110', 'L', 'JMD', 't'],
  JO: ['BCDFGJ', 230, 'g:911', 'R', 'JOD', 's'],
  JP: ['AB', 100, 'p:110 a:119 f:119', 'L', 'JPY', 'n'],
  KE: ['G', 240, 'g:999', 'L', 'KES', 's'],
  KG: ['CF', 220, 'g:112 p:102 a:103 f:101', 'R', 'KGS', 's'],
  KH: ['ACG', 230, 'p:117 a:119 f:118', 'R', 'KHR', 'r'],
  KI: ['I', 240, 'g:999 p:992 a:994 f:993', 'L', 'AUD', 'n'],
  KM: ['CE', 220, 'p:117 f:113 f:114', 'R', 'KMF', 'r'],
  KN: ['ABDG', 230, 'p:911 a:911 f:333', 'L', 'XCD', 't'],
  KP: ['CF', 220, '', 'R', 'KPW', 'n'],
  KR: ['CF', 220, 'p:112 a:119 f:119', 'R', 'KRW', 'n'],
  KW: ['CG', 240, 'g:112', 'R', 'KWD', 's'],
  KY: ['AB', 120, 'g:911', 'L', 'KYD', 'f'],
  KZ: ['CF', 230, 'g:112 p:102 a:103 f:101', 'R', 'KZT', 's'],
  LA: ['ABCEF', 230, 'p:1191 a:1195 a:030_525_7239 f:1190', 'R', 'LAK', 'r'],
  LB: ['ABCDG', 220, 'p:112 a:140 f:175', 'R', 'LBP', 't'],
  LC: ['G', 240, 'g:911', 'L', 'XCD', 't'],
  LI: ['CJ', 230, 'p:117 a:144 a:112 f:118', 'R', 'CHF', 'r'],
  LK: ['DGM', 230, 'p:118 p:119 a:011_2691111 a:1990 f:111', 'L', 'LKR', 's'],
  LR: ['AB', 120, 'g:911 p:+231_770_800_911', 'R', 'LRD', 's'],
  LS: ['M', 220, 'g:112 p:123 a:121 f:122', 'L', 'LSL', 'r'],
  LT: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  LU: ['CF', 230, 'p:113 a:112 f:112', 'R', 'EUR', 'r'],
  LV: ['CF', 230, 'p:110 a:113 f:112', 'R', 'EUR', 'r'],
  LY: ['CFL', 230, 'g:1415 p:1515 a:193', 'R', 'LYD', 'r'],
  MA: ['CE', 220, 'p:190 a:150 f:150', 'R', 'MAD', 's'],
  MC: ['CE', 230, 'g:112 g:18 p:17', 'R', 'EUR', 'r'],
  MD: ['CF', 230, 'g:112', 'R', 'MDL', 's'],
  ME: ['CF', 230, 'g:112 p:122 a:124 f:123', 'R', 'EUR', 'r'],
  MF: ['C', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  MG: ['CE', 220, 'p:17 p:117 p:19 p:119 a:17 a:117 f:18 f:118', 'R', 'MGA', 's'],
  MH: ['AB', 120, 'g:911 p:625_8666 a:625_4142', 'R', 'USD', 'n'],
  MK: ['CF', 230, 'g:112 p:192 a:194 f:193', 'R', 'MKD', 'r'],
  ML: ['CE', 230, 'p:17 a:15 f:18', 'R', 'XOF', 'r'],
  MM: ['CDFG', 230, 'p:199 a:192 f:191', 'R', 'MMK', 'r'],
  MN: ['CE', 220, 'p:102 a:103 f:101', 'R', 'MNT', 'r'],
  MO: ['DGM', 220, 'g:999', 'L', 'MOP', 'r'],
  MP: ['AB', 120, 'g:911', 'R', 'USD', 'f'],
  MQ: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  MR: ['C', 220, 'p:117 a:101 f:118', 'R', 'MRU', 'r'],
  MS: ['AB', 230, 'g:911 g:999', 'L', 'XCD', 't'],
  MT: ['G', 230, 'g:112', 'L', 'EUR', 'r'],
  MU: ['CG', 230, 'p:999 p:112 a:999 a:114 f:999 f:115', 'L', 'MUR', 'r'],
  MV: ['DG', 230, 'p:119 a:102 f:118', 'L', 'MVR', 'r'],
  MW: ['G', 230, 'p:990 p:997 a:998 f:999', 'L', 'MWK', 'r'],
  MX: ['AB', 127, 'g:911', 'R', 'MXN', 't'],
  MY: ['CGM', 240, 'p:999 a:999 a:112 f:994', 'L', 'MYR', 'n'],
  MZ: ['CFM', 220, 'g:112 a:848888 a:823388 f:198', 'L', 'MZN', 's'],
  NA: ['DM', 220, 'g:10111 g:999 g:112', 'L', 'NAD', 't'],
  NC: ['CF', 220, 'p:17 a:15 a:17 a:256767 f:18', 'R', 'XPF', 'n'],
  NE: ['ABCDEF', 220, 'p:17 a:15 f:18', 'R', 'XOF', 'r'],
  NF: ['I', 230, '', 'L', 'AUD', 'n'],
  NG: ['DG', 230, 'g:112', 'R', 'NGN', 's'],
  NI: ['AB', 120, 'g:911 p:118 a:128 f:115', 'R', 'NIO', 't'],
  NL: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  NO: ['CF', 230, 'p:112 a:113 f:110', 'R', 'NOK', 'r'],
  NP: ['CDM', 230, 'p:100 a:102 f:101', 'L', 'NPR', 's'],
  NR: ['I', 240, 'p:110 a:111 f:112', 'L', 'AUD', 'n'],
  NU: ['I', 230, 'g:999', 'L', 'NZD', 'n'],
  NZ: ['I', 230, 'g:111', 'L', 'NZD', 'n'],
  OM: ['G', 240, 'g:9999', 'R', 'OMR', 's'],
  PA: ['AB', 120, 'g:911 p:104 a:103 f:103', 'R', 'PAB', 's'],
  PE: ['ABC', 220, 'p:105 a:106 f:116', 'R', 'PEN', 's'],
  PF: ['CE', 230, 'p:17 a:15 f:18', 'R', 'XPF', 'n'],
  PG: ['I', 240, 'p:112 a:111 f:110', 'L', 'PGK', 'r'],
  PH: ['ABC', 230, 'g:911', 'R', 'PHP', 's'],
  PK: ['CDGM', 230, 'p:15 a:1122 f:1122', 'L', 'PKR', 'r'],
  PL: ['CE', 230, 'p:997 a:999 f:998', 'R', 'PLN', 't'],
  PM: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  PN: ['I', 230, '', 'L', 'NZD', 'n'],
  PR: ['AB', 120, 'g:911', 'R', 'USD', 'f'],
  PS: ['CH', 230, 'p:100 a:101 f:102', 'R', 'ILS', 'r'],
  PT: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  PW: ['AB', 120, 'g:911', 'R', 'USD', 'r'],
  PY: ['C', 220, 'p:911 a:141 f:132', 'R', 'PYG', 's'],
  QA: ['DG', 240, 'g:999', 'R', 'QAR', 's'],
  RE: ['E', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  RO: ['CF', 230, 'g:112', 'R', 'RON', 's'],
  RS: ['CF', 230, 'g:112 p:192 a:194 f:193', 'R', 'RSD', 's'],
  RU: ['CF', 230, 'g:112 p:102 a:103 f:101', 'R', 'RUB', 's'],
  RW: ['C', 230, 'p:112 a:112 f:111', 'R', 'RWF', 'r'],
  SA: ['G', 230, 'g:911 g:112 p:999 a:997 f:998', 'R', 'SAR', 'r'],
  SB: ['I', 230, 'p:999 a:111 f:988', 'L', 'SBD', 'r'],
  SC: ['G', 240, 'g:999 a:151', 'L', 'SCR', 'r'],
  SD: ['CD', 230, 'g:999', 'R', 'SDG', 'r'],
  SE: ['CF', 230, 'g:112', 'R', 'SEK', 'r'],
  SG: ['CGM', 230, 'p:999 a:995 f:995', 'L', 'SGD', 'n'],
  SH: ['G', 230, 'g:999 p:5111 a:5000', 'L', 'SHP', 'n'],
  SI: ['CF', 230, 'p:113 a:112 f:112', 'R', 'EUR', 'r'],
  SJ: ['CF', 230, '', 'R', 'NOK', 'r'],
  SK: ['CE', 230, 'p:158 a:155 f:150', 'R', 'EUR', 'r'],
  SL: ['DG', 230, 'g:117', 'R', 'SLE', 'r'],
  SM: ['CFL', 230, 'p:112 p:113 a:118 f:115', 'R', 'EUR', 'r'],
  SN: ['CDEK', 230, 'p:17 a:15 f:18', 'R', 'XOF', 'r'],
  SO: ['C', 220, 'p:888 a:999 f:555', 'R', 'SOS', 'r'],
  SR: ['CF', 127, 'g:115 a:113 f:110', 'L', 'SRD', 's'],
  SS: ['CDG', 230, '', 'R', 'SSP', 'r'],
  ST: ['CF', 220, 'p:113 p:222_22_22 a:222_22_22 f:112', 'R', 'STN', 'r'],
  SV: ['AB', 115, 'g:911', 'R', 'USD', 't'],
  SX: ['AB', 110, 'p:911 a:911 f:919', 'R', 'XCG', 't'],
  SY: ['CEL', 220, 'p:112 a:110 f:113', 'R', 'SYP', 'r'],
  SZ: ['M', 230, 'p:999 a:977 a:933 f:933', 'L', 'SZL', 's'],
  TC: ['AB', 120, 'g:911', 'L', 'USD', 'f'],
  TD: ['CDEF', 220, 'p:2020 p:117 a:112 a:18 f:112 f:18', 'R', 'XAF', 'r'],
  TF: ['CE', 230, '', 'R', 'EUR', 'n'],
  TG: ['C', 220, 'p:117 p:177 a:8200 f:118', 'R', 'XOF', 'r'],
  TH: ['ABCO', 230, 'g:191 a:1669 f:199', 'L', 'THB', 'r'],
  TJ: ['CFI', 220, 'p:02 p:102 a:03 a:103 f:01 f:101', 'R', 'TJS', 'r'],
  TK: ['I', 230, 'p:+690_2116 a:+690_2112', 'L', 'NZD', 'n'],
  TL: ['CEFI', 230, 'p:112 p:+670_331_1380 a:110 a:+670_331_1044 a:+670_723_3212 f:115 f:+670_331_0340', 'L', 'USD', 'r'],
  TM: ['BCF', 220, 'p:02 p:002 a:03 a:003 f:01 f:001', 'R', 'TMT', 'r'],
  TN: ['CE', 230, 'p:197 p:193 a:190 f:198', 'R', 'TND', 's'],
  TO: ['I', 240, 'g:911 p:922 a:933 f:999', 'L', 'TOP', 'n'],
  TR: ['CF', 230, 'g:112', 'R', 'TRY', 's'],
  TT: ['AB', 115, 'p:999 a:811 f:990', 'L', 'TTD', 't'],
  TV: ['I', 230, 'p:911 a:999 a:911 f:000', 'L', 'AUD', 'n'],
  TW: ['AB', 110, 'p:110 a:119 f:119', 'R', 'TWD', 'n'],
  TZ: ['DG', 230, 'g:112', 'L', 'TZS', 's'],
  UA: ['CF', 230, 'p:102 a:103 f:101', 'R', 'UAH', 's'],
  UG: ['G', 240, 'g:999', 'L', 'UGX', 'r'],
  UM: ['AB', 120, '', 'R', 'USD', 'n'],
  US: ['AB', 120, 'g:911', 'R', 'USD', 'f'],
  UY: ['CFL', 230, 'g:911', 'R', 'UYU', 't'],
  UZ: ['C', 220, 'g:112 p:102 a:103 f:101', 'R', 'UZS', 's'],
  VA: ['CFL', 230, 'g:112', 'R', 'EUR', 'r'],
  VC: ['AG', 230, 'g:911 g:999 p:457_1211', 'L', 'XCD', 't'],
  VE: ['AB', 120, 'g:911', 'R', 'VES', 's'],
  VG: ['AB', 110, 'g:911 p:311', 'L', 'USD', 'f'],
  VI: ['AB', 110, 'g:911', 'L', 'USD', 'f'],
  VN: ['ACF', 220, 'p:113 a:115 f:114', 'R', 'VND', 'r'],
  VU: ['I', 230, 'p:111 p:22222 a:115 f:113', 'R', 'VUV', 'n'],
  WF: ['CE', 230, 'g:112 g:721772 p:17 a:15 f:18', 'R', 'XPF', 'n'],
  WS: ['I', 230, 'g:911 p:995 a:996 f:994', 'L', 'WST', 'n'],
  XK: ['CF', 230, 'g:112 p:192 a:194 f:193', 'R', 'EUR', 'r'],
  YE: ['ADG', 230, 'p:199 p:194 a:191 f:191', 'R', 'YER', 'r'],
  YT: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  ZA: ['CMN', 230, 'g:112 p:10111 a:10177 f:10177', 'L', 'ZAR', 't'],
  ZM: ['CDG', 230, 'p:991 a:992 f:993', 'L', 'ZMW', 'r'],
  ZW: ['DG', 220, 'g:112 g:114 g:0800_3222_911 p:995 a:994 f:993', 'L', 'ZWG', 'r'],
}

function emergencyEntries(emergency: string): EmergencyNumber[] {
  return emergency
    .split(' ')
    .filter(Boolean)
    .map((entry) => {
      const [kind, raw] = entry.split(':')
      const number = raw.replaceAll('_', '')
      return raw.includes('_')
        ? { kind: EMERGENCY_KINDS[kind], number, display: raw.replaceAll('_', ' ') }
        : { kind: EMERGENCY_KINDS[kind], number }
    })
}

function sourceNote(code: string): string {
  const parts = [SOURCE]
  if (Object.hasOwn(WORLDSTANDARDS, code)) parts.push('voltage/plugs: worldstandards.eu')
  if (Object.hasOwn(WIKIPEDIA_ONLY, code)) {
    parts.push(`emergency numbers from Wikipedia only (${WIKIPEDIA_ONLY[code].replaceAll('_', ' ')})`)
  }
  if (Object.hasOwn(OFFICIAL_EMERGENCY, code)) parts.push(`emergency numbers confirmed by ${OFFICIAL_EMERGENCY[code]}`)
  if (Object.hasOwn(NO_NUMBER, code)) parts.push(`no emergency number shown: ${NO_NUMBER[code]}`)
  if (Object.hasOwn(UNVERIFIED, code)) parts.push(`not verified: ${UNVERIFIED[code]}`)
  return parts.join('; ')
}

function expand(code: string, [plugs, voltage, emergency, driving, currency, tipping]: Spec): CountryBasics {
  return {
    plugs: plugs.split('') as PlugLetter[],
    voltage,
    emergency: emergencyEntries(emergency),
    driving: driving === 'L' ? 'left' : 'right',
    currency,
    tipping: TIPPING[tipping],
    as_of: Object.hasOwn(UNVERIFIED, code) ? UNCHECKED_AS_OF : AS_OF,
    source: sourceNote(code),
  }
}

export const COUNTRY_BASICS: Readonly<Record<string, CountryBasics>> = Object.freeze(
  Object.fromEntries(Object.entries(SPECS).map(([code, spec]) => [code, expand(code, spec)])),
)

/** True when this number of the row comes from the Wikipedia list only (no official source confirmed it). */
export function isUnconfirmedNumber(code: string | null | undefined, e: EmergencyNumber): boolean {
  if (!code) return false
  const key = code.trim().toUpperCase()
  if (!Object.hasOwn(WIKIPEDIA_ONLY, key)) return false
  return WIKIPEDIA_ONLY[key]
    .split(' ')
    .filter(Boolean)
    .some((entry) => {
      const [kind, raw] = entry.split(':')
      return EMERGENCY_KINDS[kind] === e.kind && raw.replaceAll('_', '') === e.number
    })
}

/** The basics row of an ISO alpha-2 country, or null for unknown, empty and 'ZZ' codes. */
export function countryBasics(code: string | null | undefined): CountryBasics | null {
  if (!code) return null
  const key = code.trim().toUpperCase()
  if (key === 'ZZ') return null
  return Object.hasOwn(COUNTRY_BASICS, key) ? COUNTRY_BASICS[key] : null
}
