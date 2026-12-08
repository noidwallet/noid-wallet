// Typing an amount in a currency (₦5,000) turns it into NOID with the price
// the wallet server sends. A dishonest or hacked server could send a price far
// too low, so "₦5,000" would become a much larger NOID amount. This guard keeps
// an anchor (on the phone): the value of 1 NOID per currency it trusted, which
// moves at most once a day. Typed-currency entry is refused when the price is
// more than 50% off the anchor, until that new value has held steady for a
// whole day (real markets do move). Stepping the price down a little each
// refresh does not work: the anchor doesn't follow until a day has passed.
//
// The very first value for a currency has no anchor to be compared with, so
// it is believed only when two things hold (firstPriceOk): the NOID price in
// US dollars from the wallet server is within 1.5 times of the one the phone fetches
// itself (lib/directPrice.ts), and the currency's exchange rate is within the
// rough band built into the app (lib/fxBounds.ts). Until then amounts can't be
// typed in that currency. The anchors are kept when a wallet is removed, so a
// new wallet on the same phone does not start from nothing.
//
// An anchor only follows the market while its currency is in use. One left
// untouched for more than two days (STALE_MS) is checked again the same way
// as a first value: otherwise a currency picked again after NOID moved a lot
// would stay distrusted until a new price held within 10% for a whole day,
// which a thin market may never do. If that check can't be made (the phone
// can't reach its own price source), the old anchor rules still apply.
//
// The same goes for a real big move while the currency is in use (NOID rose
// 62% in a day in December 2026): a value more than 50% off the anchor is
// believed at once when the phone's own price agrees with it, instead of
// waiting a day. A dishonest server can't move the phone's own source, so
// this only lets in moves that really happened.
//
// The review screen still shows the NOID amount and warns when a payment is a
// large share of the balance; amounts typed in NOID are never affected.
import { rateLooksSane } from './fxBounds';

export interface GuardEntry {
  /** The anchor: value of 1 NOID this phone trusts. */
  per: number;
  /** When the anchor was set. */
  at: number;
  /** A far-off value seen since `since`, waiting to be believed. */
  candidate?: { per: number; since: number };
}
export type GuardState = Record<string, GuardEntry>;

/** A first price may differ from the phone's own by at most this factor, either way. */
export const FIRST_AGREE = 1.5;
/** More than this move from the anchor needs time to be believed. */
const MAX_MOVE = 0.5;
/** The anchor follows an accepted price at most this often. */
const ANCHOR_MS = 24 * 3600_000;
/** A far-off value must stay within this of itself... */
const AGREE = 0.1;
/** ...for this long. */
const CONFIRM_MS = 24 * 3600_000;

function within(a: number, b: number, share: number) {
  return Math.abs(a / b - 1) <= share;
}

/** An anchor older than this is checked again like a first value (see the top of this file). */
export const STALE_MS = 2 * 24 * 3600_000;

/** Does the phone hold a recent trusted value for this currency, or should the next value be cross-checked? */
export function needsCrossCheck(state: GuardState, currency: string, now: number): boolean {
  return !hasAnchor(state, currency) || now - state[currency]!.at > STALE_MS;
}

/** Is `per` more than 50% away from this currency's anchor (so it would wait a day without a cross-check)? */
export function farFromAnchor(state: GuardState, currency: string, per: number): boolean {
  return hasAnchor(state, currency) && !within(per, state[currency]!.per, MAX_MOVE);
}

/** Does the phone already hold a trusted value for this currency? */
export function hasAnchor(state: GuardState, currency: string): boolean {
  const e = state[currency];
  return !!e && e.per > 0 && Number.isFinite(e.per) && Number.isFinite(e.at);
}

/**
 * May a value be believed without an anchor to back it: a currency's first
 * value, one replacing a stale anchor, or a big move away from the anchor?
 * @param usd      NOID in US dollars, as the price in use says
 * @param phoneUsd NOID in US dollars as this phone fetched it itself, or null when it couldn't
 * @param per      value of 1 NOID in `currency`, as the price in use says
 */
export function firstPriceOk(currency: string, usd: number, phoneUsd: number | null, per: number): boolean {
  if (!(usd > 0) || !Number.isFinite(usd) || !(per > 0) || !Number.isFinite(per)) return false;
  if (phoneUsd === null || !(phoneUsd > 0) || !Number.isFinite(phoneUsd)) return false;
  // Tighter than later moves, and the same both ways: a price that is too low
  // is the dangerous direction (a typed amount becomes more NOID).
  if (Math.max(usd / phoneUsd, phoneUsd / usd) > FIRST_AGREE) return false;
  return currency.toLowerCase() === 'usd' ? per === usd : rateLooksSane(currency, per / usd);
}

/** Is `per` (value of 1 NOID in `currency`) safe for typed amounts? Pure; returns the new state to save. */
export function judgePrice(
  state: GuardState,
  currency: string,
  per: number,
  now: number,
  /** Whether a first value may be believed (see firstPriceOk). Callers that leave it out get the strict answer. */
  firstOk = false,
  /**
   * With firstOk: the value of 1 NOID in `currency` by the phone's own price.
   * A cross-checked anchor is set there, not at the server's value, so the
   * server's leeway in the cross-check (up to 1.5 times) can't be stacked on
   * the 50% band of later refreshes.
   */
  ownPer?: number,
): { ok: boolean; next: GuardState } {
  if (!(per > 0) || !Number.isFinite(per)) return { ok: false, next: state };
  const entry = state[currency];
  const anchor = (): GuardState => ({ ...state, [currency]: { per, at: now } });
  const crossChecked = (): { ok: boolean; next: GuardState } => {
    const at = ownPer !== undefined && ownPer > 0 && Number.isFinite(ownPer) ? ownPer : per;
    return { ok: within(per, at, MAX_MOVE), next: { ...state, [currency]: { per: at, at: now } } };
  };
  // No anchor yet: nothing on the phone to compare with, so only a
  // cross-checked value starts one.
  if (!hasAnchor(state, currency)) return firstOk ? crossChecked() : { ok: false, next: state };
  // A stale anchor, or a big move, that the cross-check agrees with: start afresh.
  if (firstOk && (needsCrossCheck(state, currency, now) || farFromAnchor(state, currency, per))) return crossChecked();
  if (!entry) return { ok: false, next: state };
  if (within(per, entry.per, MAX_MOVE)) {
    if (now - entry.at >= ANCHOR_MS) return { ok: true, next: anchor() };
    // Close enough: usable, but the anchor stays put (and any far-off candidate is dropped).
    if (!entry.candidate) return { ok: true, next: state };
    return { ok: true, next: { ...state, [currency]: { per: entry.per, at: entry.at } } };
  }
  const cand = entry.candidate;
  if (cand && within(per, cand.per, AGREE)) {
    if (now - cand.since >= CONFIRM_MS) return { ok: true, next: anchor() };
    return { ok: false, next: state };
  }
  return { ok: false, next: { ...state, [currency]: { ...entry, candidate: { per, since: now } } } };
}
