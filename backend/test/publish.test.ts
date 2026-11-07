import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { blake3 } from "@noble/hashes/blake3";

import { openDb } from "../src/db.js";
import { Indexer } from "../src/indexer.js";
import { checkItem, Publisher, type ReceiptInput, type Upload } from "../src/publish.js";
import { buildServer } from "../src/server.js";

const TXID = "a4".repeat(32);
const INTENT = Buffer.from("NOIDNT21").toString("hex") + "00ff";

function hash(domain: string, bytes: Uint8Array): string {
  const h = blake3.create({});
  h.update(new TextEncoder().encode(domain));
  h.update(bytes);
  return Buffer.from(h.digest()).toString("hex");
}

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function item(kind: "collection" | "nft", name: string, image: Buffer | null, over: Record<string, unknown> = {}) {
  const manifest: Record<string, unknown> = { schema: 1, kind, name };
  if (image) {
    const size = { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
    manifest.image = { hash: hash("Parano1d/native-image/v1\0", image), media_type: "image/png", width: size.width, height: size.height, bytes: image.length };
  }
  const bytes = Buffer.from(JSON.stringify(manifest) + "\n");
  return {
    txid: TXID,
    intentHex: INTENT,
    kind,
    metadataHash: hash("Parano1d/native-metadata/v1\0", bytes),
    manifestHex: bytes.toString("hex"),
    imageHex: image ? image.toString("hex") : undefined,
    ...over,
  };
}

test("publish items: the details must match their hash, kind and picture", () => {
  const nft = item("nft", "Night Garden #1", png(64, 64));
  assert.equal(checkItem(nft).kind, "nft");
  checkItem(item("collection", "Night Garden", null));
  checkItem(item("collection", "Night Garden", png(512, 100)));
  const bad: Record<string, unknown>[] = [
    { ...nft, metadataHash: "00".repeat(32) },
    { ...nft, kind: "collection" },
    { ...nft, imageHex: png(65, 64).toString("hex") },
    { ...nft, imageHex: undefined },
    { ...nft, intentHex: "a3" + "00".repeat(10) },
    { ...nft, txid: TXID.toUpperCase() },
    { ...nft, manifestHex: "zz" },
    item("nft", "No picture", null),
    item("nft", "Too big", png(2049, 10)),
    item("collection", "Too big", png(513, 10)),
    { ...item("collection", "Plain", null), imageHex: png(10, 10).toString("hex") },
  ];
  for (const b of bad) assert.throws(() => checkItem(b), JSON.stringify(Object.keys(b)));
});

function setup(opts: { tip: number; txHeight: number | null }) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  const state = { ...opts, verified: { merkle_valid: true, canonical: true, confirmed: true } as Record<string, boolean>, block: "b1" as string | null, now: 1_000_000 };
  const calls: string[] = [];
  const posted: Upload[] = [];
  const built: ReceiptInput[] = [];
  let postOk = true;
  let bound: { kind: string; metadata_hash: string }[] = [];
  const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    calls.push(method);
    if (method === "getChainInfo") return { height: state.tip } as T;
    if (method === "getTx") return (state.txHeight === null ? null : { height: state.txHeight }) as T;
    if (method === "getBlock") return state.block as T;
    if (method === "getHeaderByHeight") return `h${params[0]}` as T;
    if (method === "verifyReceipt") return state.verified as T;
    throw new Error(method);
  };
  const publisher = new Publisher(db, {
    rpc,
    mediaOrigin: "https://media.example/",
    buildReceipt: async (input) => {
      built.push(input);
      return { receipt_hex: "beef", height: state.txHeight!, bound };
    },
    postPublish: async (u) => {
      posted.push(u);
      return postOk;
    },
    now: () => state.now,
  });
  return {
    db,
    state,
    calls,
    posted,
    built,
    publisher,
    setBound: (b: typeof bound) => (bound = b),
    setPostOk: (v: boolean) => (postOk = v),
  };
}

test("publishing waits for confirmations, builds the receipt and publishes bound items", async () => {
  const s = setup({ tip: 100, txHeight: null });
  const coll = checkItem(item("collection", "Night Garden", null));
  const stray = checkItem(item("collection", "Not in the receipt", null));
  assert.equal(s.publisher.enqueue(coll), "queued");
  assert.equal(s.publisher.enqueue(stray), "queued");
  assert.equal(s.publisher.enqueue(coll), "queued"); // idempotent
  s.setBound([{ kind: "collection", metadata_hash: coll.metadataHash }]);

  await s.publisher.step(); // not confirmed yet
  assert.equal(s.publisher.status(TXID)?.state, "waiting");
  s.state.txHeight = 100;
  await s.publisher.step(); // confirmed, but no blocks on top yet
  assert.equal(s.built.length, 0);
  s.state.tip = 102;
  await s.publisher.step();
  assert.deepEqual(s.built[0], { block_hex: "b1", header_hex: "h100", parent_hex: "h99", txid: TXID, intent_hex: INTENT });
  assert.equal(s.posted.length, 1);
  assert.deepEqual(s.posted[0], { schema: 1, metadata_hash: coll.metadataHash, manifest_hex: coll.manifest.toString("hex"), image_hex: null, receipt_hex: "beef" });
  const st = s.publisher.status(TXID)!;
  assert.equal(st.state, "done");
  const byHash = Object.fromEntries((st.items as { metadataHash: string; state: string }[]).map((i) => [i.metadataHash, i.state]));
  assert.deepEqual(byHash, { [coll.metadataHash]: "published", [stray.metadataHash]: "unbound" });
  // A finished transaction takes no more items.
  assert.equal(s.publisher.enqueue(checkItem(item("collection", "Late", null))), "closed");
});

test("publishing retries a refused upload with backoff, then gives up", async () => {
  const s = setup({ tip: 105, txHeight: 100 });
  const nft = checkItem(item("nft", "Night Garden #1", png(8, 8)));
  s.publisher.enqueue(nft);
  s.setBound([{ kind: "nft", metadata_hash: nft.metadataHash }]);
  s.setPostOk(false);
  await s.publisher.step();
  assert.equal(s.posted.length, 1);
  await s.publisher.step(); // backoff: not yet
  assert.equal(s.posted.length, 1);
  for (let i = 0; i < 10; i++) {
    s.state.now += 7 * 60 * 60 * 1000;
    await s.publisher.step();
  }
  assert.equal(s.posted.length, 8);
  assert.equal(s.publisher.status(TXID)?.state, "done");
  assert.equal((s.publisher.status(TXID)?.items as { state: string }[])[0]?.state, "failed");
  // Pictures are not kept once an item is final.
  const row = s.db.prepare("SELECT image FROM publish_items").get() as { image: Buffer | null };
  assert.equal(row.image, null);
});

test("publishing gives up when the block is gone or the transaction never confirms", async () => {
  const late = setup({ tip: 200, txHeight: 100 });
  late.publisher.enqueue(checkItem(item("nft", "N", png(8, 8))));
  await late.publisher.step();
  assert.equal(late.publisher.status(TXID)?.state, "too_late");
  assert.equal(late.built.length, 0);

  const never = setup({ tip: 100, txHeight: null });
  never.publisher.enqueue(checkItem(item("nft", "N", png(8, 8))));
  await never.publisher.step();
  never.state.now += 4 * 60 * 60 * 1000;
  await never.publisher.step();
  assert.equal(never.publisher.status(TXID)?.state, "expired");
  // Kept a week for the phone to read, then removed.
  never.state.now += 8 * 24 * 60 * 60 * 1000;
  await never.publisher.step();
  assert.equal(never.publisher.status(TXID), null);
});

test("publishing waits while the node doesn't see the receipt as confirmed", async () => {
  const s = setup({ tip: 105, txHeight: 100 });
  const c = checkItem(item("collection", "C", null));
  s.publisher.enqueue(c);
  s.setBound([{ kind: "collection", metadata_hash: c.metadataHash }]);
  s.state.verified = { merkle_valid: true, canonical: false, confirmed: false };
  await s.publisher.step();
  assert.equal(s.posted.length, 0);
  assert.equal(s.publisher.status(TXID)?.state, "waiting"); // reorg: rebuild from the block
  s.state.verified = { merkle_valid: true, canonical: true, confirmed: true };
  await s.publisher.step();
  assert.equal(s.posted.length, 1);
});

test("publish route: off without the tool, limits per transaction", async () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  const off = new Publisher(db, { mediaOrigin: "https://media.example/", receiptTool: "/nonexistent/noid-receipt" });
  assert.equal(off.enabled, false);
  const app = await buildServer(db, new Indexer(db, { pollMs: 1000, log: () => {} }), { trustProxy: false, publisher: off });
  const r = await app.inject({ method: "POST", url: "/v1/publish", payload: item("collection", "C", null) });
  assert.equal(r.statusCode, 503);
  const status = await app.inject({ method: "GET", url: "/v1/status" });
  void status;
  await app.close();

  const s = setup({ tip: 100, txHeight: null });
  const app2 = await buildServer(s.db, new Indexer(s.db, { pollMs: 1000, log: () => {} }), { trustProxy: false, publisher: s.publisher });
  const ok = await app2.inject({ method: "POST", url: "/v1/publish", payload: item("nft", "N0", png(8, 8)) });
  assert.equal(ok.statusCode, 200);
  assert.equal((ok.json() as { state: string }).state, "waiting");
  assert.equal((await app2.inject({ method: "POST", url: "/v1/publish", payload: { ...item("nft", "N0", png(8, 8)), metadataHash: "00".repeat(32) } })).statusCode, 400);
  for (let i = 1; i < 20; i++) assert.equal((await app2.inject({ method: "POST", url: "/v1/publish", payload: item("nft", `N${i}`, png(8, 8)) })).statusCode, 200);
  assert.equal((await app2.inject({ method: "POST", url: "/v1/publish", payload: item("nft", "N20", png(8, 8)) })).statusCode, 400);
  const got = await app2.inject({ method: "GET", url: `/v1/publish/${TXID}` });
  assert.equal((got.json() as { items: unknown[] }).items.length, 20);
  assert.equal((await app2.inject({ method: "GET", url: `/v1/publish/${"00".repeat(32)}` })).statusCode, 404);
  await app2.close();
});
