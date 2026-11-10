/** ISO 4217 minor-unit exponents that differ from the default of 2.
 * Keep identical to backend/src/rumbo/common/money.py. */
const ZERO = "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF";
const THREE = "BHD IQD JOD KWD LYD OMR TND";
const FOUR = "CLF UYW";

const EXPONENTS: Record<string, number> = {};
for (const [codes, exp] of [[ZERO, 0], [THREE, 3], [FOUR, 4]] as const) {
  for (const c of codes.split(" ")) EXPONENTS[c] = exp;
}

export function currencyExponent(currency: string): number {
  return EXPONENTS[currency.trim().toUpperCase()] ?? 2;
}

/** Major amount (45.5) to minor units (4550 for EUR, 46 for JPY). */
export function toMinor(amount: number, currency: string): number {
  return Math.round(amount * 10 ** currencyExponent(currency));
}

/** Minor units back to the major amount. */
export function fromMinor(minor: number, currency: string): number {
  return minor / 10 ** currencyExponent(currency);
}
