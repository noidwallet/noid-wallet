import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createDirectPrice,
  directSource,
  GECKO_PRICE_URL,
  noidUsdFromGecko,
  noidUsdFromPaprika,
  PAPRIKA_MARKETS_URL,
} from './directPrice';

const T0 = Date.parse('2026-10-20T12:00:00Z');
const market = (pair: string, price: unknown, at: number, volume = 1000) => ({
  pair,
  last_updated: new Date(at).toISOString(),
  quotes: { USD: { price, volume_24h: volume } },
});
const gecko = (usd: unknown, at: number) => ({ parano1d: { usd, last_updated_at: Math.floor(at / 1000) } });

test('picks a recent NOID market, NOID/USDT first, and ignores stale or broken quotes', () => {
  assert.equal(
    noidUsdFromPaprika([market('NOID/BTC', 0.7, T0, 9999), market('NOID/USDT', 0.6, T0 - 60_000, 5)], T0),
    0.6,
  );
  assert.equal(noidUsdFromPaprika([market('NOID/USDT', 0.6, T0 - 3 * 3600_000)], T0), null, 'too old');
  assert.equal(noidUsdFromPaprika([market('NOID/USDT', 'x', T0), market('BTC/USDT', 1, T0)], T0), null);
  assert.equal(noidUsdFromPaprika([market('NOID/USDT', 0.6, T0 + 3600_000)], T0), null, 'from the future');
  assert.equal(noidUsdFromPaprika({ error: 'blocked' }, T0), null);
});

test('CoinGecko answer: a recent, sane NOID price only', () => {
  assert.equal(noidUsdFromGecko(gecko(0.13, T0 - 60_000), T0), 0.13);
  assert.equal(noidUsdFromGecko(gecko(0.13, T0 - 3 * 3600_000), T0), null, 'too old');
  assert.equal(noidUsdFromGecko(gecko(0.13, T0 + 3600_000), T0), null, 'from the future');
  assert.equal(noidUsdFromGecko(gecko('0.13', T0), T0), null, 'not a number');
  assert.equal(noidUsdFromGecko(gecko(0, T0), T0), null);
  assert.equal(noidUsdFromGecko({ parano1d: { usd: 0.13 } }, T0), null, 'no time: age unknown');
  assert.equal(noidUsdFromGecko({ bitcoin: { usd: 90000, last_updated_at: T0 / 1000 } }, T0), null, 'another coin');
  assert.equal(noidUsdFromGecko({}, T0), null, 'NOID not listed');
  assert.equal(noidUsdFromGecko([], T0), null);
  assert.equal(noidUsdFromGecko(null, T0), null);
});

test('phone price: server rates, caching, age, and a one-off jump held back', async () => {
  let now = T0;
  let usd = 0.6;
  let geckoCalls = 0;
  let fxCalls = 0;
  const dp = createDirectPrice({
    now: () => now,
    fetchJson: async (url) => {
      // The first site answers, so the backup is never asked.
      assert.equal(url, GECKO_PRICE_URL);
      geckoCalls++;
      return gecko(usd, now);
    },
  });
  const fx = async () => {
    fxCalls++;
    return { rates: { NGN: 1500, EUR: 0.9, bad: 3, GBP: -1 } };
  };

  const p = await dp.get(fx);
  assert.equal(p?.usd, 0.6);
  assert.equal(p?.ngn, 900);
  assert.deepEqual(p?.rates, { NGN: 1500, EUR: 0.9 });
  assert.equal(p?.source, directSource('CoinGecko'));
  assert.equal(p?.ageMs, 0);

  // Within two minutes the same answer is reused, and its age grows.
  now += 60_000;
  const again = await dp.get(fx);
  assert.equal(geckoCalls, 1);
  assert.equal(again?.ageMs, 60_000);

  // A doubled price is held back once, then accepted when seen again.
  usd = 1.2;
  now += 2 * 60_000;
  assert.equal((await dp.get(fx))?.usd, 0.6);
  now += 2 * 60_000;
  assert.equal((await dp.get(fx))?.usd, 1.2);
  assert.equal(fxCalls, 1, 'rates asked for once an hour');
});

test('phone price: no rates still gives USD; blocked source gives the last price for a while, then none', async () => {
  let now = T0;
  let down = false;
  const dp = createDirectPrice({
    now: () => now,
    fetchJson: async () => {
      if (down) throw new Error('HTTP 403');
      return [market('NOID/USDT', 0.5, now)];
    },
  });
  const noFx = async () => {
    throw new Error('not found');
  };
  const p = await dp.get(noFx);
  assert.equal(p?.usd, 0.5);
  assert.equal(p?.ngn, null);
  assert.deepEqual(p?.rates, {});

  down = true;
  now += 5 * 60_000;
  const stale = await dp.get(noFx);
  assert.equal(stale?.usd, 0.5);
  assert.equal(stale?.ageMs, 5 * 60_000);
  now += 30 * 60_000;
  assert.equal(await dp.get(noFx), null, 'too old: no price rather than a wrong one');
});

test('phone price: a site that stopped listing NOID or is down is skipped for the next one', async () => {
  let now = T0;
  let geckoMode: 'ok' | 'empty' | 'down' | 'stale' = 'empty';
  let paprikaListed = true;
  const asked: string[] = [];
  const dp = createDirectPrice({
    now: () => now,
    fetchJson: async (url) => {
      asked.push(url);
      if (url === GECKO_PRICE_URL) {
        if (geckoMode === 'down') throw new Error('HTTP 429');
        if (geckoMode === 'empty') return {};
        return gecko(0.13, geckoMode === 'stale' ? now - 5 * 3600_000 : now);
      }
      assert.equal(url, PAPRIKA_MARKETS_URL);
      // What CoinPaprika sent once it marked NOID inactive: an empty list.
      return paprikaListed ? [market('NOID/USDT', 0.14, now)] : [];
    },
  });
  const noFx = async () => null;

  const viaBackup = await dp.get(noFx);
  assert.equal(viaBackup?.usd, 0.14);
  assert.equal(viaBackup?.source, directSource('CoinPaprika'));
  assert.deepEqual(asked, [GECKO_PRICE_URL, PAPRIKA_MARKETS_URL]);

  for (const mode of ['down', 'stale'] as const) {
    geckoMode = mode;
    now += 3 * 60_000;
    assert.equal((await dp.get(noFx))?.source, directSource('CoinPaprika'), mode);
  }

  // The backup stops listing NOID while the first site is fine: the price stays.
  geckoMode = 'ok';
  paprikaListed = false;
  now += 3 * 60_000;
  const viaFirst = await dp.get(noFx);
  assert.equal(viaFirst?.usd, 0.13);
  assert.equal(viaFirst?.source, directSource('CoinGecko'));

  // Neither has it: the last price for a while, then none.
  geckoMode = 'empty';
  now += 3 * 60_000;
  assert.equal((await dp.get(noFx))?.usd, 0.13);
  now += 31 * 60_000;
  assert.equal(await dp.get(noFx), null);
});
