// Rough exchange rates built into the app (units per 1 US dollar).
//
// Exchange rates reach the phone only from the wallet server. The first time
// a currency is used there is no earlier value on the phone to compare with
// (lib/priceGuard.ts), so a dishonest or broken server could send any rate.
// These reference values put a floor and a ceiling under that first value: a
// rate more than two times off is not believed, and amounts can't be typed
// in that currency (NOID amounts always work).
//
// They are only a sanity band, never used to convert anything. Later moves
// are judged against the phone's own anchor, so a currency that drifts far
// after this list was written keeps working for wallets that already use it.
//
// Reference date: 17 November 2026 (x-rates.com and themoneyconverter.com
// agreed on these; TZS from the Kenya Revenue Authority's April 2026 table).
// Refresh the list with each release.
export const REFERENCE_PER_USD: Readonly<Record<string, number>> = {
  EUR: 0.91,
  GBP: 0.758,
  NGN: 1346,
  CAD: 1.43,
  AUD: 1.484,
  JPY: 159.3,
  CNY: 6.665,
  INR: 93.7,
  BRL: 5.78,
  ZAR: 16.94,
  KES: 130.2,
  GHS: 11.73,
  EGP: 53.7,
  MAD: 10.0,
  XOF: 596.4,
  XAF: 596.4,
  UGX: 4154,
  TZS: 2607,
  TRY: 50.4,
  AED: 3.6725,
  SAR: 3.75,
  CHF: 0.84,
  SEK: 10.1,
  NOK: 9.65,
  PLN: 4.0,
  MXN: 18.5,
  KRW: 1336,
  SGD: 1.288,
  HKD: 7.846,
  PHP: 63.8,
  IDR: 18257,
  PKR: 276.8,
  VND: 25764,
  THB: 33.86,
  MYR: 4.095,
  RUB: 82.5,
  UAH: 45.5,
  ARS: 1550,
  COP: 3313,
  NZD: 1.818,
};

/** How far a first-seen rate may be from the reference, either way. */
export const RATE_BAND = 2;

/** Is `rate` (units of `code` per 1 USD) believable as a first value? Unknown currencies are not. */
export function rateLooksSane(code: string, rate: number): boolean {
  const c = code.toUpperCase();
  if (c === 'USD') return rate === 1;
  const ref = REFERENCE_PER_USD[c];
  if (!ref || !Number.isFinite(rate) || !(rate > 0)) return false;
  return rate >= ref / RATE_BAND && rate <= ref * RATE_BAND;
}
