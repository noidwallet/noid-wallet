import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { blake3 } from "@noble/hashes/blake3";

import { openDb } from "../src/db.js";
import { Indexer } from "../src/indexer.js";
import { checkItem, Publisher, type Bound, type PostResult, type ReceiptInput, type Upload } from "../src/publish.js";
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
  // The same picture as base64 (what phones send) gives the same bytes.
  const b64 = { ...nft, imageHex: undefined, imageBase64: Buffer.from(nft.imageHex!, "hex").toString("base64") };
  assert.deepEqual(checkItem(b64).image, checkItem(nft).image);
  assert.throws(() => checkItem({ ...b64, imageBase64: b64.imageBase64 + "=" }));
  assert.throws(() => checkItem({ ...b64, imageBase64: "!!!!" }));
  assert.throws(() => checkItem({ ...b64, imageHex: nft.imageHex }));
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
    (() => {
      const bytes = Buffer.from("null\n");
      return { ...item("collection", "x", null), manifestHex: bytes.toString("hex"), metadataHash: hash("Parano1d/native-metadata/v1\0", bytes) };
    })(),
  ];
  for (const b of bad) assert.throws(() => checkItem(b), JSON.stringify(Object.keys(b)));
});

function setup(opts: { tip: number; txHeight: number | null; inMempool?: boolean; creates?: Bound[] }) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  const state = { ...opts, verified: { merkle_valid: true, canonical: true, confirmed: true } as Record<string, boolean>, block: "b1" as string | null, now: 1_000_000 };
  const calls: string[] = [];
  const posted: Upload[] = [];
  const built: ReceiptInput[] = [];
  let post: PostResult = "ok";
  let bound: Bound[] = [];
  const creates = { list: opts.creates ?? null as Bound[] | null };
  const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    calls.push(method);
    if (method === "getChainInfo") return { height: state.tip } as T;
    if (method === "getTx") return (state.txHeight === null ? null : { height: state.txHeight }) as T;
    if (method === "getMempoolEntry") return ((opts.inMempool ?? true) ? { txid: params[0] } : null) as T;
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
    // The intent check: what the transaction creates (defaults to what the receipt binds).
    checkIntent: async (input) => (input.intent_hex === INTENT ? { bound: creates.list ?? bound } : { error: "different transaction" }),
    postPublish: async (u) => {
      posted.push(u);
      return post;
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
    setPost: (v: PostResult) => (post = v),
  };
}

test("publishing waits for confirmations, builds the receipt and publishes bound items", async () => {
  const s = setup({ tip: 100, txHeight: null });
  const coll = checkItem(item("collection", "Night Garden", null));
  const stray = checkItem(item("collection", "Not in the receipt", null));
  // The intent check says the transaction creates both; the receipt binds only one.
  s.setBound([
    { kind: "collection", metadata_hash: coll.metadataHash },
    { kind: "collection", metadata_hash: stray.metadataHash },
  ]);
  assert.equal(await s.publisher.enqueue(coll), "queued");
  assert.equal(await s.publisher.enqueue(stray), "queued");
  assert.equal(await s.publisher.enqueue(coll), "queued"); // idempotent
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
  assert.equal(await s.publisher.enqueue(checkItem(item("collection", "Late", null))), "closed");
});

test("publishing retries a refused upload with backoff, then gives up", async () => {
  const s = setup({ tip: 105, txHeight: 100 });
  const nft = checkItem(item("nft", "Night Garden #1", png(8, 8)));
  s.setBound([{ kind: "nft", metadata_hash: nft.metadataHash }]);
  await s.publisher.enqueue(nft);
  s.setPost("retry");
  await s.publisher.step();
  assert.equal(s.posted.length, 1);
  await s.publisher.step(); // backoff: not yet
  assert.equal(s.posted.length, 1);
  for (let i = 0; i < 10; i++) {
    s.state.now += 60 * 60 * 1000;
    await s.publisher.step();
  }
  // Retried with growing gaps until the 6-hour publishing deadline.
  assert.ok(s.posted.length > 3 && s.posted.length < 8, String(s.posted.length));
  assert.equal(s.publisher.status(TXID)?.state, "done");
  assert.equal((s.publisher.status(TXID)?.items as { state: string }[])[0]?.state, "failed");
  // Pictures are not kept once an item is final.
  const row = s.db.prepare("SELECT image FROM publish_items").get() as { image: Buffer | null };
  assert.equal(row.image, null);
});

test("publishing gives up when the block is gone or the transaction never confirms", async () => {
  const n = checkItem(item("nft", "N", png(8, 8)));
  const late = setup({ tip: 200, txHeight: 100, creates: [{ kind: "nft", metadata_hash: n.metadataHash }] });
  await late.publisher.enqueue(n);
  await late.publisher.step();
  assert.equal(late.publisher.status(TXID)?.state, "too_late");
  assert.equal(late.built.length, 0);

  const never = setup({ tip: 100, txHeight: null, creates: [{ kind: "nft", metadata_hash: n.metadataHash }] });
  await never.publisher.enqueue(n);
  await never.publisher.step();
  never.state.now += 2 * 60 * 60 * 1000;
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
  s.setBound([{ kind: "collection", metadata_hash: c.metadataHash }]);
  await s.publisher.enqueue(c);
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

  const nfts = Array.from({ length: 21 }, (_, i) => item("nft", `N${i}`, png(8, 8)));
  const s = setup({ tip: 100, txHeight: null, creates: nfts.map((x) => ({ kind: "nft", metadata_hash: x.metadataHash })) });
  const app2 = await buildServer(s.db, new Indexer(s.db, { pollMs: 1000, log: () => {} }), { trustProxy: false, publisher: s.publisher });
  const ok = await app2.inject({ method: "POST", url: "/v1/publish", payload: nfts[0] });
  assert.equal(ok.statusCode, 200);
  assert.equal((ok.json() as { state: string }).state, "waiting");
  assert.equal((await app2.inject({ method: "POST", url: "/v1/publish", payload: { ...nfts[0], metadataHash: "00".repeat(32) } })).statusCode, 400);
  for (let i = 1; i < 20; i++) assert.equal((await app2.inject({ method: "POST", url: "/v1/publish", payload: nfts[i] })).statusCode, 200);
  assert.equal((await app2.inject({ method: "POST", url: "/v1/publish", payload: nfts[20] })).statusCode, 400);
  const got = await app2.inject({ method: "GET", url: `/v1/publish/${TXID}` });
  assert.equal((got.json() as { items: unknown[] }).items.length, 20);
  assert.equal((await app2.inject({ method: "GET", url: `/v1/publish/${"00".repeat(32)}` })).statusCode, 404);
  await app2.close();
});

test("publish intake: only transactions the node has, only items they create, no junk for others' transactions", async () => {
  const real = checkItem(item("collection", "Real", null));
  const junk = checkItem(item("collection", "Junk", null));
  // Not in the mempool or on chain: the phone retries later.
  const unseen = setup({ tip: 100, txHeight: null, inMempool: false, creates: [{ kind: "collection", metadata_hash: real.metadataHash }] });
  assert.equal(await unseen.publisher.enqueue(real), "not_seen");
  assert.equal(unseen.publisher.status(TXID), null);

  const s = setup({ tip: 100, txHeight: null, creates: [{ kind: "collection", metadata_hash: real.metadataHash }] });
  // Someone else's details for this transaction: refused, and no job is opened.
  assert.equal(await s.publisher.enqueue(junk), "unbound");
  assert.equal(s.publisher.status(TXID), null);
  assert.equal(await s.publisher.enqueue(real), "queued");
  assert.equal(await s.publisher.enqueue(junk), "unbound");
  assert.deepEqual(s.publisher.status(TXID)?.items.map((i) => (i as { metadataHash: string }).metadataHash), [real.metadataHash]);

  // An intent that isn't this transaction starts nothing.
  const other = setup({ tip: 100, txHeight: null, creates: [{ kind: "collection", metadata_hash: real.metadataHash }] });
  assert.equal(await other.publisher.enqueue({ ...real, intentHex: INTENT + "00" }), "unbound");
  assert.equal(other.publisher.status(TXID), null);
});

test("publishing: a permanent refusal by the media service is not retried; publishing has a deadline", async () => {
  const s = setup({ tip: 105, txHeight: 100 });
  const a = checkItem(item("nft", "A", png(8, 8)));
  const b = checkItem(item("nft", "B", png(8, 8)));
  s.setBound([
    { kind: "nft", metadata_hash: a.metadataHash },
    { kind: "nft", metadata_hash: b.metadataHash },
  ]);
  await s.publisher.enqueue(a);
  await s.publisher.enqueue(b);
  s.setPost("permanent");
  await s.publisher.step();
  assert.equal(s.posted.length, 2);
  s.state.now += 7 * 60 * 60 * 1000;
  await s.publisher.step();
  assert.equal(s.posted.length, 2);
  assert.equal(s.publisher.status(TXID)?.state, "done");

  const slow = setup({ tip: 105, txHeight: 100 });
  slow.setBound([{ kind: "nft", metadata_hash: a.metadataHash }]);
  await slow.publisher.enqueue(a);
  slow.state.verified = { merkle_valid: true, canonical: true, confirmed: false };
  await slow.publisher.step(); // receipt built, node not yet confirming it
  assert.equal(slow.publisher.status(TXID)?.state, "publishing");
  slow.state.now += 7 * 60 * 60 * 1000;
  await slow.publisher.step();
  assert.equal(slow.publisher.status(TXID)?.state, "done");
  assert.equal((slow.publisher.status(TXID)?.items as { state: string }[])[0]?.state, "failed");
  // Intents and pictures are gone once a job ends.
  const row = slow.db.prepare("SELECT intent_hex FROM publish_jobs").get() as { intent_hex: string | null };
  assert.equal(row.intent_hex, null);
});

test("publish intake: a receipt tool that exits early doesn't crash the server", async () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  const rpc = async <T>(method: string): Promise<T> => (method === "getMempoolEntry" ? ({ txid: TXID } as T) : (null as T));
  const p = new Publisher(db, { rpc, mediaOrigin: "https://media.example/", receiptTool: "/bin/true" });
  assert.equal(p.enabled, true);
  const big = { ...checkItem(item("collection", "C", null)), intentHex: INTENT + "00".repeat(600_000) };
  assert.equal(await p.enqueue(big), "unavailable");
});

test("publishing waits for every item the transaction creates before closing the job", async () => {
  const a = checkItem(item("nft", "A", png(8, 8)));
  const b = checkItem(item("nft", "B", png(8, 8)));
  const s = setup({ tip: 105, txHeight: 100 });
  s.setBound([
    { kind: "nft", metadata_hash: a.metadataHash },
    { kind: "nft", metadata_hash: b.metadataHash },
  ]);
  await s.publisher.enqueue(a);
  await s.publisher.step();
  assert.equal(s.posted.length, 1);
  assert.equal(s.publisher.status(TXID)?.state, "publishing"); // B not handed over yet
  assert.equal(await s.publisher.enqueue(b), "queued");
  await s.publisher.step();
  assert.equal(s.posted.length, 2);
  assert.equal(s.publisher.status(TXID)?.state, "done");

  // An item that never arrives: closed after the late-item window.
  const t = setup({ tip: 105, txHeight: 100 });
  t.setBound([
    { kind: "nft", metadata_hash: a.metadataHash },
    { kind: "nft", metadata_hash: b.metadataHash },
  ]);
  await t.publisher.enqueue(a);
  await t.publisher.step();
  t.state.now += 46 * 60 * 1000;
  await t.publisher.step();
  assert.equal(t.publisher.status(TXID)?.state, "done");
});

test("the first queue layout is rebuilt", () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  db.exec("CREATE TABLE publish_jobs (txid TEXT PRIMARY KEY, created_at INTEGER, state TEXT, updated_at INTEGER); CREATE TABLE publish_intents (txid TEXT, intent_hex TEXT);");
  const p = new Publisher(db, { mediaOrigin: "https://media.example/", buildReceipt: async () => ({}) });
  const cols = (db.prepare("PRAGMA table_info(publish_jobs)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("bound") && cols.includes("intent_hex"));
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'publish_intents'").get() as { n: number }).n, 0);
  void p;
});

test("publish route: a client can only have a few uploads coming in at once", async () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  let open!: () => void;
  const held = new Promise<void>((r) => (open = r));
  const one = item("collection", "Slow", null);
  const publisher = new Publisher(db, {
    rpc: (async (method: string) => (method === "getMempoolEntry" ? { txid: TXID } : null)) as never,
    mediaOrigin: "https://media.example/",
    buildReceipt: async () => ({ receipt_hex: "beef", height: 1, bound: [] }),
    checkIntent: async () => {
      await held;
      return { bound: [{ kind: "collection", metadata_hash: one.metadataHash }] };
    },
    postPublish: async () => "ok",
  });
  const app = await buildServer(db, new Indexer(db, { pollMs: 1000, log: () => {} }), { trustProxy: false, publisher });
  const first = app.inject({ method: "POST", url: "/v1/publish", payload: one });
  const second = app.inject({ method: "POST", url: "/v1/publish", payload: one });
  await new Promise((r) => setTimeout(r, 50));
  const third = await app.inject({ method: "POST", url: "/v1/publish", payload: one });
  assert.equal(third.statusCode, 503);
  assert.equal((third.json() as { error: { code: string } }).error.code, "busy");
  open();
  assert.equal((await first).statusCode, 200);
  assert.equal((await second).statusCode, 200);
  // Places are given back once answered.
  assert.equal((await app.inject({ method: "POST", url: "/v1/publish", payload: one })).statusCode, 200);
  await app.close();
});

test("publish route: a client that hangs up after sending gives its upload place back", async () => {
  const { connect } = await import("node:net");
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  let open!: () => void;
  const held = new Promise<void>((r) => (open = r));
  const one = item("collection", "Dropped", null);
  const publisher = new Publisher(db, {
    rpc: (async (method: string) => (method === "getMempoolEntry" ? { txid: TXID } : null)) as never,
    mediaOrigin: "https://media.example/",
    buildReceipt: async () => ({ receipt_hex: "beef", height: 1, bound: [] }),
    checkIntent: async () => {
      await held;
      return { bound: [{ kind: "collection", metadata_hash: one.metadataHash }] };
    },
    postPublish: async () => "ok",
  });
  const app = await buildServer(db, new Indexer(db, { pollMs: 1000, log: () => {} }), { trustProxy: false, publisher });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as { port: number }).port;
  const body = JSON.stringify(one);
  const sendThenDrop = () =>
    new Promise<void>((done) => {
      const s = connect(port, "127.0.0.1", () => {
        s.write(`POST /v1/publish HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        setTimeout(() => s.destroy(), 100);
      });
      s.on("close", () => done());
      s.on("error", () => {});
    });
  // Both places of this client, each dropped after the whole body was sent.
  await sendThenDrop();
  await sendThenDrop();
  open();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await app.inject({ method: "POST", url: "/v1/publish", payload: one })).statusCode, 200);
  await app.close();
});

test("publish route: stalled uploads from several addresses don't block a finished upload (M5)", async () => {
  const { connect } = await import("node:net");
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  const one = item("collection", "Stalled", null);
  const publisher = new Publisher(db, {
    rpc: (async (method: string) => (method === "getMempoolEntry" ? { txid: TXID } : null)) as never,
    mediaOrigin: "https://media.example/",
    buildReceipt: async () => ({ receipt_hex: "beef", height: 1, bound: [] }),
    checkIntent: async () => ({ bound: [{ kind: "collection", metadata_hash: one.metadataHash }] }),
    postPublish: async () => "ok",
  });
  const app = await buildServer(db, new Indexer(db, { pollMs: 1000, log: () => {} }), { trustProxy: false, publisher });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as { port: number }).port;
  // Three addresses each start two uploads, send one byte of the body and stall.
  const sockets: import("node:net").Socket[] = [];
  for (const from of ["127.0.0.2", "127.0.0.3", "127.0.0.4"]) {
    for (let i = 0; i < 2; i++) {
      await new Promise<void>((ready) => {
        const s = connect({ port, host: "127.0.0.1", localAddress: from }, () => {
          s.write(`POST /v1/publish HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n{`);
          setTimeout(ready, 30);
        });
        s.on("error", () => {});
        sockets.push(s);
      });
    }
  }
  // Someone else's finished upload still goes through.
  const r = await app.inject({ method: "POST", url: "/v1/publish", payload: one, remoteAddress: "10.0.0.9" });
  assert.equal(r.statusCode, 200);
  for (const s of sockets) s.destroy();
  await app.close();
});

test("small routes refuse large bodies; the submit route still takes a full intent (M6)", async () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  const app = await buildServer(db, new Indexer(db, { pollMs: 1000, log: () => {} }), { trustProxy: false });
  const big = (n: number) => ({ pad: "x".repeat(n) });
  assert.equal((await app.inject({ method: "POST", url: "/v1/prepare", payload: big(2000) })).statusCode, 413);
  assert.equal((await app.inject({ method: "POST", url: "/v1/push/subscribe", payload: big(3000) })).statusCode, 413);
  assert.equal((await app.inject({ method: "POST", url: "/v1/push/unsubscribe", payload: big(3000) })).statusCode, 413);
  assert.equal((await app.inject({ method: "POST", url: "/v1/addresses/used", payload: big(40_000) })).statusCode, 413);
  // 200 addresses still fit.
  const addrs = Array.from({ length: 200 }, (_, i) => "o1" + "q".repeat(56) + String(i).padStart(3, "0").replace(/[01b]/g, "2"));
  assert.notEqual((await app.inject({ method: "POST", url: "/v1/addresses/used", payload: { addresses: addrs } })).statusCode, 413);
  // A full-size intent is not refused for its size.
  const submit = await app.inject({ method: "POST", url: "/v1/submit", payload: { intentHex: "ab".repeat(300_000), txid: "00".repeat(32) } });
  assert.notEqual(submit.statusCode, 413);
  await app.close();
});

test("publisher: a slow upload never holds back another job's receipt (L15)", async () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "noid-")), "t.sqlite"));
  const TXID2 = "cd".repeat(32);
  const a = checkItem(item("collection", "First", null));
  const b = checkItem(item("collection", "Second", null, { txid: TXID2 }));
  const built: string[] = [];
  let release!: () => void;
  const hang = new Promise<PostResult>((r) => (release = () => r("ok")));
  const publisher = new Publisher(db, {
    rpc: (async (method: string, params: unknown[] = []) => {
      if (method === "getChainInfo") return { height: 110 };
      if (method === "getTx") return { height: 100 };
      if (method === "getMempoolEntry") return { txid: params[0] };
      if (method === "getBlock") return "b1";
      if (method === "getHeaderByHeight") return `h${params[0]}`;
      if (method === "verifyReceipt") return { merkle_valid: true, canonical: true, confirmed: true };
      throw new Error(method);
    }) as never,
    mediaOrigin: "https://media.example/",
    buildReceipt: async (input) => {
      built.push(input.txid);
      return { receipt_hex: "beef", height: 100, bound: [{ kind: "collection", metadata_hash: input.txid === TXID ? a.metadataHash : b.metadataHash }] };
    },
    checkIntent: async (input) => ({ bound: [{ kind: "collection", metadata_hash: input.txid === TXID ? a.metadataHash : b.metadataHash }] }),
    postPublish: async () => hang,
  });
  assert.equal(await publisher.enqueue(a), "queued");
  assert.equal(await publisher.enqueue(b), "queued");
  const pass = publisher.step();
  await new Promise((r) => setTimeout(r, 50));
  // The first job's upload hangs, yet the second job's receipt is already built.
  assert.deepEqual(built.sort(), [TXID, TXID2].sort());
  release();
  await pass;
});
