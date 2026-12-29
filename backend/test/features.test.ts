import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDb } from "../src/db.js";
import { Indexer } from "../src/indexer.js";
import { noidUsdFromGecko, noidUsdFromPaprika, noidUsdFromPeatio, PriceFeed, saneRates } from "../src/price.js";
import { message, Notifier, type PushSender } from "../src/push.js";
import { RpcError } from "../src/rpc.js";
import { buildServer, clientKey } from "../src/server.js";

const A = "o1wrznmh6td3mgg9mu0a3kkxxn2lnfu827uykrnpaa90mex8su9zcs5sjxrk";
const TOKEN = "fcm-token_abcdefghijklmnopqrstuvwxyz:0123456789";

test("NOID price from Peatio: direct USDT pair, then via another quote", () => {
  const markets = [
    { id: "noidusdt", base_unit: "noid", quote_unit: "usdt" },
    { id: "btcusdt", base_unit: "btc", quote_unit: "usdt" },
  ];
  assert.equal(noidUsdFromPeatio(markets, { noidusdt: { ticker: { last: "0.0123" } } }), 0.0123);
  const viaBtc = [{ id: "noidbtc", base_unit: "noid", quote_unit: "btc" }];
  assert.equal(noidUsdFromPeatio(viaBtc, { noidbtc: { ticker: { last: "0.0000001" } }, btcusdt: { ticker: { last: "100000" } } }), 0.01);
  assert.equal(noidUsdFromPeatio(markets, {}), null);
  assert.equal(noidUsdFromPeatio("nope", {}), null);
});

test("price feed caches, serves stale while refreshing, rejects one-off jumps", async () => {
  let now = 1_000_000;
  let fail = false;
  let usd = "0.02";
  let calls = 0;
  const feed = new PriceFeed({
    now: () => now,
    bases: ["https://x"],
    paprikaUrl: "https://x/paprika",
    fetchJson: async (url) => {
      calls++;
      if (fail) throw new Error("down");
      if (url.endsWith("/markets?limit=1000")) return [{ id: "noidusdt", base_unit: "noid", quote_unit: "usdt" }];
      if (url.endsWith("/markets/tickers")) return { noidusdt: { ticker: { last: usd } } };
      if (url.endsWith("/paprika")) return [];
      return { result: "success", rates: { NGN: 1500 } };
    },
  });
  const p = await feed.get();
  assert.equal(p?.usd, 0.02);
  assert.equal(p?.ngn, 30);
  const before = calls;
  await feed.get();
  assert.equal(calls, before, "served from cache");

  // A tenfold jump is held back until a second fetch confirms it.
  usd = "0.2";
  now += 3 * 60_000;
  await feed.get();
  await new Promise((r) => setTimeout(r, 10));
  const heldPrice = await feed.get();
  assert.equal(heldPrice?.usd, 0.02);
  assert.equal(heldPrice?.updatedAt, 1_000_000, "a held price keeps its old time, so it can expire");
  const heldCalls = calls;
  await feed.get();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, heldCalls, "no new fetch on every request while held");
  now += 3 * 60_000;
  await feed.get();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await feed.get())?.usd, 0.2);

  // Source down: the last price is served at once, for a while.
  fail = true;
  now += 5 * 60_000;
  assert.equal((await feed.get())?.usd, 0.2);
  now += 60 * 60_000;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await feed.get(), null, "too old: no price rather than a wrong one");
});

test("paprika fallback: recent NOID/USDT preferred, stale or junk ignored", () => {
  const now = Date.parse("2026-10-20T16:30:00Z");
  const m = (pair: string, price: unknown, at: string, volume = 1000) => ({ pair, last_updated: at, quotes: { USD: { price, volume_24h: volume } } });
  assert.equal(noidUsdFromPaprika([m("NOID/USDT", 0.61, "2026-10-20T16:16:09Z")], now), 0.61);
  assert.equal(
    noidUsdFromPaprika([m("NOID/BTC", 0.7, "2026-10-20T16:20:00Z", 9e9), m("NOID/USDT", 0.61, "2026-10-20T16:16:09Z", 1)], now),
    0.61,
  );
  assert.equal(noidUsdFromPaprika([m("NOID/USDT", 0.61, "2026-10-20T10:00:00Z")], now), null, "too old");
  assert.equal(noidUsdFromPaprika([m("NOID/USDT", "x", "2026-10-20T16:16:09Z")], now), null);
  assert.equal(noidUsdFromPaprika([m("BTC/USDT", 60000, "2026-10-20T16:16:09Z")], now), null);
  assert.equal(noidUsdFromPaprika({ error: "nope" }, now), null);
});

test("price feed falls back to CoinPaprika when SafeTrade blocks the server", async () => {
  const now = Date.parse("2026-10-20T16:30:00Z");
  const feed = new PriceFeed({
    now: () => now,
    bases: ["https://blocked"],
    paprikaUrl: "https://paprika/markets",
    fetchJson: async (url) => {
      if (url.startsWith("https://blocked")) throw new Error("HTTP 403 from blocked");
      if (url === "https://paprika/markets") return [{ pair: "NOID/USDT", last_updated: "2026-10-20T16:16:09Z", quotes: { USD: { price: 0.6, volume_24h: 5 } } }];
      return { result: "success", rates: { NGN: 1300 } };
    },
  });
  const p = await feed.get();
  assert.equal(p?.usd, 0.6);
  assert.equal(p?.ngn, 780);
  assert.equal(p?.source, "SafeTrade via CoinPaprika");
});

test("coingecko fallback: a recent, sane NOID price only", () => {
  const now = Date.parse("2026-12-28T19:22:00Z");
  const body = (usd: unknown, at: string) => ({ parano1d: { usd, last_updated_at: Date.parse(at) / 1000 } });
  // The shape CoinGecko answered with on 2026-12-28.
  assert.equal(noidUsdFromGecko({ parano1d: { usd: 0.130892, last_updated_at: 1798485718 } }, now), 0.130892);
  assert.equal(noidUsdFromGecko(body(0.13, "2026-12-28T16:00:00Z"), now), null, "too old");
  assert.equal(noidUsdFromGecko(body(0.13, "2026-12-28T20:00:00Z"), now), null, "from the future");
  assert.equal(noidUsdFromGecko(body("0.13", "2026-12-28T19:21:00Z"), now), null);
  assert.equal(noidUsdFromGecko({ parano1d: { usd: 0.13 } }, now), null, "no time: age unknown");
  assert.equal(noidUsdFromGecko({}, now), null, "NOID not listed");
  assert.equal(noidUsdFromGecko({ status: { error_code: 429 } }, now), null);
  assert.equal(noidUsdFromGecko(null, now), null);
});

test("price feed uses CoinGecko when SafeTrade blocks the server and CoinPaprika lists nothing", async () => {
  const now = Date.parse("2026-12-28T19:22:00Z");
  const asked: string[] = [];
  let geckoDown = false;
  const make = () =>
    new PriceFeed({
      now: () => now,
      bases: ["https://blocked"],
      geckoUrl: "https://gecko/price",
      paprikaUrl: "https://paprika/markets",
      log: () => {},
      fetchJson: async (url) => {
        asked.push(url);
        if (url.startsWith("https://blocked")) throw new Error("HTTP 403 from blocked");
        if (url === "https://gecko/price") {
          if (geckoDown) throw new Error("HTTP 429 from gecko");
          return { parano1d: { usd: 0.130892, last_updated_at: 1798485718 } };
        }
        // What CoinPaprika sent once it marked NOID inactive.
        if (url === "https://paprika/markets") return [];
        return { result: "success", rates: { NGN: 1500 } };
      },
    });
  const p = await make().get();
  assert.equal(p?.usd, 0.130892);
  assert.equal(p?.source, "SafeTrade via CoinGecko");
  assert.ok(!asked.includes("https://paprika/markets"), "the second mirror is not asked when the first answers");

  // Both mirrors without a price: no price rather than a guess.
  geckoDown = true;
  assert.equal(await make().get(), null);
  assert.ok(asked.includes("https://paprika/markets"));
});

test("fx rates: only supported, sane currencies; fetched hourly; old copy used while the feed is down", async () => {
  assert.deepEqual(saneRates({ EUR: 0.9, JPY: 150, NGN: 1500, XYZ: 3, GBP: -1, KES: "129", INR: Infinity }), { EUR: 0.9, JPY: 150, NGN: 1500 });
  assert.deepEqual(saneRates({ NGN: 5 }), {}, "naira outside its sane range");
  assert.deepEqual(saneRates(null), {});

  let now = 1_000_000;
  let fxCalls = 0;
  let fxDown = false;
  const feed = new PriceFeed({
    now: () => now,
    bases: ["https://x"],
    paprikaUrl: "https://x/paprika",
    fetchJson: async (url) => {
      if (url.endsWith("/markets?limit=1000")) return [{ id: "noidusdt", base_unit: "noid", quote_unit: "usdt" }];
      if (url.endsWith("/markets/tickers")) return { noidusdt: { ticker: { last: "0.5" } } };
      if (url.endsWith("/paprika")) return [];
      fxCalls++;
      if (fxDown) throw new Error("fx down");
      return { result: "success", rates: { EUR: 0.9, NGN: 1500 } };
    },
  });
  const p = await feed.get();
  assert.deepEqual(p?.rates, { EUR: 0.9, NGN: 1500 });
  assert.equal(p?.ngn, 750);
  // Price refreshes every few minutes; the FX feed only once an hour.
  for (let i = 0; i < 5; i++) {
    now += 3 * 60_000;
    await feed.get();
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(fxCalls, 1);
  // Feed down after an hour: the older rates are still served (for up to a day).
  fxDown = true;
  now += 60 * 60_000;
  await feed.get();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual((await feed.get())?.rates, { EUR: 0.9, NGN: 1500 });
});

test("notifications: validated tokens, once per tx, no dust, no old blocks, owners never locked out", async () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noidpush-")), "t.sqlite"));
  const sent: string[] = [];
  let gone = false;
  const sender: PushSender = {
    async send(token, _title, body) {
      sent.push(`${token}|${body}`);
      return gone ? "gone" : "ok";
    },
    async validate(token) {
      return token.startsWith("fake") ? "gone" : "ok";
    },
  };
  let clock = 1_000_000;
  const n = new Notifier(db, sender, () => {}, () => clock);
  assert.equal((await n.subscribe(A, "fake_token_abcdefghijklmnopqrstuvwxyz")).ok, false, "made-up tokens refused");
  assert.deepEqual(await n.subscribe(A, TOKEN), { ok: true });
  n.onRows(10, clock, [
    { address: A, txid: "a".repeat(64), direction: "received", amount: 4_900_000 },
    { address: A, txid: "b".repeat(64), direction: "sent", amount: 1_000_000 },
    { address: A, txid: "d".repeat(64), direction: "received", amount: 10 },
  ]);
  await n.drain();
  assert.deepEqual(sent, [`${TOKEN}|Incoming: 4.9 NOID. Confirms in a few minutes.`]);
  n.onRows(10, clock, [{ address: A, txid: "a".repeat(64), direction: "received", amount: 4_900_000 }]);
  n.onRows(11, clock - 3600, [{ address: A, txid: "e".repeat(64), direction: "received", amount: 4_900_000 }]);
  await n.drain();
  assert.equal(sent.length, 1, "no repeat for a re-stored block, none for old blocks");

  // New phones per address are rate limited...
  const burst = [];
  for (let i = 0; i < 4; i++) burst.push((await n.subscribe(A, `burst_token_${i}_abcdefghijklmnopq`)).ok);
  // The owner's phone already used one of this hour's 3 slots.
  assert.deepEqual(burst, [true, true, false, false]);
  // ...and an attacker filling the slots (slowly, from many IPs, renewing
  // them all) can never push the owner's phone out.
  for (let i = 0; i < 30; i++) {
    clock += 1300;
    await n.subscribe(A, `attacker_token_${i}_abcdefghijklmnop`, `10.0.0.${i}`);
    if (i % 5 === 0) assert.deepEqual(await n.subscribe(A, TOKEN), { ok: true }, "owner renews now and then");
  }
  const mine = db.prepare("SELECT COUNT(*) AS n FROM push_subs WHERE token = ?").get(TOKEN) as { n: number };
  const count = db.prepare("SELECT COUNT(*) AS n FROM push_subs WHERE address = ?").get(A) as { n: number };
  assert.equal(mine.n, 1, "the owner's phone is still subscribed");
  assert.equal(count.n, 10);
  const full = await n.subscribe(A, "late_token_abcdefghijklmnopqrstu", "10.9.9.9");
  assert.equal(full.ok, false, "a full address refuses new phones instead of evicting");
  // Phones that stop renewing free their slot after two weeks.
  clock += 15 * 24 * 3600;
  assert.deepEqual(await n.subscribe(A, "late_token_abcdefghijklmnopqrstu", "10.9.9.9"), { ok: true });

  // New phones from one client are limited too.
  const many = [];
  for (let i = 0; i < 12; i++) many.push((await n.subscribe(`${A.slice(0, -1)}${i % 2 ? "q" : "p"}`, `ip_token_${i}_abcdefghijklmnopqrs`, "198.51.100.7")).ok);
  assert.ok(many.filter((ok) => !ok).length > 0, "per-client limit");

  gone = true;
  n.onRows(12, clock, [{ address: A, txid: "c".repeat(64), direction: "mined", amount: 16_000_000 }]);
  await n.drain();
  const left = db.prepare("SELECT COUNT(*) AS n FROM push_subs WHERE address = ?").get(A) as { n: number };
  assert.equal(left.n, 0, "tokens FCM rejects are deleted");
});

test("rate limit key: IPv4 as is, IPv6 grouped by /64", () => {
  assert.equal(clientKey("203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("2001:db8:1:2:aaaa::1"), clientKey("2001:db8:1:2:bbbb:cccc:dddd:eeee"));
  assert.notEqual(clientKey("2001:db8:1:2::1"), clientKey("2001:db8:1:3::1"));
});

test("push and price endpoints validate input and report when off", async () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noidsrv2-")), "t.sqlite"));
  const indexer = new Indexer(db, { pollMs: 1000, log: () => {} });
  const off = await buildServer(db, indexer, { trustProxy: false });
  const r1 = await off.inject({ method: "POST", url: "/v1/push/subscribe", payload: { address: A, token: TOKEN } });
  assert.equal(r1.statusCode, 404);
  assert.equal((await off.inject({ url: "/v1/price" })).statusCode, 503);
  await off.close();

  // With a feed: rates for the app, the old naira field for older apps, and the age by the server clock.
  const feed = new PriceFeed({
    bases: ["https://x"],
    paprikaUrl: "https://x/paprika",
    fetchJson: async (url) => {
      if (url.endsWith("/markets?limit=1000")) return [{ id: "noidusdt", base_unit: "noid", quote_unit: "usdt" }];
      if (url.endsWith("/markets/tickers")) return { noidusdt: { ticker: { last: "0.5" } } };
      if (url.endsWith("/paprika")) return [];
      return { result: "success", rates: { EUR: 0.9, NGN: 1500 } };
    },
  });
  const priced = await buildServer(db, indexer, { trustProxy: false, price: feed });
  const pr = await priced.inject({ url: "/v1/price" });
  assert.equal(pr.statusCode, 200);
  const body = pr.json() as { usd: number; ngn: number; rates: Record<string, number>; ageMs: number };
  assert.equal(body.usd, 0.5);
  assert.equal(body.ngn, 750);
  assert.deepEqual(body.rates, { EUR: 0.9, NGN: 1500 });
  assert.ok(body.ageMs >= 0 && body.ageMs < 5_000);
  const fx = await priced.inject({ url: "/v1/fx" });
  assert.equal(fx.statusCode, 200);
  assert.deepEqual((fx.json() as { rates: Record<string, number> }).rates, { EUR: 0.9, NGN: 1500 });
  await priced.close();

  // Every NOID price source blocked (as from a data centre): no price, but the rates still come.
  const blocked = new PriceFeed({
    bases: ["https://x"],
    paprikaUrl: "https://x/paprika",
    log: () => {},
    fetchJson: async (url) => {
      if (url.includes("open.er-api")) return { result: "success", rates: { EUR: 0.9, NGN: 1500 } };
      throw new Error("HTTP 403");
    },
  });
  const half = await buildServer(db, indexer, { trustProxy: false, price: blocked });
  assert.equal((await half.inject({ url: "/v1/price" })).statusCode, 503);
  const fx2 = await half.inject({ url: "/v1/fx" });
  assert.equal(fx2.statusCode, 200);
  const fxBody = fx2.json() as { rates: Record<string, number>; ageMs: number };
  assert.equal(fxBody.rates.NGN, 1500);
  assert.ok(fxBody.ageMs >= 0);
  await half.close();
  const none = await buildServer(db, indexer, { trustProxy: false });
  assert.equal((await none.inject({ url: "/v1/fx" })).statusCode, 503);
  await none.close();

  const sender: PushSender = { send: async () => "ok", validate: async () => "ok" };
  const on = await buildServer(db, indexer, { trustProxy: false, notifier: new Notifier(db, sender, () => {}) });
  const bad = await on.inject({ method: "POST", url: "/v1/push/subscribe", payload: { address: A, token: "x" } });
  assert.equal(bad.statusCode, 400);
  const long = await on.inject({ method: "POST", url: "/v1/push/subscribe", payload: { address: A, token: "a".repeat(600) } });
  assert.equal(long.statusCode, 400);
  const badAddr = await on.inject({ method: "POST", url: "/v1/push/subscribe", payload: { address: "nope", token: TOKEN } });
  assert.equal(badAddr.statusCode, 400);
  const ok = await on.inject({ method: "POST", url: "/v1/push/subscribe", payload: { address: A, token: TOKEN } });
  assert.equal(ok.statusCode, 200);
  const un = await on.inject({ method: "POST", url: "/v1/push/unsubscribe", payload: { address: A, token: TOKEN } });
  assert.equal(un.statusCode, 200);
  await on.close();
});

test("headers: pages raw headers for the phone's chain check, caches only final ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noid-"));
  const db = openDb(join(dir, "t.sqlite"));
  const calls: number[] = [];
  const hexAt = (h: number) => h.toString(16).padStart(8, "0").repeat(53);
  let tip = 1000;
  const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    if (method === "getChainInfo") return { height: tip } as T;
    if (method === "getHeaderByHeight") {
      const h = params[0] as number;
      calls.push(h);
      return (h <= tip ? hexAt(h) : null) as T;
    }
    throw new Error(method);
  };
  const app = await buildServer(db, new Indexer(db, { pollMs: 1000, log: () => {} }), { trustProxy: false, headers: { rpc } });
  const page = await app.inject({ url: "/v1/headers?from=990&count=5" });
  assert.equal(page.statusCode, 200);
  assert.deepEqual(page.json(), { from: 990, tip: 1000, headers: [990, 991, 992, 993, 994].map(hexAt) });
  // Past the tip: only what exists.
  const end = await app.inject({ url: "/v1/headers?from=998&count=10" });
  assert.deepEqual((end.json() as { headers: string[] }).headers.length, 3);
  const none = await app.inject({ url: "/v1/headers?from=5000" });
  assert.deepEqual(none.json(), { from: 5000, tip: 1000, headers: [] });
  // 990 is 10 deep (not final) so it is fetched again; 980 is final and cached.
  calls.length = 0;
  await app.inject({ url: "/v1/headers?from=980&count=11" });
  await app.inject({ url: "/v1/headers?from=980&count=11" });
  assert.equal(calls.filter((h) => h === 980).length, 1);
  assert.equal(calls.filter((h) => h === 990).length, 2);
  for (const q of ["from=-1", "from=abc", "from=1&count=0", "from=1&count=301", ""]) {
    const bad = await app.inject({ url: `/v1/headers?${q}` });
    assert.equal(bad.statusCode, 400, q);
  }
  const status = await app.inject({ url: "/v1/status" }).catch(() => null);
  void status;
  await app.close();
});

test("native prepare: supported actions only, strict fields, planner errors mapped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noid-"));
  const db = openDb(join(dir, "t.sqlite"));
  const B = "o1s32s5m9ughjv2ktvxm8m7y0gmu0swys5t0ufkdnyhv02nudc23cqg7y34s";
  const ASSET = "26dd19b5" + "0".repeat(52) + "ff0a";
  const seen: { method: string; params: unknown[] }[] = [];
  let synced = true;
  let fail: RpcError | null = null;
  const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    seen.push({ method, params });
    if (method === "getNodeStatus") return { synced } as T;
    if (method === "prepareNativeIntent") {
      if (fail) throw fail;
      return { schema_version: 1, unsigned_intent_hex: "00" } as T;
    }
    if (method === "getSlotHintsSalted") return [11, 12, 13, 14] as T;
    if (method === "getMempoolStats") return { fee_floor: 1000 } as T;
    throw new Error(method);
  };
  // 5 requests a minute per client: give each batch its own client address.
  let client = 0;
  const app = await buildServer(db, new Indexer(db, { pollMs: 1000, log: () => {} }), { trustProxy: false, native: { rpc } });
  const post = (payload: object) =>
    app.inject({ method: "POST", url: "/v1/native/prepare", payload, remoteAddress: `10.0.0.${Math.floor(client++ / 4) + 1}` });

  const ok = await post({ owner: A, action: "transfer_token", assetId: ASSET, units: "0050", recipient: B });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { plan: { schema_version: 1, unsigned_intent_hex: "00" }, slotHints: [11, 12, 13, 14], relayFloor: 1000 });
  const call = seen.find((c) => c.method === "prepareNativeIntent");
  // Canonical amount, exact field set, no parent pin.
  assert.deepEqual(call?.params, [A, { action: "transfer_token", asset_id: ASSET, units: "50", recipient: B }]);

  seen.length = 0;
  const nft = await post({ owner: A, action: "transfer_nft", collectionId: ASSET, serial: "0", recipient: B });
  assert.equal(nft.statusCode, 200);
  assert.deepEqual(seen.find((c) => c.method === "prepareNativeIntent")?.params, [A, { action: "transfer_nft", collection_id: ASSET, serial: "0", recipient: B }]);

  // Collections, mints and burns: exact planner field sets.
  const H1 = "ab".repeat(32);
  const H2 = "cd".repeat(32);
  const planned = async (payload: object) => {
    seen.length = 0;
    const r = await post(payload);
    assert.equal(r.statusCode, 200, JSON.stringify(payload));
    return seen.find((c) => c.method === "prepareNativeIntent")?.params;
  };
  assert.deepEqual(await planned({ owner: A, action: "create_collection", maximumItems: "010", metadataHash: H1 }), [A, { action: "create_collection", maximum_items: "10", metadata_hash: H1 }]);
  assert.deepEqual(await planned({ owner: A, action: "mint_nfts", collectionId: ASSET, metadataHashes: [H1] }), [A, { action: "mint_nft", collection_id: ASSET, metadata_hash: H1 }]);
  assert.deepEqual(await planned({ owner: A, action: "mint_nfts", collectionId: ASSET, metadataHashes: [H1, H2] }), [A, { action: "mint_nfts", collection_id: ASSET, metadata_hashes: [H1, H2] }]);
  assert.deepEqual(await planned({ owner: A, action: "burn_token", assetId: ASSET, units: "5" }), [A, { action: "burn_token", asset_id: ASSET, units: "5" }]);

  // Anything else is refused before the node is asked.
  seen.length = 0;
  const bad = [
    { owner: A, action: "trade", assetId: ASSET, units: "1", recipient: B },
    { owner: A, action: "create_token", wholeTokens: "100000", metadataHash: H1 },
    { owner: A, action: "list_nft", collectionId: ASSET, serial: "1" },
    { owner: A, action: "mint_nft", collectionId: ASSET, metadataHash: H1 },
    { owner: A, action: "burn_token", assetId: ASSET, units: "0" },
    { owner: A, action: "create_collection", maximumItems: "0", metadataHash: H1 },
    { owner: A, action: "create_collection", maximumItems: "1000000001", metadataHash: H1 },
    { owner: A, action: "create_collection", maximumItems: "5", metadataHash: H1.toUpperCase() },
    { owner: A, action: "mint_nfts", collectionId: ASSET, metadataHashes: [] },
    { owner: A, action: "mint_nfts", collectionId: ASSET, metadataHashes: H1 },
    { owner: A, action: "mint_nfts", collectionId: ASSET, metadataHashes: Array(21).fill(H1) },
    { owner: A, action: "mint_nfts", collectionId: ASSET, metadataHashes: [H1, "zz"] },
    { owner: A, action: "transfer_token", assetId: ASSET, units: "0", recipient: B },
    { owner: A, action: "transfer_token", assetId: ASSET, units: "18446744073709551616", recipient: B },
    { owner: A, action: "transfer_token", assetId: ASSET, units: "1.5", recipient: B },
    { owner: A, action: "transfer_token", assetId: ASSET.toUpperCase(), units: "1", recipient: B },
    { owner: A, action: "transfer_token", assetId: ASSET, units: "1", recipient: A },
    { owner: "nope", action: "transfer_token", assetId: ASSET, units: "1", recipient: B },
    { owner: A, action: "transfer_token", assetId: ASSET, units: 1, recipient: B },
  ];
  for (const p of bad) assert.equal((await post(p)).statusCode, 400, JSON.stringify(p));
  assert.equal(seen.length, 0);

  fail = new RpcError("native planning State changed; prepare the operation again", -32041);
  const changed = await post({ owner: A, action: "transfer_token", assetId: ASSET, units: "1", recipient: B });
  assert.equal(changed.statusCode, 409);
  fail = new RpcError("insufficient NOID for native fee", -32000);
  const cannot = await post({ owner: A, action: "transfer_token", assetId: ASSET, units: "1", recipient: B });
  assert.equal(cannot.statusCode, 422);
  assert.equal((cannot.json() as { error: { code: string } }).error.code, "cannot_prepare");
  fail = null;
  synced = false;
  assert.equal((await post({ owner: A, action: "transfer_token", assetId: ASSET, units: "1", recipient: B })).statusCode, 503);
  // The 6th request in a minute from one client is refused.
  synced = true;
  const codes: number[] = [];
  for (let i = 0; i < 6; i++) {
    const r = await app.inject({ method: "POST", url: "/v1/native/prepare", remoteAddress: "10.9.9.9", payload: { owner: A, action: "transfer_token", assetId: ASSET, units: "1", recipient: B } });
    codes.push(r.statusCode);
  }
  assert.deepEqual([codes.slice(0, 5).every((c) => c === 200), codes[5]], [true, 429]);
  await app.close();
});

test("submit: payments and token/NFT transfers are relayed, other intent kinds are refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noid-"));
  const db = openDb(join(dir, "t.sqlite"));
  const app = await buildServer(db, new Indexer(db, { pollMs: 1000, log: () => {} }), { trustProxy: false });
  const txid = "ab".repeat(32);
  const send = (intentHex: string) => app.inject({ method: "POST", url: "/v1/submit", payload: { intentHex, txid } });
  const native = Buffer.from("NOIDNT21").toString("hex") + "00".repeat(8);
  const trade = Buffer.from("NOIDTO21").toString("hex") + "00".repeat(8);
  // Past the encoding check (the test has no node, so the relay itself fails).
  assert.notEqual((await send("a3" + "00".repeat(8))).statusCode, 400);
  assert.notEqual((await send(native)).statusCode, 400);
  assert.equal((await send(trade)).statusCode, 400);
  assert.equal((await send("ff00")).statusCode, 400);
  await app.close();
});

test("notifications: tokens and NFTs are announced without their (creator-chosen) names", async () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noidpush-")), "t.sqlite"));
  const sent: string[] = [];
  const sender: PushSender = {
    async send(_token, title, body) {
      sent.push(`${title}|${body}`);
      return "ok";
    },
    async validate() {
      return "ok";
    },
  };
  const clock = 2_000_000;
  const n = new Notifier(db, sender, () => {}, () => clock);
  assert.deepEqual(await n.subscribe(A, TOKEN), { ok: true });
  n.onRows(20, clock, [
    { address: A, txid: "1".repeat(64), direction: "token_in", amount: 0 },
    { address: A, txid: "2".repeat(64), direction: "nft_in", amount: 0 },
    { address: A, txid: "1".repeat(64), direction: "token_in", amount: 0 },
    { address: A, txid: "3".repeat(64), direction: "contract", amount: 0 },
  ]);
  await n.drain();
  assert.deepEqual(sent, [
    "Token incoming|Someone is sending you a token. Open NOID to see it. Confirms in a few minutes.",
    "NFT incoming|Someone is sending you an NFT. Open NOID to see it. Confirms in a few minutes.",
  ]);
  for (const d of ["token_in", "nft_in"]) {
    const m = message({ address: A, txid: "4".repeat(64), direction: d, amount: 0 });
    assert.doesNotMatch(`${m.title} ${m.body}`, /\d/, "no amounts or names: nothing a token creator controls");
  }
});
