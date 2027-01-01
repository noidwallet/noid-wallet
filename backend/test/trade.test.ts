import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDb } from "../src/db.js";
import { Indexer } from "../src/indexer.js";
import { RpcError } from "../src/rpc.js";
import { buildServer } from "../src/server.js";
import { tradeRefusal, tradeRequest } from "../src/trade.js";

const A = "o1wrznmh6td3mgg9mu0a3kkxxn2lnfu827uykrnpaa90mex8su9zcs5sjxrk";
const ASSET = "26dd19b5" + "0".repeat(52) + "ff0a";
const GOOD = { owner: A, assetId: ASSET, side: "buy", grossInput: "1000000", minimumOutput: "5", validUntil: 437400 };

test("trade request: exact planner fields, and the phone's own minimum and last block are required", () => {
  assert.deepEqual(tradeRequest(GOOD), {
    owner: A,
    request: { action: "trade", asset_id: ASSET, buy: true, gross_input: "1000000", minimum_output: "5", valid_until: 437400 },
  });
  // Selling, and canonical numbers (the node refuses leading zeros).
  assert.deepEqual(tradeRequest({ ...GOOD, side: "sell", grossInput: "0050", minimumOutput: "007" }).request, {
    action: "trade",
    asset_id: ASSET,
    buy: false,
    gross_input: "50",
    minimum_output: "7",
    valid_until: 437400,
  });
  // The node's slippage setting is never sent, whatever the client adds.
  const extra = tradeRequest({ ...GOOD, slippageBps: 9999, slippage_bps: 9999, recipient: A, action: "create_token" } as never).request;
  assert.deepEqual(Object.keys(extra).sort(), ["action", "asset_id", "buy", "gross_input", "minimum_output", "valid_until"]);
  assert.equal(extra.action, "trade");

  const bad: Record<string, unknown>[] = [
    { ...GOOD, owner: "o1short" },
    { ...GOOD, owner: undefined },
    { ...GOOD, assetId: ASSET.toUpperCase() },
    { ...GOOD, assetId: ASSET.slice(1) },
    { ...GOOD, side: "BUY" },
    { ...GOOD, side: true },
    { ...GOOD, side: undefined },
    { ...GOOD, grossInput: "0" },
    { ...GOOD, grossInput: "-1" },
    { ...GOOD, grossInput: "1.5" },
    { ...GOOD, grossInput: 1000000 },
    { ...GOOD, grossInput: "18446744073709551616" }, // u64 max + 1
    // Left out, the node would choose these itself.
    { ...GOOD, minimumOutput: undefined },
    { ...GOOD, minimumOutput: "0" },
    { ...GOOD, minimumOutput: null },
    { ...GOOD, validUntil: undefined },
    { ...GOOD, validUntil: "437400" },
    { ...GOOD, validUntil: 0 },
    { ...GOOD, validUntil: 437400.5 },
    { ...GOOD, validUntil: 2 ** 32 },
    { ...GOOD, validUntil: Number.NaN },
  ];
  for (const body of bad) {
    assert.throws(() => tradeRequest(body), (e: { statusCode?: number }) => e.statusCode === 400, JSON.stringify(body));
  }
});

test("trade refusals: the planner's reasons become codes, unknown ones stay general", () => {
  const code = (message: string, rpcCode = -32000) => tradeRefusal(new RpcError(message, rpcCode));
  // The wording of Parano1d v2.1.0 (noid_rpc/src/server/native/planner.rs).
  assert.deepEqual([code("insufficient NOID for trade funding and fee limit").status, code("insufficient NOID for trade funding and fee limit").code], [422, "insufficient_noid"]);
  assert.equal(code("insufficient unlocked token balance").code, "insufficient_tokens");
  assert.equal(code("native market is unavailable").code, "market_unavailable");
  assert.equal(code("trade has no executable fill").code, "no_fill");
  assert.equal(code("trade quotation is below the approved minimum").code, "below_minimum");
  assert.equal(code("trade expiry must be within30 blocks").code, "bad_expiry");
  assert.deepEqual([code("native State changed during planning").status, code("native State changed during planning").code], [409, "state_changed"]);
  assert.equal(code("anything", -32041).code, "state_changed");
  assert.equal(code("native runtime unavailable").code, "cannot_prepare");
  // The app never sees the node's words.
  assert.ok(!/planner|native|runtime/i.test(code("native runtime unavailable").message));
});

test("trade prepare: passes the checked request to the planner, maps refusals, and is limited", async () => {
  const dir = mkdtempSync(join(tmpdir(), "noid-"));
  const db = openDb(join(dir, "t.sqlite"));
  const seen: { method: string; params: unknown[] }[] = [];
  let synced = true;
  let fail: Error | null = null;
  let hold: Promise<void> | null = null;
  const plan = { schema_version: 1, intent_kind: "trade", unsigned_intent_hex: "00", review: { quoted_output: "6", minimum_output: "5" } };
  const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    seen.push({ method, params });
    if (method === "getNodeStatus") return { synced } as T;
    if (method === "prepareNativeIntent") {
      if (hold) await hold;
      if (fail) throw fail;
      return plan as T;
    }
    throw new Error(`unexpected node call ${method}`);
  };
  const app = await buildServer(db, new Indexer(db, { pollMs: 1000, log: () => {} }), { trustProxy: false, trade: { rpc } });
  // 6 requests a minute per client: each check uses its own client address.
  let client = 0;
  const post = (payload: object, ip = `10.1.${Math.floor(client / 250)}.${(client++ % 250) + 1}`) =>
    app.inject({ method: "POST", url: "/v1/trade/prepare", payload, remoteAddress: ip });
  const errorCode = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;

  const ok = await post(GOOD);
  assert.equal(ok.statusCode, 200);
  // The plan goes back as the node gave it; the phone checks it, not the server.
  assert.deepEqual(ok.json(), { plan });
  assert.deepEqual(seen.map((c) => c.method), ["getNodeStatus", "prepareNativeIntent"]);
  assert.deepEqual(seen[1]?.params, [A, { action: "trade", asset_id: ASSET, buy: true, gross_input: "1000000", minimum_output: "5", valid_until: 437400 }]);

  // Bad requests never reach the node.
  seen.length = 0;
  assert.equal((await post({ ...GOOD, minimumOutput: undefined })).statusCode, 400);
  assert.equal((await post({ ...GOOD, side: "swap" })).statusCode, 400);
  assert.equal((await post({})).statusCode, 400);
  assert.equal(seen.length, 0);

  fail = new RpcError("trade quotation is below the approved minimum", -32000);
  const below = await post(GOOD);
  assert.deepEqual([below.statusCode, errorCode(below)], [422, "below_minimum"]);
  assert.ok(!JSON.stringify(below.json()).includes("quotation"), "the node's wording stays on the server");
  fail = new RpcError("native planning State changed; prepare the operation again", -32041);
  const changed = await post(GOOD);
  assert.deepEqual([changed.statusCode, errorCode(changed)], [409, "state_changed"]);
  // The node answered with an HTTP error: not a refusal, so no 4xx that says "try another amount".
  fail = new RpcError("HTTP 502", undefined, true);
  assert.ok((await post(GOOD)).statusCode >= 500);
  fail = null;

  synced = false;
  const behind = await post(GOOD);
  assert.deepEqual([behind.statusCode, errorCode(behind)], [503, "node_unavailable"]);
  synced = true;

  // One plan runs at a time, and a client holds one place: its second request is turned away at once.
  let release = () => {};
  hold = new Promise<void>((r) => (release = r));
  const first = post(GOOD, "10.2.0.1");
  await new Promise((r) => setTimeout(r, 20));
  const second = await post(GOOD, "10.2.0.1");
  assert.deepEqual([second.statusCode, errorCode(second)], [503, "busy"]);
  // Another client waits in line and is served once the first is done.
  const other = post(GOOD, "10.2.0.2");
  await new Promise((r) => setTimeout(r, 20));
  release();
  hold = null;
  assert.equal((await first).statusCode, 200);
  assert.equal((await other).statusCode, 200);

  // The 7th request in a minute from one client is refused.
  const codes: number[] = [];
  for (let i = 0; i < 7; i++) codes.push((await post(GOOD, "10.9.9.9")).statusCode);
  assert.deepEqual([codes.slice(0, 6).every((c) => c === 200), codes[6]], [true, 429]);

  await app.close();
});
