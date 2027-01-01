import Fastify, { LogController, type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { randomBytes } from "node:crypto";

import { clientKey, makeGate } from "./gate.js";
export { clientKey } from "./gate.js";
import { registerAssetRoutes, type AssetDeps } from "./assets.js";
import { registerHeaderRoutes, type HeaderDeps } from "./headers.js";
import { registerNativeRoutes, type NativeDeps } from "./native.js";
import { registerTradeRoutes, type TradeDeps } from "./trade.js";
import { registerPublishRoutes, type Publisher } from "./publish.js";
import type { Db } from "./db.js";
import type { Indexer } from "./indexer.js";
import type { PriceFeed } from "./price.js";
import { PUSH_TOKEN_RE, type Notifier } from "./push.js";
import {
  rpc,
  RpcError,
  type ChainInfo,
  type MempoolStats,
  type NodeStatus,
  type SlotInfo,
  type TxInfo,
} from "./rpc.js";

const ADDRESS_RE = /^o1[02-9ac-hj-np-z]{20,100}$/;
const TXID_RE = /^[0-9a-f]{64}$/;
/** "NOIDNT21": a native token/NFT operation (noid_tx native_assets/wire.rs). */
const NATIVE_INTENT_HEX_MAGIC = Buffer.from("NOIDNT21").toString("hex");
/** submitTxIntent decodes at most 303,495 bytes; hex doubles that. */
const MAX_INTENT_HEX = 303_495 * 2;
/** Default request body cap (bytes): enough for 200 addresses in /v1/addresses/used. */
const SMALL_BODY = 32 * 1024;

function badRequest(message: string) {
  return Object.assign(new Error(message), { statusCode: 400, code: "bad_request" });
}

export type SubmitOutcome =
  | { kind: "accepted" }
  | { kind: "rejected"; code: string; message: string; retryable: boolean };

/**
 * Map the node's mempool rejection to a stable code. Matches the exact error
 * variants from noid_mempool/src/error.rs and noid_chain ConsensusError, not
 * loose keywords, so permanent failures are never retried.
 */
export function classifySubmitError(message: string): SubmitOutcome {
  const m = message.trim();
  if (m.startsWith("already admitted")) return { kind: "accepted" };
  if (m.includes("BelowMinFee"))
    return { kind: "rejected", code: "fee_too_low", retryable: true, message: "The network fee rose while you were sending." };
  if (m.includes("BadEpochAnchor"))
    return { kind: "rejected", code: "stale_anchor", retryable: true, message: "A new block arrived while the proof was forging." };
  if (m.includes("SlotConflict"))
    return {
      kind: "rejected",
      code: "stale_inputs",
      retryable: true,
      message: "Some of your coins are already being spent by another pending transaction.",
    };
  if (m.includes("BadStateRoot"))
    return {
      kind: "rejected",
      code: "inputs_spent",
      retryable: false,
      message: "These coins are already spent. Refresh your wallet and try again.",
    };
  if (m.startsWith("invalid auth authorization") && m.includes("authorization profile changed"))
    // Parano1d v2.1 activated while this payment was being checked: build it again.
    return { kind: "rejected", code: "stale_anchor", retryable: true, message: "The network upgraded while you were sending. Try again." };
  if (m.startsWith("invalid auth authorization"))
    // Shown word for word by NOID 1.0.1, whose proofs stop working at the v2.1 upgrade.
    return {
      kind: "rejected",
      code: "rejected",
      retryable: false,
      message: "The network did not accept this payment's proof. If you use NOID 1.0.1 or older, update from noidusa.com.",
    };
  if (m.startsWith("mempool full") || m.startsWith("mempool byte cap"))
    return { kind: "rejected", code: "busy", retryable: false, message: "The network is busy. Try again in a minute." };
  return { kind: "rejected", code: "rejected", retryable: false, message: "The network rejected the transaction." };
}

/** Pending in the mempool or already in a block? */
async function txKnown(txid: string): Promise<boolean> {
  if (await rpc<unknown | null>("getMempoolEntry", [txid])) return true;
  return (await rpc<TxInfo | null>("getTx", [txid])) !== null;
}

/** Rate-limit key: IPv4 as is, IPv6 by its /64 network (one customer's block). */
function intParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw badRequest("Invalid number in query.");
  return Math.min(Math.max(Number(raw), min), max);
}

export async function buildServer(
  db: Db,
  indexer: Indexer,
  opts: {
    trustProxy: boolean;
    price?: PriceFeed | null;
    notifier?: Notifier | null;
    app?: { latest?: string; min?: string };
    assets?: AssetDeps;
    headers?: HeaderDeps;
    native?: NativeDeps;
    trade?: TradeDeps;
    publisher?: Publisher | null;
  },
): Promise<FastifyInstance> {
  // Only trust X-Forwarded-For from the local reverse proxy (Caddy).
  const app = Fastify({
    // No per-request logs: they would tie client IPs to the addresses they look up.
    logger: { level: "warn" },
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: opts.trustProxy ? "127.0.0.1" : false,
    // Small by default: every route whose real body is tiny gets this, so a
    // stalled large body can't make the server hold memory for it. The routes
    // that need more (/v1/submit, /v1/publish) raise it for themselves.
    bodyLimit: SMALL_BODY,
    // The whole request (an upload of up to about 9 MB included) must arrive
    // within 2 minutes, so a slow trickle can't hold a place for ever.
    requestTimeout: 120_000,
  });
  // Many phones share one public IP on mobile networks (CGNAT), so limits are
  // generous and also keyed on the app's random install id.
  await app.register(rateLimit, {
    max: 900,
    timeWindow: "1 minute",
    // Keyed on the client IP only (IPv6 grouped by /64). The app's install id
    // is client-chosen, so it must never widen a limit.
    keyGenerator: (req) => clientKey(req.ip),
  });

  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number; code?: string };
    if (e instanceof RpcError) {
      req.log.warn({ err: e.message }, "node rpc error");
      reply.code(502).send({ error: { code: "node_error", message: "The wallet server's node returned an error." } });
      return;
    }
    if (e.name === "TimeoutError" || (e as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED") {
      reply.code(503).send({ error: { code: "node_unavailable", message: "The wallet server cannot reach its node right now." } });
      return;
    }
    const status = e.statusCode ?? 500;
    if (status >= 500) req.log.error(e);
    reply.code(status).send({ error: { code: e.code ?? "error", message: status >= 500 ? "Server error." : e.message } });
  });

  const address = (raw: string) => {
    const a = raw.trim();
    if (!ADDRESS_RE.test(a)) throw badRequest("That is not a valid NOID address.");
    return a;
  };

  app.get("/healthz", async () => ({ ok: true }));

  const assets = registerAssetRoutes(app, opts.assets);
  registerHeaderRoutes(app, opts.headers);
  registerNativeRoutes(app, opts.native);
  registerTradeRoutes(app, opts.trade);
  if (opts.publisher) registerPublishRoutes(app, opts.publisher);

  // Every phone polls /v1/status: answer from a 2-second cache so a burst of
  // requests can't flood the node's RPC (which the indexer also needs).
  let statusCache: { at: number; p: Promise<[ChainInfo, NodeStatus, MempoolStats]> } | null = null;
  const nodeStatus = () => {
    const now = Date.now();
    if (!statusCache || now - statusCache.at > 2_000) {
      const p = Promise.all([rpc<ChainInfo>("getChainInfo"), rpc<NodeStatus>("getNodeStatus"), rpc<MempoolStats>("getMempoolStats")]);
      statusCache = { at: now, p };
      p.catch(() => {
        if (statusCache?.p === p) statusCache = null;
      });
    }
    return statusCache.p;
  };

  app.get("/v1/status", async () => {
    const [chain, node, mempool] = await nodeStatus();
    return {
      height: chain.height,
      synced: node.synced,
      syncStage: node.sync_stage,
      peers: node.p2p_connected_peers ?? null,
      activeSlotCount: chain.active_slot_count,
      logSlots: chain.log_slots,
      relayFloor: mempool.fee_floor,
      mempool: { size: mempool.size, capacity: mempool.capacity },
      indexer: { indexedHeight: indexer.indexedHeight, healthy: indexer.lastError === null },
      features: { price: !!opts.price, push: !!opts.notifier, assets: true, media: assets.mediaEnabled, headers: true, nativeSend: true, nativeActions: true, trade: true, publish: !!opts.publisher?.enabled },
      ...(opts.app?.latest || opts.app?.min ? { app: { latest: opts.app.latest ?? null, min: opts.app.min ?? null } } : {}),
    };
  });

  /** NOID price for display (USD from SafeTrade, NGN via a public FX rate). */
  app.get("/v1/price", async (_req, reply) => {
    const p = opts.price ? await opts.price.get() : null;
    if (!p) {
      reply.code(503);
      return { error: { code: "price_unavailable", message: "The NOID price is not available right now." } };
    }
    // Age by the server's own clock, so a phone with a wrong clock still knows how fresh it is.
    return { ...p, ageMs: Math.max(0, Date.now() - p.updatedAt) };
  });

  /**
   * Exchange rates only (units per 1 USD). Price sources often refuse requests
   * from data centres; the app then gets the NOID price itself and the rates here.
   */
  app.get("/v1/fx", async (_req, reply) => {
    const fx = opts.price ? await opts.price.fxRates() : null;
    if (!fx) {
      reply.code(503);
      return { error: { code: "fx_unavailable", message: "Exchange rates are not available right now." } };
    }
    return { ...fx, ageMs: Math.max(0, Date.now() - fx.updatedAt) };
  });

  const pushBody = (body: { address?: string; token?: string } | undefined) => {
    if (!opts.notifier) throw Object.assign(new Error("Notifications are not set up on this server."), { statusCode: 404, code: "push_disabled" });
    const token = String(body?.token ?? "");
    if (!PUSH_TOKEN_RE.test(token)) throw badRequest("Invalid notification token.");
    return { notifier: opts.notifier, a: address(String(body?.address ?? "")), token };
  };

  app.post<{ Body: { address?: string; token?: string } }>(
    "/v1/push/subscribe",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } }, bodyLimit: 2048 },
    async (req, reply) => {
      const { notifier, a, token } = pushBody(req.body);
      const r = await notifier.subscribe(a, token, clientKey(req.ip));
      if (!r.ok) {
        reply.code(r.status);
        return { error: { code: "push_refused", message: r.message } };
      }
      return { ok: true };
    },
  );

  app.post<{ Body: { address?: string; token?: string } }>(
    "/v1/push/unsubscribe",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } }, bodyLimit: 2048 },
    async (req) => {
      const { notifier, a, token } = pushBody(req.body);
      notifier.unsubscribe(a, token);
      return { ok: true };
    },
  );

  /**
   * Which of these addresses have any history (up to 200 at once). Used by
   * "Find gifts" to check a whole day of gift addresses in one request.
   */
  app.post<{ Body: { addresses?: unknown } }>(
    "/v1/addresses/used",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (req) => {
      const raw = req.body?.addresses;
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) throw badRequest("Send between 1 and 200 addresses.");
      const list = [...new Set(raw.map((a) => address(String(a))))];
      const marks = list.map(() => "?").join(",");
      const rows = db.prepare(`SELECT DISTINCT address FROM address_txs WHERE address IN (${marks})`).all(...list) as {
        address: string;
      }[];
      return { used: rows.map((r) => r.address) };
    },
  );

  /** Live coins of one address, straight from the node's verified State. */
  app.get<{ Params: { address: string } }>("/v1/address/:address/utxos", async (req) => {
    const a = address(req.params.address);
    const slots = await rpc<SlotInfo[]>("getSlotsByOwner", [a]);
    const utxos = slots
      .filter((s) => !s.empty)
      // creationId stays a decimal string: mined coins exceed 2^53.
      .map((s) => ({ slotIndex: s.slot_index, value: s.value, creationId: String(s.creation_id) }));
    return { address: a, balance: utxos.reduce((sum, u) => sum + u.value, 0), utxos };
  });

  /** Everything the phone needs to build and prove one transaction. */
  app.post<{ Body: { outputs?: number } }>(
    "/v1/prepare",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } }, bodyLimit: 1024 },
    async (req, reply) => {
      // A node that is behind would hand out spent coins and an old anchor.
      const [, node] = await nodeStatus();
      if (!node.synced) {
        reply.code(503);
        return { error: { code: "node_unavailable", message: "The wallet server's node is still catching up. Try again in a minute." } };
      }
      // Up to 3: recipient, NOID wallet fee and change.
      const outputs = Math.min(Math.max(Number(req.body?.outputs ?? 2) || 2, 1), 3);
      const salt = randomBytes(16).toString("hex");
      const [anchor, hints, chain, mempool] = await Promise.all([
        rpc<string>("getEpochAnchor"),
        rpc<number[]>("getSlotHintsSalted", [outputs + 2, salt]),
        rpc<ChainInfo>("getChainInfo"),
        rpc<MempoolStats>("getMempoolStats"),
      ]);
      return {
        epochAnchorHex: anchor,
        slotHints: hints,
        height: chain.height,
        activeSlotCount: chain.active_slot_count,
        logSlots: chain.log_slots,
        relayFloor: mempool.fee_floor,
      };
    },
  );

  /**
   * Relay a finished intent. Idempotent: resubmitting the same intent (same
   * txid) after a lost response returns success, never a second payment.
   */
  // Submits held open at once: each can take the node up to 90 s. No line:
  // the phone retries a busy answer.
  const submitGate = makeGate({ running: 16, waiting: 0, perClient: 6 });
  app.post<{ Body: { intentHex?: string; txid?: string } }>(
    "/v1/submit",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } }, bodyLimit: MAX_INTENT_HEX + 4096 },
    async (req, reply) => {
      const done = await submitGate.run(clientKey(req.ip), async () => {
        const hex = String(req.body?.intentHex ?? "").trim().toLowerCase();
        const txid = String(req.body?.txid ?? "").trim().toLowerCase();
        // A payment (paged spend, marker 0xa3) or a token/NFT transfer
        // ("NOIDNT21", NOID 1.2). Trade policies and contracts aren't sent from NOID.
        const kindOk = hex.startsWith("a3") || hex.startsWith(NATIVE_INTENT_HEX_MAGIC);
        if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0 || !kindOk || hex.length > MAX_INTENT_HEX) {
          throw badRequest("Invalid transaction encoding.");
        }
        if (!TXID_RE.test(txid)) throw badRequest("Invalid transaction ID.");
        try {
          const accepted = await rpc<string>("submitTxIntent", [hex], 90_000);
          if (accepted !== txid) req.log.warn({ accepted, txid }, "node txid differs from client txid");
          return { txid: accepted };
        } catch (e) {
          // Only a JSON-RPC error body is a real answer about this transaction.
          // An HTTP-level failure (overload, restart) may come after the node
          // accepted it, so it is handled like a timeout below.
          if (e instanceof RpcError && !e.transport) {
            const outcome = classifySubmitError(e.message);
            if (outcome.kind === "accepted") return { txid, already: true };
            // Any refusal of a resubmit can mean our own earlier submit already got
            // in (the node checks fee and anchor before spent inputs): never call a
            // known transaction "refused", or the phone would free its coins. If
            // that check itself fails, the answer is "unknown", never "refused".
            let known: boolean;
            try {
              known = await txKnown(txid);
            } catch {
              reply.code(503);
              return { error: { code: "unknown_status", message: "The network did not answer in time. Your wallet is checking whether it went through." } };
            }
            if (known) return { txid, already: true };
            req.log.warn({ reason: e.message.slice(0, 300) }, "submit rejected");
            reply.code(422);
            return { error: { code: outcome.code, message: outcome.message, retryable: outcome.retryable } };
          }
          // Timeout or node unreachable: the node may still have admitted it.
          if (await txKnown(txid).catch(() => false)) return { txid, already: true };
          reply.code(503);
          return { error: { code: "unknown_status", message: "The network did not answer in time. Your wallet is checking whether it went through." } };
        }
      });
      if (!done) {
        reply.code(503);
        return { error: { code: "busy", message: "The wallet server is busy. Try again in a moment.", retryable: true } };
      }
      return done.value;
    },
  );

  app.get<{ Params: { txid: string } }>("/v1/tx/:txid", async (req) => {
    const txid = req.params.txid.toLowerCase();
    if (!TXID_RE.test(txid)) throw badRequest("Invalid transaction ID.");
    const pending = await rpc<unknown | null>("getMempoolEntry", [txid]);
    if (pending) return { txid, status: "pending" };
    const [info, chain] = await Promise.all([rpc<TxInfo | null>("getTx", [txid]), rpc<ChainInfo>("getChainInfo")]);
    if (info) {
      return { txid, status: "confirmed", height: info.height, blockHash: info.block_hash, confirmations: chain.height - info.height + 1 };
    }
    const row = db
      .prepare("SELECT t.height AS height, b.hash AS hash FROM txs t JOIN blocks b ON b.height = t.height WHERE t.txid = ?")
      .get(txid) as { height: number; hash: string } | undefined;
    // Only while that block is still in the chain the node follows (not after a reorg or a resync).
    if (row && (await rpc<string | null>("getBlockHash", [row.height]).catch(() => null)) === row.hash) {
      return { txid, status: "confirmed", height: row.height, blockHash: row.hash, confirmations: chain.height - row.height + 1 };
    }
    return { txid, status: "unknown" };
  });

  /**
   * History, newest first. Cursor `before` is "<height>:<txid>" from the previous page.
   * Received token and NFT rows (token_in / nft_in) only with `native=1`: older
   * apps refuse a page holding a row kind they don't know.
   */
  app.get<{ Params: { address: string }; Querystring: { before?: string; limit?: string; native?: string } }>(
    "/v1/address/:address/history",
    async (req) => {
      const a = address(req.params.address);
      const limit = intParam(req.query.limit, 30, 1, 50);
      const native = req.query.native === "1";
      let rows: { height: number; txid: string }[];
      const select =
        "SELECT a.txid, a.height, a.time, a.direction, a.amount, a.fee, a.wallet_fee AS walletFee, a.counterparty, b.hash AS blockHash" +
        (native ? ", a.item_id AS itemId, a.item_units AS itemUnits, a.item_count AS itemCount" : "") +
        " FROM address_txs a LEFT JOIN blocks b ON b.height = a.height";
      const only = native ? "" : " AND a.direction NOT IN ('token_in', 'nft_in')";
      if (req.query.before) {
        const m = /^(\d+):([0-9a-f]{64})$/.exec(req.query.before);
        if (!m) throw badRequest("Invalid history cursor.");
        const h = Number(m[1]);
        // Two index-ordered parts instead of one OR (which made SQLite sort):
        // the rest of the cursor's block, then the older blocks.
        const same = db
          .prepare(`${select} WHERE a.address = ?${only} AND a.height = ? AND a.txid > ? ORDER BY a.txid ASC LIMIT ?`)
          .all(a, h, m[2], limit) as typeof rows;
        const older =
          same.length < limit
            ? (db
                .prepare(`${select} WHERE a.address = ?${only} AND a.height < ? ORDER BY a.height DESC, a.txid ASC LIMIT ?`)
                .all(a, h, limit - same.length) as typeof rows)
            : [];
        rows = [...same, ...older];
      } else {
        rows = db.prepare(`${select} WHERE a.address = ?${only} ORDER BY a.height DESC, a.txid ASC LIMIT ?`).all(a, limit) as typeof rows;
      }
      const last = rows[rows.length - 1];
      const oldest = db.prepare("SELECT MIN(height) AS h FROM blocks").get() as { h: number | null };
      return {
        address: a,
        items: rows,
        nextBefore: rows.length === limit && last ? `${last.height}:${last.txid}` : null,
        indexedFrom: oldest.h,
      };
    },
  );

  return app;
}
