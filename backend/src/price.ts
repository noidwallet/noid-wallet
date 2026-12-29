import { readBounded } from "./http.js";
// NOID price in USD (from SafeTrade's public Peatio API, or CoinGecko's or
// CoinPaprika's mirror of it) plus exchange rates for the currencies the wallet can show
// (from a public FX feed). Display only: the wallet never uses these numbers
// to decide amounts or fees.

export interface Price {
  usd: number;
  /** NOID in naira; kept for app versions from before `rates`. */
  ngn: number | null;
  /** Units of each supported currency per 1 USD (empty when the FX feed is down). */
  rates: Record<string, number>;
  source: string;
  updatedAt: number;
}

/** Currencies the wallet can show values in (ISO 4217). USD needs no rate. */
export const FIAT_CODES = [
  "EUR", "GBP", "NGN", "CAD", "AUD", "JPY", "CNY", "INR", "BRL", "ZAR", "KES", "GHS", "EGP", "MAD", "XOF", "XAF",
  "UGX", "TZS", "TRY", "AED", "SAR", "CHF", "SEK", "NOK", "PLN", "MXN", "KRW", "SGD", "HKD", "PHP", "IDR", "PKR",
  "VND", "THB", "MYR", "RUB", "UAH", "ARS", "COP", "NZD",
] as const;

/** FX rates change slowly and the free feed asks to be called sparingly. */
const FX_TTL_MS = 60 * 60_000;
/** Rates older than this are dropped rather than shown. */
const FX_MAX_AGE_MS = 24 * 60 * 60_000;

/** Keep only supported, sane rates (units per USD). Pure; unit-tested. */
export function saneRates(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  for (const code of FIAT_CODES) {
    const v = r[code];
    if (typeof v === "number" && Number.isFinite(v) && v > 1e-3 && v < 1e6) out[code] = v;
  }
  // Naira per dollar has stayed far inside this range; outside it means a broken feed.
  if (out.NGN !== undefined && (out.NGN < 10 || out.NGN > 1e6)) delete out.NGN;
  return out;
}

type FetchJson = (url: string) => Promise<unknown>;

/** SafeTrade runs OpenDAX/Peatio; current and legacy public API bases. */
export const SAFETRADE_BASES = [
  "https://safetrade.com/api/v2/trade/public",
  "https://safe.trade/api/v2/trade/public",
  "https://safetrade.com/api/v2/peatio/public",
  "https://safe.trade/api/v2/peatio/public",
];
/**
 * Fallbacks: CoinGecko and CoinPaprika mirror SafeTrade's NOID market and
 * answer without a key. SafeTrade's own API sits behind a bot wall that
 * refuses server requests from many networks. Two mirrors, because one can
 * stop listing NOID without notice: CoinPaprika did in December 2026.
 */
export const GECKO_PRICE_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=parano1d&vs_currencies=usd&include_last_updated_at=true";
export const PAPRIKA_MARKETS_URL = "https://api.coinpaprika.com/v1/coins/noid-parano1d/markets";
/** A mirrored quote older than this is not trusted as "current". */
const MIRROR_MAX_AGE_MS = 2 * 60 * 60_000;
const FX_URL = "https://open.er-api.com/v6/latest/USD";
const USD_LIKE = new Set(["usdt", "usdc", "usd"]);

interface Market {
  id?: string;
  base_unit?: string;
  quote_unit?: string;
}

/** Anything outside this range is treated as a broken feed, not a price. */
const MIN_USD = 1e-9;
const MAX_USD = 1e6;
/** A move bigger than this from the last good price must be seen twice in a row. */
const MAX_JUMP = 0.5;

export function sanePrice(n: number | null | undefined): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= MIN_USD && n <= MAX_USD;
}

function lastPrice(tickers: Record<string, unknown>, marketId: string): number | null {
  const entry = tickers[marketId] as { ticker?: { last?: unknown }; last?: unknown } | undefined;
  const raw = entry?.ticker?.last ?? entry?.last;
  const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** NOID price in USD from Peatio markets + tickers. Pure; unit-tested. */
export function noidUsdFromPeatio(markets: unknown, tickers: unknown): number | null {
  if (!Array.isArray(markets) || !tickers || typeof tickers !== "object") return null;
  const t = tickers as Record<string, unknown>;
  const noidMarkets = (markets as Market[]).filter((m) => (m.base_unit ?? "").toLowerCase() === "noid" && m.id);
  // Prefer a direct USD-like pair; otherwise convert through quote/usdt.
  for (const m of noidMarkets) {
    if (USD_LIKE.has((m.quote_unit ?? "").toLowerCase())) {
      const p = lastPrice(t, m.id!);
      if (sanePrice(p)) return p;
    }
  }
  for (const m of noidMarkets) {
    const quote = (m.quote_unit ?? "").toLowerCase();
    const p = lastPrice(t, m.id!);
    const conv = lastPrice(t, `${quote}usdt`);
    if (p && conv && sanePrice(p * conv)) return p * conv;
  }
  return null;
}

interface PaprikaMarket {
  exchange_name?: string;
  pair?: string;
  last_updated?: string;
  quotes?: { USD?: { price?: unknown; volume_24h?: unknown } };
}

/**
 * NOID price in USD from CoinPaprika's market list: the most traded NOID
 * market quoted in the last two hours, preferring NOID/USDT. Pure; unit-tested.
 */
export function noidUsdFromPaprika(markets: unknown, now: number): number | null {
  if (!Array.isArray(markets)) return null;
  const usable = (markets as PaprikaMarket[])
    .map((m) => ({
      pair: (m.pair ?? "").toUpperCase(),
      price: Number(m.quotes?.USD?.price),
      volume: Number(m.quotes?.USD?.volume_24h) || 0,
      at: Date.parse(m.last_updated ?? ""),
    }))
    .filter((m) => m.pair.startsWith("NOID/") && sanePrice(m.price) && Number.isFinite(m.at) && now - m.at <= MIRROR_MAX_AGE_MS && m.at - now < 5 * 60_000);
  if (usable.length === 0) return null;
  usable.sort((a, b) => Number(b.pair === "NOID/USDT") - Number(a.pair === "NOID/USDT") || b.volume - a.volume);
  return usable[0]?.price ?? null;
}

/**
 * NOID price in USD from CoinGecko's simple price answer, if CoinGecko updated
 * it in the last two hours. Pure; unit-tested.
 */
export function noidUsdFromGecko(body: unknown, now: number): number | null {
  if (!body || typeof body !== "object") return null;
  const coin = (body as Record<string, unknown>).parano1d;
  if (!coin || typeof coin !== "object") return null;
  const { usd, last_updated_at: stamp } = coin as { usd?: unknown; last_updated_at?: unknown };
  if (typeof usd !== "number" || !sanePrice(usd)) return null;
  // CoinGecko counts in seconds.
  const at = typeof stamp === "number" ? stamp * 1000 : NaN;
  if (!Number.isFinite(at) || now - at > MIRROR_MAX_AGE_MS || at - now >= 5 * 60_000) return null;
  return usd;
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (noid-wallet-server)" },
    // Never follow a redirect: a hijacked price host must not steer this process anywhere.
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  }
  // Price and rate answers are small; never read an endless body.
  const body = await readBounded(res, 2 * 1024 * 1024);
  if (!body) throw new Error(`Oversized answer from ${new URL(url).host}`);
  return JSON.parse(new TextDecoder().decode(body));
}

export class PriceFeed {
  private cached: Price | null = null;
  private inflight: Promise<Price | null> | null = null;
  private retryAfter = 0;
  /** A large jump waits here until a second fetch agrees with it. */
  private suspect: number | null = null;
  private fx: { rates: Record<string, number>; at: number } | null = null;
  private fxRetryAfter = 0;
  private fxInflight: Promise<Record<string, number>> | null = null;
  /** Failed price fetches in a row: the retry wait doubles each time, up to 15 minutes. */
  private failures = 0;
  private readonly fetchJson: FetchJson;
  private readonly ttlMs: number;
  private readonly maxStaleMs: number;

  constructor(
    private readonly opts: {
      fetchJson?: FetchJson;
      ttlMs?: number;
      /** Serve the last good price this long when the sources are down. */
      maxStaleMs?: number;
      bases?: string[];
      geckoUrl?: string;
      paprikaUrl?: string;
      log?: (msg: string) => void;
      now?: () => number;
    } = {},
  ) {
    this.fetchJson = opts.fetchJson ?? defaultFetchJson;
    this.ttlMs = opts.ttlMs ?? 120_000;
    this.maxStaleMs = opts.maxStaleMs ?? 30 * 60_000;
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * Serves the cached price at once while a refresh runs in the background
   * (no request waits on a slow exchange), and only waits when nothing is
   * cached yet. After a failure it waits a minute before trying again.
   */
  async get(): Promise<Price | null> {
    const fresh = this.cached !== null && this.now() - this.cached.updatedAt < this.ttlMs;
    if (!fresh && this.now() >= this.retryAfter) {
      this.inflight ??= this.refresh().finally(() => {
        this.inflight = null;
      });
    }
    if (this.cached && this.now() - this.cached.updatedAt < this.maxStaleMs) return this.cached;
    return this.inflight ?? null;
  }

  private async refresh(): Promise<Price | null> {
    try {
      const got = await this.fetchUsd();
      let usd = got.usd;
      const last = this.cached?.usd ?? null;
      let held = false;
      // A price too old to serve is no anchor: take the new one as it is.
      const anchored = last !== null && this.now() - this.cached!.updatedAt < this.maxStaleMs;
      if (anchored && Math.abs(usd - last!) / last! > MAX_JUMP) {
        // One odd trade on a thin market should not move every wallet's display:
        // accept a big jump only when the next fetch confirms it.
        const confirmed = this.suspect !== null && Math.abs(usd - this.suspect) / this.suspect <= 0.1;
        if (!confirmed) {
          this.suspect = usd;
          usd = last;
          held = true;
          // Ask again after the usual wait, not on every request meanwhile.
          this.retryAfter = this.now() + this.ttlMs;
        } else this.suspect = null;
      } else this.suspect = null;
      const rates = await this.rates();
      const ngn = rates.NGN ? usd * rates.NGN : null;
      this.failures = 0;
      this.cached = {
        usd,
        ngn: ngn !== null && Number.isFinite(ngn) && ngn > 0 ? ngn : null,
        rates,
        source: held ? this.cached!.source : got.source,
        // A held price keeps its old time: it is not news, and it must expire
        // (maxStale) if the market really moved and no fetch confirms it.
        updatedAt: held ? this.cached!.updatedAt : this.now(),
      };
      return this.cached;
    } catch (e) {
      this.failures++;
      const waitMs = Math.min(60_000 * 2 ** (this.failures - 1), 15 * 60_000);
      this.opts.log?.(`price: ${(e as Error).message} (next try in ${Math.round(waitMs / 60_000)} min)`);
      this.retryAfter = this.now() + waitMs;
      if (this.cached && this.now() - this.cached.updatedAt < this.maxStaleMs) return this.cached;
      return null;
    }
  }

  private async fetchUsd(): Promise<{ usd: number; source: string }> {
    const errors: string[] = [];
    for (const base of this.opts.bases ?? SAFETRADE_BASES) {
      try {
        const [markets, tickers] = await Promise.all([
          this.fetchJson(`${base}/markets?limit=1000`),
          this.fetchJson(`${base}/markets/tickers`),
        ]);
        const usd = noidUsdFromPeatio(markets, tickers);
        if (usd) return { usd, source: "SafeTrade" };
        errors.push(`${new URL(base).host}: no NOID market`);
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    try {
      const usd = noidUsdFromGecko(await this.fetchJson(this.opts.geckoUrl ?? GECKO_PRICE_URL), this.now());
      if (usd) return { usd, source: "SafeTrade via CoinGecko" };
      errors.push("coingecko: no recent NOID price");
    } catch (e) {
      errors.push((e as Error).message);
    }
    try {
      const usd = noidUsdFromPaprika(await this.fetchJson(this.opts.paprikaUrl ?? PAPRIKA_MARKETS_URL), this.now());
      if (usd) return { usd, source: "SafeTrade via CoinPaprika" };
      errors.push("coinpaprika: no recent NOID market");
    } catch (e) {
      errors.push((e as Error).message);
    }
    throw new Error(errors.join("; "));
  }

  /**
   * Exchange rates on their own, for apps that fetch the NOID price
   * themselves when this server can't reach any price source.
   */
  async fxRates(): Promise<{ rates: Record<string, number>; updatedAt: number } | null> {
    this.fxInflight ??= this.rates().finally(() => {
      this.fxInflight = null;
    });
    const rates = await this.fxInflight;
    if (!this.fx || Object.keys(rates).length === 0) return null;
    return { rates, updatedAt: this.fx.at };
  }

  /** Supported FX rates, fetched at most hourly; an older copy is used while the feed is down. */
  private async rates(): Promise<Record<string, number>> {
    const now = this.now();
    if (this.fx && now - this.fx.at < FX_TTL_MS) return this.fx.rates;
    if (now >= this.fxRetryAfter) {
      try {
        const fx = (await this.fetchJson(FX_URL)) as { result?: string; rates?: unknown };
        const rates = fx?.result === "success" ? saneRates(fx.rates) : {};
        if (Object.keys(rates).length > 0) {
          this.fx = { rates, at: now };
          return rates;
        }
      } catch (e) {
        this.opts.log?.(`fx: ${(e as Error).message}`);
      }
      this.fxRetryAfter = now + 5 * 60_000;
    }
    return this.fx && now - this.fx.at < FX_MAX_AGE_MS ? this.fx.rates : {};
  }
}
