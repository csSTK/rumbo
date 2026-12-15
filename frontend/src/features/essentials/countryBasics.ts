// Bundled country basics for backpackers: plug types, mains voltage, emergency numbers, driving side,
// currency and tipping habit per ISO 3166-1 alpha-2 country. Static and curated, so it works offline and
// never leaves the device. Like backend/src/rumbo/pois/emission_stickers.py, every row carries its `as_of`
// date and a short `source` note, and the table is a starting point, not legal or safety advice.
//
// Sources (checked 2026-12-01): IEC "World Plugs" (plug types and voltage by country), national
// emergency numbers from the ITU country list and each government's public pages (cross-checked with
// Wikipedia "List of emergency telephone numbers"), driving side from the "Left- and right-hand traffic"
// list, ISO 4217 currency codes, and tipping customs from common travel guides (a rounded rule of thumb).
// Limits: one row per country, the dominant voltage when a country mixes two (Brazil 127/220 V is
// listed as 127 V), territories use their own row. Where no dedicated number is known (Antarctica,
// Somalia, South Sudan, Sao Tome, Pitcairn, French Southern Territories) the row lists the GSM
// emergency number 112, which most mobile networks route to local services.
//
// Coverage: every country code backend/src/rumbo/integrations/zone_countries.py can return, plus XK
// (Kosovo, from integrations/country.py); `countryBasics.test.ts` checks it by reading that file.

export type PlugLetter = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L' | 'M' | 'N' | 'O'
export type EmergencyKind = 'general' | 'police' | 'ambulance' | 'fire'
export type DrivingSide = 'left' | 'right'
export type Tipping = 'none' | 'round_up' | '5_10' | '10_15' | '15_20'

export interface EmergencyNumber {
  kind: EmergencyKind
  number: string
}

export interface CountryBasics {
  plugs: PlugLetter[]
  /** Nominal mains voltage in volts. */
  voltage: number
  /** At least one entry. */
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

const AS_OF = '2026-12-01'
const SOURCE = 'IEC World Plugs, ITU emergency numbers, ISO 4217, travel guides'

const EMERGENCY_KINDS: Record<string, EmergencyKind> = { g: 'general', p: 'police', a: 'ambulance', f: 'fire' }
const TIPPING: Record<string, Tipping> = { n: 'none', r: 'round_up', s: '5_10', t: '10_15', f: '15_20' }

// code: [plug letters, volts, 'kind:number ...' (g general, p police, a ambulance, f fire), driving side
// (L/R), currency, tipping (n none, r round up, s 5-10 %, t 10-15 %, f 15-20 %)]
type Spec = [plugs: string, voltage: number, emergency: string, driving: 'L' | 'R', currency: string, tipping: string]

const SPECS: Record<string, Spec> = {
  AD: ['CF', 230, 'g:112 p:110 a:118 f:118', 'R', 'EUR', 'r'],
  AE: ['CDG', 230, 'p:999 a:998 f:997', 'R', 'AED', 's'],
  AF: ['CDF', 220, 'p:119', 'R', 'AFN', 'r'],
  AG: ['AB', 230, 'g:911', 'L', 'XCD', 't'],
  AI: ['AB', 110, 'g:911', 'L', 'XCD', 't'],
  AL: ['CF', 230, 'p:129 a:127 f:128', 'R', 'ALL', 'r'],
  AM: ['CF', 230, 'g:112', 'R', 'AMD', 's'],
  AO: ['C', 220, 'g:112 p:113', 'R', 'AOA', 's'],
  AQ: ['C', 230, 'g:112', 'R', 'USD', 'n'],
  AR: ['CI', 220, 'g:911 p:101 a:107 f:100', 'R', 'ARS', 't'],
  AS: ['AB', 120, 'g:911', 'R', 'USD', 'r'],
  AT: ['CF', 230, 'g:112 p:133 a:144 f:122', 'R', 'EUR', 'r'],
  AU: ['I', 230, 'g:000', 'L', 'AUD', 'n'],
  AW: ['AF', 127, 'g:911', 'R', 'AWG', 't'],
  AX: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  AZ: ['CF', 220, 'g:112 p:102 a:103 f:101', 'R', 'AZN', 's'],
  BA: ['CF', 230, 'g:112 p:122 a:124 f:123', 'R', 'BAM', 'r'],
  BB: ['AB', 115, 'p:211 a:511 f:311', 'L', 'BBD', 't'],
  BD: ['CDGKL', 220, 'g:999', 'L', 'BDT', 'r'],
  BE: ['EF', 230, 'g:112 p:101 a:100 f:100', 'R', 'EUR', 'r'],
  BF: ['CEF', 220, 'p:17 f:18', 'R', 'XOF', 'r'],
  BG: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  BH: ['G', 230, 'g:999', 'R', 'BHD', 's'],
  BI: ['CE', 220, 'g:112', 'R', 'BIF', 'r'],
  BJ: ['CE', 220, 'p:117 f:118', 'R', 'XOF', 'r'],
  BL: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  BM: ['AB', 120, 'g:911', 'L', 'BMD', 'f'],
  BN: ['G', 240, 'g:991 p:993 f:995', 'L', 'BND', 'n'],
  BO: ['ACI', 230, 'p:110 a:118 f:119', 'R', 'BOB', 's'],
  BQ: ['ABF', 127, 'g:911', 'R', 'USD', 't'],
  BR: ['CN', 127, 'p:190 a:192 f:193', 'R', 'BRL', 's'],
  BS: ['AB', 120, 'g:919', 'L', 'BSD', 'f'],
  BT: ['DFG', 230, 'g:112 p:113 f:110', 'L', 'BTN', 'r'],
  BW: ['DGM', 230, 'p:999 a:997 f:998', 'L', 'BWP', 'r'],
  BY: ['CF', 230, 'g:112 p:102 a:103 f:101', 'R', 'BYN', 'r'],
  BZ: ['ABG', 110, 'g:911', 'R', 'BZD', 't'],
  CA: ['AB', 120, 'g:911', 'R', 'CAD', 'f'],
  CC: ['I', 230, 'g:000', 'L', 'AUD', 'n'],
  CD: ['CDE', 220, 'g:112', 'R', 'CDF', 'r'],
  CF: ['CE', 220, 'p:117 f:118', 'R', 'XAF', 'r'],
  CG: ['CE', 230, 'p:117 f:118', 'R', 'XAF', 'r'],
  CH: ['CJ', 230, 'g:112 p:117 a:144 f:118', 'R', 'CHF', 'r'],
  CI: ['CE', 230, 'p:110 a:185 f:180', 'R', 'XOF', 'r'],
  CK: ['I', 240, 'p:999 a:998', 'L', 'NZD', 'n'],
  CL: ['CL', 220, 'g:133 p:133 a:131 f:132', 'R', 'CLP', 's'],
  CM: ['CE', 220, 'p:117 a:119 f:118', 'R', 'XAF', 'r'],
  CN: ['ACI', 220, 'p:110 a:120 f:119', 'R', 'CNY', 'n'],
  CO: ['AB', 110, 'g:123', 'R', 'COP', 's'],
  CR: ['AB', 120, 'g:911', 'R', 'CRC', 's'],
  CU: ['ABCL', 110, 'p:106 a:104 f:105', 'R', 'CUP', 's'],
  CV: ['CF', 230, 'g:112', 'R', 'CVE', 'r'],
  CW: ['AB', 127, 'g:911', 'R', 'XCG', 't'],
  CX: ['I', 230, 'g:000', 'L', 'AUD', 'n'],
  CY: ['G', 240, 'g:112', 'L', 'EUR', 'r'],
  CZ: ['CE', 230, 'g:112 p:158 a:155 f:150', 'R', 'CZK', 's'],
  DE: ['CF', 230, 'g:112 p:110', 'R', 'EUR', 'r'],
  DJ: ['CE', 220, 'p:17 a:351 f:18', 'R', 'DJF', 'r'],
  DK: ['CEFK', 230, 'g:112', 'R', 'DKK', 'n'],
  DM: ['DG', 230, 'g:999', 'L', 'XCD', 't'],
  DO: ['AB', 120, 'g:911', 'R', 'DOP', 't'],
  DZ: ['CF', 230, 'p:17 a:14 f:14', 'R', 'DZD', 's'],
  EC: ['AB', 120, 'g:911', 'R', 'USD', 's'],
  EE: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  EG: ['CF', 220, 'p:122 a:123 f:180', 'R', 'EGP', 't'],
  EH: ['CE', 220, 'p:19 a:15 f:15', 'R', 'MAD', 'r'],
  ER: ['CL', 230, 'g:127', 'R', 'ERN', 'r'],
  ES: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  ET: ['CEFL', 220, 'p:991 a:907 f:939', 'R', 'ETB', 'r'],
  FI: ['CF', 230, 'g:112', 'R', 'EUR', 'n'],
  FJ: ['I', 240, 'g:911 p:917', 'L', 'FJD', 'n'],
  FK: ['G', 240, 'g:999', 'L', 'FKP', 'r'],
  FM: ['AB', 120, 'g:911', 'R', 'USD', 'r'],
  FO: ['CF', 230, 'g:112', 'R', 'DKK', 'n'],
  FR: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  GA: ['C', 220, 'p:1730 f:18', 'R', 'XAF', 'r'],
  GB: ['G', 230, 'g:999', 'L', 'GBP', 't'],
  GD: ['G', 230, 'g:911', 'L', 'XCD', 't'],
  GE: ['CF', 220, 'g:112', 'R', 'GEL', 's'],
  GF: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  GG: ['G', 230, 'g:999', 'L', 'GBP', 't'],
  GH: ['DGM', 230, 'g:112 p:191 a:193 f:192', 'R', 'GHS', 's'],
  GI: ['G', 230, 'g:112', 'R', 'GIP', 'r'],
  GL: ['CF', 230, 'g:112', 'R', 'DKK', 'n'],
  GM: ['G', 230, 'p:117 a:116 f:118', 'R', 'GMD', 'r'],
  GN: ['CFK', 220, 'p:117', 'R', 'GNF', 'r'],
  GP: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  GQ: ['CE', 220, 'p:114 f:115', 'R', 'XAF', 'r'],
  GR: ['CF', 230, 'g:112 p:100 a:166 f:199', 'R', 'EUR', 'r'],
  GS: ['G', 230, 'g:999', 'L', 'GBP', 'n'],
  GT: ['ABG', 120, 'p:110 a:128 f:122', 'R', 'GTQ', 't'],
  GU: ['AB', 120, 'g:911', 'R', 'USD', 'f'],
  GW: ['C', 220, 'p:117', 'R', 'XOF', 'r'],
  GY: ['ABDG', 240, 'g:911', 'L', 'GYD', 't'],
  HK: ['G', 220, 'g:999', 'L', 'HKD', 's'],
  HN: ['AB', 110, 'g:911', 'R', 'HNL', 't'],
  HR: ['CF', 230, 'g:112 p:192 a:194 f:193', 'R', 'EUR', 'r'],
  HT: ['AB', 110, 'p:114 a:116 f:115', 'R', 'HTG', 't'],
  HU: ['CF', 230, 'g:112 p:107 a:104 f:105', 'R', 'HUF', 't'],
  ID: ['CF', 230, 'g:112 p:110 a:118 f:113', 'L', 'IDR', 'r'],
  IE: ['G', 230, 'g:112', 'L', 'EUR', 's'],
  IL: ['CH', 230, 'p:100 a:101 f:102', 'R', 'ILS', 't'],
  IM: ['G', 230, 'g:999', 'L', 'GBP', 't'],
  IN: ['CDM', 230, 'g:112 p:100 a:102 f:101', 'L', 'INR', 's'],
  IO: ['G', 230, 'g:999', 'L', 'USD', 'n'],
  IQ: ['CDG', 230, 'p:104 a:122 f:115', 'R', 'IQD', 'r'],
  IR: ['CF', 230, 'p:110 a:115 f:125', 'R', 'IRR', 'r'],
  IS: ['CF', 230, 'g:112', 'R', 'ISK', 'n'],
  IT: ['CFL', 230, 'g:112 p:113 a:118 f:115', 'R', 'EUR', 'r'],
  JE: ['G', 230, 'g:999', 'L', 'GBP', 't'],
  JM: ['AB', 110, 'p:119 a:110 f:110', 'L', 'JMD', 't'],
  JO: ['BCDFGJ', 230, 'g:911', 'R', 'JOD', 's'],
  JP: ['AB', 100, 'p:110 a:119 f:119', 'L', 'JPY', 'n'],
  KE: ['G', 240, 'g:999', 'L', 'KES', 's'],
  KG: ['CF', 220, 'g:112', 'R', 'KGS', 's'],
  KH: ['ACG', 230, 'p:117 a:119 f:118', 'R', 'KHR', 'r'],
  KI: ['I', 240, 'p:992 a:994', 'R', 'AUD', 'n'],
  KM: ['CE', 220, 'p:17 f:18', 'R', 'KMF', 'r'],
  KN: ['DG', 230, 'g:911', 'L', 'XCD', 't'],
  KP: ['CF', 220, 'p:110 a:119 f:119', 'R', 'KPW', 'n'],
  KR: ['CF', 220, 'p:112 a:119 f:119', 'R', 'KRW', 'n'],
  KW: ['CG', 240, 'g:112', 'R', 'KWD', 's'],
  KY: ['AB', 120, 'g:911', 'L', 'KYD', 'f'],
  KZ: ['CF', 220, 'g:112 p:102 a:103 f:101', 'R', 'KZT', 's'],
  LA: ['ACEF', 230, 'p:191 a:195 f:190', 'R', 'LAK', 'r'],
  LB: ['ABCDG', 230, 'p:112 a:140 f:175', 'R', 'LBP', 't'],
  LC: ['G', 240, 'g:999', 'L', 'XCD', 't'],
  LI: ['CJ', 230, 'g:112 p:117 a:144 f:118', 'R', 'CHF', 'r'],
  LK: ['DGM', 230, 'g:119 a:110 f:111', 'L', 'LKR', 's'],
  LR: ['ABCEF', 120, 'g:911', 'R', 'LRD', 's'],
  LS: ['M', 220, 'p:123 a:121 f:122', 'L', 'LSL', 'r'],
  LT: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  LU: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  LV: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  LY: ['CDFL', 230, 'p:1515 a:193', 'R', 'LYD', 'r'],
  MA: ['CE', 220, 'p:19 a:15 f:15', 'R', 'MAD', 's'],
  MC: ['CEF', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  MD: ['CF', 230, 'g:112', 'R', 'MDL', 's'],
  ME: ['CF', 230, 'g:112 p:122 a:124 f:123', 'R', 'EUR', 'r'],
  MF: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  MG: ['CE', 220, 'p:117 a:124 f:118', 'R', 'MGA', 's'],
  MH: ['AB', 120, 'g:911', 'R', 'USD', 'n'],
  MK: ['CF', 230, 'g:112 p:192 a:194 f:193', 'R', 'MKD', 'r'],
  ML: ['CE', 220, 'p:17 a:15 f:18', 'R', 'XOF', 'r'],
  MM: ['CDFG', 230, 'p:199 a:192 f:191', 'R', 'MMK', 'r'],
  MN: ['CE', 230, 'g:112 p:102 a:103 f:105', 'R', 'MNT', 'r'],
  MO: ['DG', 220, 'g:999', 'L', 'MOP', 'r'],
  MP: ['AB', 120, 'g:911', 'R', 'USD', 'f'],
  MQ: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  MR: ['C', 220, 'p:17 a:101 f:118', 'R', 'MRU', 'r'],
  MS: ['ABG', 230, 'g:999', 'L', 'XCD', 't'],
  MT: ['G', 230, 'g:112', 'L', 'EUR', 'r'],
  MU: ['CG', 230, 'g:999 a:114 f:995', 'L', 'MUR', 'r'],
  MV: ['DGJKL', 230, 'p:119 a:102 f:118', 'L', 'MVR', 'r'],
  MW: ['G', 230, 'p:997 a:998 f:999', 'L', 'MWK', 'r'],
  MX: ['AB', 127, 'g:911', 'R', 'MXN', 't'],
  MY: ['G', 240, 'g:999', 'L', 'MYR', 'n'],
  MZ: ['CFM', 220, 'p:119 a:117 f:198', 'L', 'MZN', 's'],
  NA: ['DM', 220, 'g:112 p:10111', 'L', 'NAD', 't'],
  NC: ['CF', 220, 'p:17 a:15 f:18', 'R', 'XPF', 'n'],
  NE: ['CDEF', 220, 'p:17 f:18', 'R', 'XOF', 'r'],
  NF: ['I', 230, 'g:000', 'R', 'AUD', 'n'],
  NG: ['DG', 230, 'g:112 p:199', 'R', 'NGN', 's'],
  NI: ['AB', 120, 'p:118 a:128 f:115', 'R', 'NIO', 't'],
  NL: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  NO: ['CF', 230, 'p:112 a:113 f:110', 'R', 'NOK', 'r'],
  NP: ['CDM', 230, 'p:100 a:102 f:101', 'L', 'NPR', 's'],
  NR: ['I', 240, 'g:110', 'L', 'AUD', 'n'],
  NU: ['I', 240, 'g:999', 'L', 'NZD', 'n'],
  NZ: ['I', 230, 'g:111', 'L', 'NZD', 'n'],
  OM: ['G', 240, 'g:9999', 'R', 'OMR', 's'],
  PA: ['AB', 120, 'g:911', 'R', 'PAB', 's'],
  PE: ['ABC', 220, 'p:105 a:116 f:116', 'R', 'PEN', 's'],
  PF: ['CEF', 220, 'p:17 a:15 f:18', 'R', 'XPF', 'n'],
  PG: ['I', 240, 'g:000', 'L', 'PGK', 'r'],
  PH: ['ABC', 220, 'g:911', 'R', 'PHP', 's'],
  PK: ['CDGM', 230, 'p:15 a:115 f:16', 'L', 'PKR', 'r'],
  PL: ['CE', 230, 'g:112 p:997 a:999 f:998', 'R', 'PLN', 't'],
  PM: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  PN: ['I', 230, 'g:112', 'L', 'NZD', 'n'],
  PR: ['AB', 120, 'g:911', 'R', 'USD', 'f'],
  PS: ['CH', 230, 'p:100 a:101 f:102', 'R', 'ILS', 'r'],
  PT: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  PW: ['AB', 120, 'g:911', 'R', 'USD', 'r'],
  PY: ['C', 220, 'g:911', 'R', 'PYG', 's'],
  QA: ['DG', 240, 'g:999', 'R', 'QAR', 's'],
  RE: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  RO: ['CF', 230, 'g:112', 'R', 'RON', 's'],
  RS: ['CF', 230, 'g:112 p:192 a:194 f:193', 'R', 'RSD', 's'],
  RU: ['CF', 230, 'g:112 p:102 a:103 f:101', 'R', 'RUB', 's'],
  RW: ['CJ', 230, 'g:112', 'R', 'RWF', 'r'],
  SA: ['FG', 230, 'g:911 p:999 a:997 f:998', 'R', 'SAR', 'r'],
  SB: ['GI', 230, 'g:999', 'L', 'SBD', 'r'],
  SC: ['G', 240, 'g:999 a:151', 'L', 'SCR', 'r'],
  SD: ['CD', 230, 'p:999 a:333 f:998', 'R', 'SDG', 'r'],
  SE: ['CF', 230, 'g:112', 'R', 'SEK', 'r'],
  SG: ['G', 230, 'p:999 a:995 f:995', 'L', 'SGD', 'n'],
  SH: ['G', 240, 'g:999', 'L', 'SHP', 'n'],
  SI: ['CF', 230, 'g:112', 'R', 'EUR', 'r'],
  SJ: ['CF', 230, 'p:112 a:113 f:110', 'R', 'NOK', 'r'],
  SK: ['CE', 230, 'g:112', 'R', 'EUR', 'r'],
  SL: ['DGJ', 230, 'g:999', 'R', 'SLE', 'r'],
  SM: ['CFL', 230, 'g:112 p:113 a:118 f:115', 'R', 'EUR', 'r'],
  SN: ['CDEK', 230, 'p:17 a:15 f:18', 'R', 'XOF', 'r'],
  SO: ['CD', 220, 'g:112', 'R', 'SOS', 'r'],
  SR: ['CF', 127, 'p:115 a:113 f:110', 'L', 'SRD', 's'],
  SS: ['CDG', 230, 'g:112', 'R', 'SSP', 'r'],
  ST: ['CF', 230, 'g:112', 'R', 'STN', 'r'],
  SV: ['AB', 115, 'g:911', 'R', 'USD', 't'],
  SX: ['AB', 110, 'g:911', 'R', 'XCG', 't'],
  SY: ['CEL', 220, 'p:112 a:110 f:113', 'R', 'SYP', 'r'],
  SZ: ['M', 230, 'g:999 a:977', 'L', 'SZL', 's'],
  TC: ['AB', 120, 'g:911', 'L', 'USD', 'f'],
  TD: ['CDEF', 220, 'p:17 f:18', 'R', 'XAF', 'r'],
  TF: ['CE', 230, 'g:112', 'R', 'EUR', 'n'],
  TG: ['C', 220, 'p:117 f:118', 'R', 'XOF', 'r'],
  TH: ['ABCO', 230, 'g:191 a:1669 f:199', 'L', 'THB', 'r'],
  TJ: ['CF', 220, 'p:02 a:03 f:01', 'R', 'TJS', 'r'],
  TK: ['I', 230, 'g:911', 'L', 'NZD', 'n'],
  TL: ['CEFI', 220, 'g:112', 'L', 'USD', 'r'],
  TM: ['BF', 220, 'p:02 a:03 f:01', 'R', 'TMT', 'r'],
  TN: ['CE', 230, 'p:197 a:190 f:198', 'R', 'TND', 's'],
  TO: ['I', 240, 'p:922 a:933 f:999', 'L', 'TOP', 'n'],
  TR: ['CF', 230, 'g:112', 'R', 'TRY', 's'],
  TT: ['AB', 115, 'g:999 a:990 f:990', 'L', 'TTD', 't'],
  TV: ['I', 230, 'g:911', 'L', 'AUD', 'n'],
  TW: ['AB', 110, 'p:110 a:119 f:119', 'R', 'TWD', 'n'],
  TZ: ['DGIJ', 230, 'g:112', 'L', 'TZS', 's'],
  UA: ['CF', 230, 'g:112 p:102 a:103 f:101', 'R', 'UAH', 's'],
  UG: ['G', 240, 'g:999', 'L', 'UGX', 'r'],
  UM: ['AB', 120, 'g:911', 'R', 'USD', 'n'],
  US: ['AB', 120, 'g:911', 'R', 'USD', 'f'],
  UY: ['CFL', 230, 'g:911', 'R', 'UYU', 't'],
  UZ: ['CF', 220, 'p:102 a:103 f:101', 'R', 'UZS', 's'],
  VA: ['CFL', 230, 'g:112', 'R', 'EUR', 'r'],
  VC: ['G', 230, 'g:999', 'L', 'XCD', 't'],
  VE: ['AB', 120, 'g:171', 'R', 'VES', 's'],
  VG: ['AB', 110, 'g:911', 'L', 'USD', 'f'],
  VI: ['AB', 110, 'g:911', 'L', 'USD', 'f'],
  VN: ['ACG', 220, 'p:113 a:115 f:114', 'R', 'VND', 'r'],
  VU: ['I', 220, 'p:111 a:112 f:113', 'R', 'VUV', 'n'],
  WF: ['CF', 220, 'p:17 a:15 f:18', 'R', 'XPF', 'n'],
  WS: ['I', 230, 'p:995 a:996 f:994', 'L', 'WST', 'n'],
  XK: ['CF', 230, 'g:112 p:192 a:194 f:193', 'R', 'EUR', 'r'],
  YE: ['ADGJ', 230, 'p:194 a:191 f:191', 'R', 'YER', 'r'],
  YT: ['CE', 230, 'g:112 p:17 a:15 f:18', 'R', 'EUR', 'r'],
  ZA: ['MN', 230, 'g:112 p:10111 a:10177', 'L', 'ZAR', 't'],
  ZM: ['CDG', 230, 'g:999 p:991 a:993 f:993', 'L', 'ZMW', 'r'],
  ZW: ['DG', 220, 'p:995 a:994 f:993', 'L', 'ZWG', 'r'],
}

function expand([plugs, voltage, emergency, driving, currency, tipping]: Spec): CountryBasics {
  return {
    plugs: plugs.split('') as PlugLetter[],
    voltage,
    emergency: emergency.split(' ').map((entry) => {
      const [kind, number] = entry.split(':')
      return { kind: EMERGENCY_KINDS[kind], number }
    }),
    driving: driving === 'L' ? 'left' : 'right',
    currency,
    tipping: TIPPING[tipping],
    as_of: AS_OF,
    source: SOURCE,
  }
}

export const COUNTRY_BASICS: Readonly<Record<string, CountryBasics>> = Object.freeze(
  Object.fromEntries(Object.entries(SPECS).map(([code, spec]) => [code, expand(spec)])),
)

/** The basics row of an ISO alpha-2 country, or null for unknown, empty and 'ZZ' codes. */
export function countryBasics(code: string | null | undefined): CountryBasics | null {
  if (!code) return null
  const key = code.trim().toUpperCase()
  if (key === 'ZZ') return null
  return Object.hasOwn(COUNTRY_BASICS, key) ? COUNTRY_BASICS[key] : null
}
