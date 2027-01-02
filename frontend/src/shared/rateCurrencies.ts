/**
 * The currencies the server can convert between: EUR and every currency the ECB publishes a rate for.
 * An expense in any other currency only works when it is the trip's own currency (no rate needed).
 * Keep identical to `MINOR_UNIT_EXPONENTS` in backend/src/rumbo/budget/fx.py without BGN (withdrawn on 2026-01-01);
 * backend/tests/budget/test_rate_currencies.py checks it.
 */
export const RATE_CURRENCIES: readonly string[] = [
  'EUR', 'AUD', 'BRL', 'CAD', 'CHF', 'CNY', 'CZK', 'DKK', 'GBP', 'HKD', 'HUF', 'IDR', 'ILS', 'INR', 'ISK', 'JPY',
  'KRW', 'MXN', 'MYR', 'NOK', 'NZD', 'PHP', 'PLN', 'RON', 'SEK', 'SGD', 'THB', 'TRY', 'USD', 'ZAR',
  'BHD', 'JOD', 'KWD', 'OMR', 'TND',
]

/** Whether an expense in `currency` can be converted into `tripCurrency`: the same currency always, else both need an ECB rate. */
export function canConvert(currency: string, tripCurrency: string): boolean {
  const from = currency.trim().toUpperCase()
  const to = tripCurrency.trim().toUpperCase()
  return from === to || (RATE_CURRENCIES.includes(from) && RATE_CURRENCIES.includes(to))
}
