import type { FastifyInstance } from "fastify";

import { clientKey, makeGate } from "./gate.js";
import { address, badRequest, id, u64 } from "./native.js";
import { rpc as nodeRpc, RpcError, type NodeStatus, type RpcMethod } from "./rpc.js";

/**
 * Trades: buying or selling a token for NOID in the chain's own markets.
 *
 * The node's planner (`prepareNativeIntent`, action `trade`, Parano1d v2.1)
 * builds an unsigned trade for the phone's address. Like token transfers, it
 * reads State and the mempool only: it never touches the node's own wallet,
 * and it signs nothing. The phone decodes the plan itself and checks every
 * field before it signs: that the output and any refund go to its own
 * address, the token and side, the amount, its own minimum output, the fee
 * limit and the validity window. Nothing served here is trusted by the phone.
 *
 * The phone always names its own minimum output and its own last valid
 * block. Left out, the node would pick them (its quote less 1%, and 3
 * blocks), so this route refuses a request without them and never sends the
 * node's slippage setting.
 */

/**
 * Planning a trade takes the node's chain write lock for a moment (it
 * snapshots the next block), so one runs at a time and a client holds one place.
 */
const TRADE_GATE = { running: 1, waiting: 6, perClient: 1 };
/** Block heights fit easily; this only keeps junk out of the node. */
const MAX_HEIGHT = 0xffff_ffff;

export interface TradeDeps {
  rpc?: <T>(method: RpcMethod, params?: unknown[], timeoutMs?: number) => Promise<T>;
}

type Body = {
  owner?: unknown;
  assetId?: unknown;
  side?: unknown;
  grossInput?: unknown;
  minimumOutput?: unknown;
  validUntil?: unknown;
};

export interface TradeRequest {
  action: "trade";
  asset_id: string;
  buy: boolean;
  gross_input: string;
  minimum_output: string;
  valid_until: number;
}

/** The planner request, built only from checked fields (the node rejects unknown ones). */
export function tradeRequest(body: Body): { owner: string; request: TradeRequest } {
  const owner = address(body.owner, "The trader");
  const asset_id = id(body.assetId, "The token ID");
  if (body.side !== "buy" && body.side !== "sell") throw badRequest("The side must be buy or sell.");
  // Buying: micro-NOID to spend at most. Selling: token units to sell.
  const gross_input = u64(body.grossInput, "The amount", 1n);
  const minimum_output = u64(body.minimumOutput, "The minimum to receive", 1n);
  const until = body.validUntil;
  if (typeof until !== "number" || !Number.isInteger(until) || until < 1 || until > MAX_HEIGHT) {
    throw badRequest("The last valid block must be a block height.");
  }
  return { owner, request: { action: "trade", asset_id, buy: body.side === "buy", gross_input, minimum_output, valid_until: until } };
}

export interface TradeRefusal {
  status: number;
  code: string;
  message: string;
}

/**
 * Why the node would not plan the trade, as a code the app has its own words
 * for. Matched on the planner's wording (noid_rpc native/planner.rs, v2.1.0);
 * wording this does not know becomes the general "cannot_prepare".
 */
export function tradeRefusal(e: RpcError): TradeRefusal {
  const text = e.message;
  if (e.rpcCode === -32041 || /State changed/i.test(text)) {
    return { status: 409, code: "state_changed", message: "A new block arrived while preparing. Try again." };
  }
  const known: [RegExp, string, string][] = [
    [/insufficient NOID/i, "insufficient_noid", "There is not enough NOID for this trade and its network fee."],
    [/insufficient unlocked token balance/i, "insufficient_tokens", "There are not enough of this token to sell."],
    [/market is unavailable/i, "market_unavailable", "This token has no market right now."],
    [/no executable fill/i, "no_fill", "This trade would not fill right now."],
    [/below the approved minimum/i, "below_minimum", "The price moved: the trade would give less than your minimum."],
    [/expiry must be within/i, "bad_expiry", "The last valid block is too far away or already past."],
  ];
  for (const [pattern, code, message] of known) {
    if (pattern.test(text)) return { status: 422, code, message };
  }
  return { status: 422, code: "cannot_prepare", message: "The node could not prepare this trade." };
}

export function registerTradeRoutes(app: FastifyInstance, deps: TradeDeps = {}) {
  const call = deps.rpc ?? (<T>(m: RpcMethod, p?: unknown[], t?: number) => nodeRpc<T>(m, p ?? [], t));
  const gate = makeGate(TRADE_GATE);

  app.post<{ Body: Body }>(
    "/v1/trade/prepare",
    // A swap needs one plan, and one more if a block arrives meanwhile. The
    // app's live quote is its own arithmetic, not this route.
    { config: { rateLimit: { max: 6, timeWindow: "1 minute" } }, bodyLimit: 2048 },
    async (req, reply) => {
      const { owner, request } = tradeRequest(req.body ?? {});
      const done = await gate.run(clientKey(req.ip), async () => {
        // A node that is behind would quote an old market and an old anchor.
        const node = await call<NodeStatus>("getNodeStatus");
        if (!node.synced) {
          reply.code(503);
          return { error: { code: "node_unavailable", message: "The wallet server's node is still catching up. Try again in a minute." } };
        }
        try {
          return { plan: await call<unknown>("prepareNativeIntent", [owner, request], 60_000) };
        } catch (e) {
          if (e instanceof RpcError && !e.transport) {
            const refusal = tradeRefusal(e);
            // The planner's own words go to the log only; the app shows its own text.
            req.log.info({ reason: e.message.slice(0, 200), code: refusal.code }, "trade plan refused");
            reply.code(refusal.status);
            return { error: { code: refusal.code, message: refusal.message } };
          }
          throw e;
        }
      });
      if (!done) {
        reply.code(503);
        return { error: { code: "busy", message: "The wallet server is busy. Try again in a moment." } };
      }
      return done.value;
    },
  );
}
