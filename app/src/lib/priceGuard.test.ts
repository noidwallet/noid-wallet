import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CURRENCIES } from './currencies';
import { rateLooksSane, REFERENCE_PER_USD } from './fxBounds';
import { farFromAnchor, firstPriceOk, hasAnchor, judgePrice, needsCrossCheck, STALE_MS, type GuardState } from './priceGuard';

const H = 3600_000;

test('price guard: a first price needs a cross-check, normal moves fine, a sudden 1000x drop refused', () => {
  let s: GuardState = {};
  let r = judgePrice(s, 'ngn', 750, 0);
  assert.equal(r.ok, false, 'nothing to compare with: not believed by itself');
  assert.deepEqual(r.next, {}, 'and no anchor is set');
  r = judgePrice(s, 'ngn', 750, 0, true);
  assert.equal(r.ok, true, 'cross-checked: becomes the anchor');
  s = r.next;
  assert.equal(hasAnchor(s, 'ngn'), true);
  r = judgePrice(s, 'ngn', 900, H);
  assert.equal(r.ok, true, '+20% is a normal move');
  s = r.next;
  r = judgePrice(s, 'ngn', 0.9, 2 * H);
  assert.equal(r.ok, false, 'a poisoned price is refused');
  assert.equal(r.next.ngn!.per, 750, 'the anchor stays');
  assert.equal(judgePrice(s, 'ngn', 0.9, 2 * H, firstPriceOk('ngn', 0.9 / 1346, 0.56, 0.9)).ok, false, 'a poisoned price fails the cross-check, so the anchor holds');
});

test('price guard: the first price needs the phone\'s own price and a believable exchange rate', () => {
  // 1 NOID = $0.56; naira at about 1,346 per dollar.
  assert.equal(firstPriceOk('ngn', 0.56, 0.6, 0.56 * 1346), true);
  assert.equal(firstPriceOk('usd', 0.56, 0.6, 0.56), true);
  // The server's dollar price is far from the phone's own.
  assert.equal(firstPriceOk('usd', 0.0005, 0.6, 0.0005), false);
  assert.equal(firstPriceOk('ngn', 0.0005, 0.6, 0.0005 * 1346), false);
  // The phone could not get its own price: nothing to cross-check with.
  assert.equal(firstPriceOk('ngn', 0.56, null, 0.56 * 1346), false);
  // The dollar price agrees but the naira rate is 1000 times too low (5,000 naira would become 6,600 NOID).
  assert.equal(firstPriceOk('ngn', 0.56, 0.56, 0.56 * 1.346), false);
  assert.equal(firstPriceOk('ngn', 0.56, 0.56, 0.56 * 1346 * 4), false, 'or four times too high');
  assert.equal(firstPriceOk('ngn', 0.56, 0.56, 0.56 * 1346 * 1.8), true, 'inside the band: currencies do move');
  assert.equal(firstPriceOk('ngn', 0.56, 0.56, 0.56 * 1346 * 2.2), false);
  // The same factor both ways: a price a little too low is the dangerous direction.
  assert.equal(firstPriceOk('usd', 0.4, 0.56, 0.4), true);
  assert.equal(firstPriceOk('usd', 0.36, 0.56, 0.36), false, 'more than 1.5 times too low');
  assert.equal(firstPriceOk('usd', 0.86, 0.56, 0.86), false, 'more than 1.5 times too high');
  assert.equal(firstPriceOk('usd', 0.56, 0.56, 0.9), false, 'a dollar is a dollar');
  assert.equal(firstPriceOk('xyz', 0.56, 0.56, 5), false, 'unknown currency');
  assert.equal(firstPriceOk('ngn', Number.NaN, 0.56, 700), false);
});

test('exchange rate band: every supported currency has a reference value', () => {
  for (const c of CURRENCIES) {
    if (c.code === 'USD') continue;
    const ref = REFERENCE_PER_USD[c.code];
    assert.ok(ref && ref > 0, `${c.code} has a reference rate`);
    assert.equal(rateLooksSane(c.code, ref!), true);
    assert.equal(rateLooksSane(c.code.toLowerCase(), ref! * 1.9), true);
    assert.equal(rateLooksSane(c.code, ref! * 2.1), false);
    assert.equal(rateLooksSane(c.code, ref! / 2.1), false);
  }
  assert.equal(rateLooksSane('NGN', 0), false);
  assert.equal(rateLooksSane('NGN', Number.POSITIVE_INFINITY), false);
});

test('price guard: stepping the price down each refresh does not move the anchor', () => {
  let s: GuardState = { usd: { per: 1, at: 0 } };
  let p = 1;
  let accepted = 1;
  for (let i = 1; i <= 20; i++) {
    p *= 0.6;
    const r = judgePrice(s, 'usd', p, i * 15_000);
    s = r.next;
    if (r.ok) accepted = p;
  }
  assert.ok(accepted >= 0.5, `never accepted below half the anchor (got ${accepted})`);
  assert.equal(s.usd!.per, 1);
});

test('price guard: the anchor follows normal moves once a day', () => {
  let s: GuardState = { usd: { per: 1, at: 0 } };
  let r = judgePrice(s, 'usd', 0.7, 25 * H);
  assert.equal(r.ok, true);
  assert.equal(r.next.usd!.per, 0.7, 're-anchored after a day');
  s = r.next;
  r = judgePrice(s, 'usd', 0.4, 26 * H);
  assert.equal(r.ok, true, 'within half of the new anchor');
  assert.equal(r.next.usd!.per, 0.7, 'but the anchor waits another day');
});

test('price guard: a real big move is believed after it holds for a day', () => {
  let s: GuardState = { usd: { per: 0.6, at: 0 } };
  let r = judgePrice(s, 'usd', 0.2, H);
  assert.equal(r.ok, false);
  s = r.next;
  r = judgePrice(s, 'usd', 0.21, 12 * H);
  assert.equal(r.ok, false, 'not yet');
  s = r.next;
  r = judgePrice(s, 'usd', 0.205, 25.5 * H);
  assert.equal(r.ok, true, 'held for over a day');
  assert.equal(r.next.usd!.per, 0.205);
  // A value that keeps jumping around never gets believed.
  s = { usd: { per: 0.6, at: 0 } };
  for (const [p, t] of [[0.2, 0], [0.05, 10], [0.2, 20], [0.05, 30]] as const) {
    r = judgePrice(s, 'usd', p, t * H);
    s = r.next;
    assert.equal(r.ok, false);
  }
  assert.equal(judgePrice(s, 'usd', Number.NaN, 0).ok, false);
});

test('price guard: a currency picked again after days away is cross-checked, not stuck behind its old anchor', () => {
  const D = 24 * H;
  // Dollars last used when NOID was $0.45; today it is $0.185 (a 59% drop).
  let s: GuardState = { usd: { per: 0.45, at: 0 } };
  const later = 20 * D;
  assert.equal(needsCrossCheck(s, 'usd', later), true);
  assert.equal(needsCrossCheck(s, 'usd', STALE_MS - 1), false);
  // Without a cross-check the old rules hold: refused, a candidate starts its day.
  let r = judgePrice(s, 'usd', 0.185, later);
  assert.equal(r.ok, false);
  // With the phone's own price agreeing, the stale anchor is replaced at once.
  r = judgePrice(s, 'usd', 0.185, later, firstPriceOk('usd', 0.185, 0.1851, 0.185));
  assert.equal(r.ok, true);
  assert.deepEqual(r.next.usd, { per: 0.185, at: later });
  s = r.next;
  // And from then on the normal rules apply again: a poisoned price is still refused.
  assert.equal(needsCrossCheck(s, 'usd', later + D), false);
  assert.equal(judgePrice(s, 'usd', 0.0002, later + H, firstPriceOk('usd', 0.0002, 0.185, 0.0002)).ok, false);
  // A stale anchor is not replaced by a value the cross-check rejects.
  const old: GuardState = { usd: { per: 0.45, at: 0 } };
  assert.equal(judgePrice(old, 'usd', 0.0002, later, firstPriceOk('usd', 0.0002, 0.185, 0.0002)).ok, false);
});

test('price guard: a real big move in a day is believed at once when the phone\'s own price agrees', () => {
  // Yen anchored yesterday at 29.8 per NOID ($0.185); today NOID is $0.2999 (about 47.8 yen), up 62%.
  const s: GuardState = { jpy: { per: 29.8, at: 0 } };
  const now = 29 * H;
  const today = 0.2999 * 159.3;
  assert.equal(needsCrossCheck(s, 'jpy', now), false, 'the anchor is not stale');
  assert.equal(farFromAnchor(s, 'jpy', today), true);
  assert.equal(farFromAnchor(s, 'jpy', 35), false);
  // Without the cross-check: refused, waiting a day.
  assert.equal(judgePrice(s, 'jpy', today, now).ok, false);
  // The phone's own price agrees: believed now, and it becomes the anchor.
  const r = judgePrice(s, 'jpy', today, now, firstPriceOk('jpy', 0.2999, 0.29985, today));
  assert.equal(r.ok, true);
  assert.equal(r.next.jpy!.per, today);
  // A server claiming a crash the phone's own price doesn't show is still refused.
  const crash = 0.03 * 159.3;
  assert.equal(judgePrice(s, 'jpy', crash, now, firstPriceOk('jpy', 0.03, 0.2999, crash)).ok, false);
  // A small move never needs the phone's own price.
  assert.equal(judgePrice(s, 'jpy', 35, now).ok, true);
});

test('price guard: a cross-checked anchor is set at the phone\'s own value, so the leeway cannot be stacked', () => {
  // Real price $0.30. A server shading it to $0.21 passes the 1.5x cross-check...
  const r = judgePrice({}, 'usd', 0.21, 0, firstPriceOk('usd', 0.21, 0.3, 0.21), 0.3);
  assert.equal(r.ok, true);
  // ...but the anchor is the phone's own $0.30, not the server's $0.21.
  assert.equal(r.next.usd!.per, 0.3);
  // So the next lie, 50% under the server's value ($0.105), is outside the band.
  assert.equal(judgePrice(r.next, 'usd', 0.105, H).ok, false);
});
