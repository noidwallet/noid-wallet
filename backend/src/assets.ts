import { blake3 } from "@noble/hashes/blake3";
import type { FastifyInstance } from "fastify";

import { clientKey, makeGate } from "./gate.js";
import { readBounded } from "./http.js";
import { rpc as nodeRpc, RpcError, type RpcMethod } from "./rpc.js";

/**
 * Parano1d v2.1 tokens and NFTs.
 *
 * The server only passes on the node's records. The app decodes and checks
 * every record itself (core/src/assets.rs), so nothing here is trusted by the
 * phone: these routes just collect pages and fetch public pictures.
 */

const ADDRESS_RE = /^o1[02-9ac-hj-np-z]{20,100}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
/** The node allows 1 to 256 records per page. */
const PAGE = 256;
/** At most this many pages per request (4,096 records); more is reported as incomplete. */
const MAX_PAGES = 16;
const MAX_METADATA_BYTES = 8192;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** Pictures kept in memory, shared by all phones (immutable, so never stale). */
const IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
/** Picture and metadata lookups that reach the media service at once, for all phones (up to 4 MB each). */
const MEDIA_GATE = { running: 8, waiting: 32, perClient: 4 };
const MARKET_CACHE_MS = 15_000;
/** Holdings of one address are reused this long (many phones may refresh at once). */
const HOLDINGS_CACHE_MS = 10_000;
const METADATA_DOMAIN = new TextEncoder().encode("Parano1d/native-metadata/v1\0");
const IMAGE_DOMAIN = new TextEncoder().encode("Parano1d/native-image/v1\0");

/** BLAKE3(domain || bytes) as hex, the official content hash. */
export function contentHash(domain: Uint8Array, bytes: Uint8Array): string {
  const all = new Uint8Array(domain.length + bytes.length);
  all.set(domain);
  all.set(bytes, domain.length);
  return Buffer.from(blake3(all)).toString("hex");
}
export const mediaDomains = { metadata: METADATA_DOMAIN, image: IMAGE_DOMAIN };

interface NodeHolding {
  root: string;
  kind: number;
  opening_hex: string;
  dependency_hex: string | null;
  slot_index: number;
  creation_id: string;
  amount_micronoid: string;
  /** Quoted by parseNodeJson (u64). */
  unlock_height: string;
  reserved?: boolean;
}
interface NodeHoldingsPage {
  owner: string;
  key_index: number | null;
  height: number;
  block_hash: string;
  state_root: string;
  holdings: NodeHolding[];
  next: { owner: string; height: number; block_hash: string; after_root: string | null; from_slot: number } | null;
}
interface NodeMarket {
  height: number;
  block_hash: string;
  state_root: string;
  item: { key: string; primary: NodeHolding; related: NodeHolding[] } | null;
}

export interface AssetDeps {
  rpc?: <T>(method: RpcMethod, params?: unknown[]) => Promise<T>;
  fetch?: typeof fetch;
  /** Public media service (names and pictures), e.g. https://tradedata.parano1d.org/. Unset: off. */
  mediaOrigin?: string;
  now?: () => number;
}

function holding(h: NodeHolding) {
  return {
    root: h.root,
    kind: h.kind,
    openingHex: h.opening_hex,
    dependencyHex: h.dependency_hex ?? null,
    slotIndex: h.slot_index,
    // The node writes these as strings already; keep them exact.
    creationId: String(h.creation_id),
    amountMicronoid: String(h.amount_micronoid),
    unlockHeight: String(h.unlock_height),
    reserved: h.reserved === true,
  };
}

function fail(status: number, code: string, message: string) {
  return Object.assign(new Error(message), { statusCode: status, code });
}

/** Node from before v2.1: it doesn't know these methods. */
function unsupported(e: unknown): boolean {
  return e instanceof RpcError && (e.rpcCode === -32601 || /method not found/i.test(e.message));
}

export function validMediaOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  const o = origin.trim();
  // https, a host, optional port, and "/" as the path (like the official wallet).
  return /^https:\/\/[a-z0-9.-]+(:\d{1,5})?\/$/i.test(o) ? o : undefined;
}

export function registerAssetRoutes(app: FastifyInstance, deps: AssetDeps = {}) {
  const call = deps.rpc ?? (<T>(m: RpcMethod, p?: unknown[]) => nodeRpc<T>(m, p ?? []));
  const get = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const origin = validMediaOrigin(deps.mediaOrigin);

  /** Everything an address holds, in one consistent State (restarts if a block lands mid-way). */
  const readHoldings = async (a: string) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        let cursor: NodeHoldingsPage["next"] = null;
        let first: NodeHoldingsPage | null = null;
        const holdings: ReturnType<typeof holding>[] = [];
        let complete = true;
        let restarted = false;
        try {
          for (let page = 0; page < MAX_PAGES; page++) {
            const p: NodeHoldingsPage = await call<NodeHoldingsPage>("getNativeHoldings", [a, cursor, PAGE]);
            if (!first) first = p;
            else if (p.height !== first.height || p.block_hash !== first.block_hash || p.state_root !== first.state_root) {
              restarted = true;
              break;
            }
            holdings.push(...p.holdings.map(holding));
            cursor = p.next;
            if (!cursor) break;
            if (page === MAX_PAGES - 1) complete = false;
          }
        } catch (e) {
          if (unsupported(e)) throw fail(404, "assets_unsupported", "This wallet server does not support tokens yet.");
          // -32041: State changed between pages. Start again from the first page.
          if (e instanceof RpcError && e.rpcCode === -32041) continue;
          throw e;
        }
        if (restarted || !first) continue;
        return {
          owner: first.owner,
          height: first.height,
          blockHash: first.block_hash,
          stateRoot: first.state_root,
          holdings,
          complete,
        };
      }
      throw fail(503, "busy", "The chain moved while reading. Try again.");
  };
  const holdingsCache = new Map<string, { at: number; p: ReturnType<typeof readHoldings> }>();
  app.get<{ Params: { address: string } }>(
    "/v1/address/:address/assets",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req) => {
      const a = req.params.address.trim();
      if (!ADDRESS_RE.test(a)) throw fail(400, "bad_request", "That is not a valid NOID address.");
      let entry = holdingsCache.get(a);
      if (!entry || now() - entry.at > HOLDINGS_CACHE_MS) {
        const p = readHoldings(a);
        entry = { at: now(), p };
        if (holdingsCache.size > 2000) holdingsCache.clear();
        holdingsCache.set(a, entry);
        p.catch(() => {
          if (holdingsCache.get(a)?.p === p) holdingsCache.delete(a);
        });
      }
      return entry.p;
    },
  );

  // A token's definition and market. Shared by every phone holding it, so cached briefly.
  const markets = new Map<string, { at: number; p: Promise<NodeMarket> }>();
  app.get<{ Params: { assetId: string } }>(
    "/v1/asset/:assetId",
    { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } },
    async (req) => {
    const id = req.params.assetId.toLowerCase();
    if (!DIGEST_RE.test(id)) throw fail(400, "bad_request", "Invalid token ID.");
    let entry = markets.get(id);
    if (!entry || now() - entry.at > MARKET_CACHE_MS) {
      const p = call<NodeMarket>("getNativeMarket", [id]);
      entry = { at: now(), p };
      if (markets.size > 2000) markets.clear();
      markets.set(id, entry);
      p.catch(() => {
        if (markets.get(id)?.p === p) markets.delete(id);
      });
    }
    let m: NodeMarket;
    try {
      m = await entry.p;
    } catch (e) {
      if (unsupported(e)) throw fail(404, "assets_unsupported", "This wallet server does not support tokens yet.");
      throw e;
    }
    return {
      height: m.height,
      blockHash: m.block_hash,
      stateRoot: m.state_root,
      item: m.item ? { key: m.item.key, primary: holding(m.item.primary), related: m.item.related.map(holding) } : null,
    };
    },
  );

  // Public names and pictures. Fetched here so phones never contact another
  // service; the phone checks every file against the hash committed in State.
  // Kept only after the content hash matches, so one bad answer from the
  // media service is never served again. Concurrent requests share one fetch.
  const images = new Map<string, Uint8Array>();
  let imageBytes = 0;
  const metadata = new Map<string, string>();
  const inflight = new Map<string, Promise<Uint8Array>>();
  // Unpublished files are remembered briefly, so repeated requests for them
  // don't each reach the media service (which could rate-limit this server).
  const missing = new Map<string, number>();
  const MISSING_MS = 5 * 60_000;
  const once = (key: string, run: () => Promise<Uint8Array>) => {
    const miss = missing.get(key);
    if (miss !== undefined && now() - miss < MISSING_MS) {
      return Promise.reject(fail(404, "media_missing", "This token has no published picture or details."));
    }
    let p = inflight.get(key);
    if (!p) {
      p = run()
        .catch((e: unknown) => {
          if ((e as { code?: string }).code === "media_missing") {
            if (missing.size > 10_000) missing.clear();
            missing.set(key, now());
          }
          throw e;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    return p;
  };

  // A total cap on lookups in flight, so many addresses together can't make
  // the server hold hundreds of large downloads at once. Cached files skip it.
  const mediaGate = makeGate(MEDIA_GATE);
  const gated = async (client: string, key: string, run: () => Promise<Uint8Array>): Promise<Uint8Array> => {
    const r = await mediaGate.run(client, () => once(key, run));
    if (!r) throw fail(503, "busy", "The wallet server is busy. Try again in a moment.");
    return r.value;
  };

  const media = async (path: string, max: number): Promise<Uint8Array> => {
    if (!origin) throw fail(404, "media_disabled", "This wallet server does not serve token pictures.");
    let res: Response;
    try {
      res = await get(origin + path, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch {
      throw fail(503, "media_unavailable", "Token pictures are not available right now.");
    }
    if (!res.ok) await res.body?.cancel().catch(() => {});
    if (res.status === 404) throw fail(404, "media_missing", "This token has no published picture or details.");
    if (!res.ok) throw fail(503, "media_unavailable", "Token pictures are not available right now.");
    const body = await readBounded(res, max);
    if (!body) throw fail(502, "media_too_large", "The token's file is too large.");
    return body;
  };

  app.get<{ Params: { hash: string } }>(
    "/v1/media/metadata/:hash",
    { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const hash = req.params.hash.toLowerCase();
      if (!DIGEST_RE.test(hash)) throw fail(400, "bad_request", "Invalid metadata ID.");
      let text = metadata.get(hash);
      if (text === undefined) {
        const bytes = await gated(clientKey(req.ip), `m:${hash}`, () => media(`metadata/${hash}.json`, MAX_METADATA_BYTES));
        text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        // The official service stores the canonical bytes, so their hash is the ID.
        if (contentHash(METADATA_DOMAIN, bytes) === hash) {
          if (metadata.size > 5000) metadata.clear();
          metadata.set(hash, text);
        }
      }
      return { hash, text };
    },
  );

  app.get<{ Params: { hash: string } }>(
    "/v1/media/image/:hash",
    { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const hash = req.params.hash.toLowerCase();
      if (!DIGEST_RE.test(hash)) throw fail(400, "bad_request", "Invalid picture ID.");
      let png = images.get(hash);
      if (!png) {
        png = await gated(clientKey(req.ip), `i:${hash}`, () => media(`images/${hash}.png`, MAX_IMAGE_BYTES));
        if (contentHash(IMAGE_DOMAIN, png) !== hash) {
          throw fail(502, "media_unavailable", "Token pictures are not available right now.");
        }
        if (!images.has(hash)) {
          if (imageBytes + png.byteLength > IMAGE_CACHE_BYTES) {
            images.clear();
            imageBytes = 0;
          }
          images.set(hash, png);
          imageBytes += png.byteLength;
        }
      }
      reply.header("content-type", "image/png");
      reply.header("x-content-type-options", "nosniff");
      reply.header("cache-control", "public, max-age=86400");
      return reply.send(Buffer.from(png));
    },
  );

  return { mediaEnabled: !!origin };
}
