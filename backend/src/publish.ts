import type { FastifyInstance, FastifyReply } from "fastify";
import { blake3 } from "@noble/hashes/blake3";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

import type { Db } from "./db.js";
import { clientKey, makeGate } from "./gate.js";
import { readBounded } from "./http.js";
import { rpc as nodeRpc, type ChainInfo, type RpcMethod } from "./rpc.js";

/**
 * Publishing the name, description and picture of a new collection or NFT
 * (NOID 1.3).
 *
 * On chain a collection or NFT holds only `metadata_hash`. The public media
 * service (tradedata.parano1d.org, `parano1d-media`) stores the details once
 * it sees a receipt proving a confirmed transaction created them. The node
 * serves no receipts to clients, and full blocks for only about 42 blocks,
 * so right after sending, the phone hands this server its intent and the
 * details. Once the transaction has a couple of confirmations, this server:
 *
 * 1. fetches the block and headers from its node;
 * 2. builds the receipt with `noid-receipt` (Parano1d's own noid_chain code:
 *    tools/receipt), which also lists the metadata the receipt binds;
 * 3. checks it with its node's `verifyReceipt`;
 * 4. publishes each bound item to the media service, with retries.
 *
 * Nothing here is trusted by anyone: the phone already committed the hashes
 * on chain, and the media service and every wallet check manifest, picture
 * and receipt themselves.
 *
 * Abuse limits: an item is only queued for a transaction the node already
 * has (mempool or chain), with an intent that is that exact transaction and
 * creates that exact item (`noid-receipt` check mode). So junk can't be
 * queued for someone else's transaction, and every job costs its sender a
 * real transaction. Active jobs and stored bytes (intents included) are
 * capped, intents and pictures are dropped as soon as a job ends, and
 * permanent refusals by the media service are not retried.
 */

const ID_RE = /^[0-9a-f]{64}$/;
const NATIVE_INTENT_HEX_MAGIC = Buffer.from("NOIDNT21").toString("hex");
/** submitTxIntent's own bound on a native intent (303,495 bytes), as hex. */
const MAX_INTENT_HEX = 606_990;
const MAX_MANIFEST_BYTES = 8192;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const METADATA_DOMAIN = new TextEncoder().encode("Parano1d/native-metadata/v1\0");
const IMAGE_DOMAIN = new TextEncoder().encode("Parano1d/native-image/v1\0");
/** One collection, or one mint batch (native.ts MAX_MINT_BATCH). */
const MAX_ITEMS_PER_TX = 20;
/** Transactions being worked on at once. */
const MAX_ACTIVE_JOBS = 500;
/** Unpublished pictures, details and intents kept at once, in all. */
const MAX_PENDING_BYTES = 300 * 1024 * 1024;
/** Build the receipt after this many blocks on top (reorg margin)... */
const CONFIRMATIONS = 2;
/** ...and before the node prunes the body (18 + 18 + 6 = 42 blocks retained). */
const LAST_CHANCE_DEPTH = 40;
/** A transaction not confirmed within this long is dropped. */
const WAIT_MS = 90 * 60 * 1000;
/** Publishing gives up on what is left after this long. */
const PUBLISH_DEADLINE_MS = 6 * 60 * 60 * 1000;
/** After the receipt, items the phone hasn't handed over yet are awaited this long. */
const LATE_ITEMS_MS = 45 * 60 * 1000;
const MAX_PUBLISH_ATTEMPTS = 8;
const KEEP_DONE_MS = 7 * 24 * 60 * 60 * 1000;
/** Time for uploads in one pass, after every receipt is built. */
const UPLOAD_PASS_MS = 2 * 60 * 1000;
/** Uploads (up to about 9 MB each) being handled at once (body already in), and per client. */
const MAX_UPLOADS = 6;
const MAX_UPLOADS_PER_CLIENT = 2;
/** Upload bodies still arriving, for all clients and for one client. */
const RECEIVING = 16;
const RECEIVING_PER_CLIENT = 3;
/** An upload connection that sends nothing for this long is closed. */
const UPLOAD_IDLE_MS = 20_000;

/** Close a socket that sends nothing for `ms` (0 turns it off and removes the
 * closer again, so a kept-alive socket never collects listeners). Test sockets
 * may lack the method. */
const closers = new WeakMap<object, () => void>();
function idle(sock: { setTimeout?: unknown; destroy?: () => void } | undefined, ms: number) {
  if (!sock || typeof sock.setTimeout !== "function") return;
  const set = sock.setTimeout as (ms: number, cb?: () => void) => void;
  const prev = closers.get(sock);
  if (prev) {
    set.call(sock, 0, prev);
    closers.delete(sock);
  }
  if (ms > 0) {
    const close = () => sock.destroy?.();
    closers.set(sock, close);
    set.call(sock, ms, close);
  }
}

/** Places held per request: taken once, released once, whatever path ends it. */
function makeCounter(total: number, perClient: number) {
  let used = 0;
  const per = new Map<string, number>();
  const holding = new WeakSet<object>();
  return {
    take(req: object, key: string): boolean {
      if (holding.has(req)) return true;
      if (used >= total || (per.get(key) ?? 0) >= perClient) return false;
      used++;
      per.set(key, (per.get(key) ?? 0) + 1);
      holding.add(req);
      return true;
    },
    release(req: object, key: string) {
      if (!holding.has(req)) return;
      holding.delete(req);
      used--;
      const n = (per.get(key) ?? 1) - 1;
      if (n <= 0) per.delete(key);
      else per.set(key, n);
    },
  };
}

export interface PublishDeps {
  rpc?: <T>(method: RpcMethod, params?: unknown[], timeoutMs?: number) => Promise<T>;
  /** Media service origin, e.g. https://tradedata.parano1d.org/. Unset: off. */
  mediaOrigin?: string;
  /** Path to the noid-receipt tool. Unset or missing: off. */
  receiptTool?: string;
  /** Replace running the tool (tests). */
  buildReceipt?: (input: ReceiptInput) => Promise<ReceiptOutput>;
  checkIntent?: (input: CheckInput) => Promise<CheckOutput>;
  /** Replaces the POST to the media service (tests). */
  postPublish?: (upload: Upload) => Promise<PostResult>;
  log?: (m: string) => void;
  now?: () => number;
}

export interface ReceiptInput {
  block_hex: string;
  header_hex: string;
  parent_hex: string;
  txid: string;
  intent_hex: string;
}
export interface ReceiptOutput {
  receipt_hex?: string;
  height?: number;
  bound?: Bound[];
  error?: string;
}
export interface CheckInput {
  mode: "check";
  txid: string;
  intent_hex: string;
}
export interface CheckOutput {
  bound?: Bound[];
  error?: string;
}
export interface Bound {
  kind: string;
  metadata_hash: string;
}
/** ok: published. retry: try later. permanent: the media service refused it for good. */
export type PostResult = "ok" | "retry" | "permanent";
export interface Upload {
  schema: 1;
  metadata_hash: string;
  manifest_hex: string;
  image_hex: string | null;
  receipt_hex: string;
}

type Body = {
  txid?: unknown;
  intentHex?: unknown;
  kind?: unknown;
  metadataHash?: unknown;
  manifestHex?: unknown;
  /** The picture, base64 (phones from 1.3.0) or hex. */
  imageBase64?: unknown;
  imageHex?: unknown;
};

function badRequest(message: string) {
  return Object.assign(new Error(message), { statusCode: 400, code: "bad_request" });
}

function hexOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function contentHash(domain: Uint8Array, bytes: Uint8Array): string {
  const h = blake3.create({});
  h.update(domain);
  h.update(bytes);
  return hexOf(h.digest());
}

function hexBytes(v: unknown, max: number, what: string): Buffer {
  if (typeof v !== "string" || v.length === 0 || v.length % 2 !== 0 || v.length > 2 * max || !/^[0-9a-f]+$/.test(v)) {
    throw badRequest(`${what} is not valid.`);
  }
  return Buffer.from(v, "hex");
}

/** Strict canonical base64 (what the phone sends: a third smaller than hex). */
function base64Bytes(v: unknown, max: number, what: string): Buffer {
  if (typeof v !== "string" || v.length === 0 || v.length % 4 !== 0 || v.length > 4 * Math.ceil(max / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) {
    throw badRequest(`${what} is not valid.`);
  }
  const bytes = Buffer.from(v, "base64");
  if (bytes.length === 0 || bytes.length > max || bytes.toString("base64") !== v) throw badRequest(`${what} is not valid.`);
  return bytes;
}

/** PNG signature then IHDR width and height. */
function pngSize(png: Buffer): { width: number; height: number } | null {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (png.length < 24 || !png.subarray(0, 8).equals(sig) || png.subarray(12, 16).toString("latin1") !== "IHDR") return null;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

export interface CheckedItem {
  txid: string;
  intentHex: string;
  kind: "collection" | "nft";
  metadataHash: string;
  manifest: Buffer;
  image: Buffer | null;
}

/**
 * Cheap checks so the queue holds only well-formed items: the manifest hashes
 * to the metadata hash and names this kind, and the picture is the PNG it
 * describes. The media service checks everything again.
 */
export function checkItem(body: Body): CheckedItem {
  if (typeof body.txid !== "string" || !ID_RE.test(body.txid)) throw badRequest("The transaction ID is not valid.");
  const intentHex = body.intentHex;
  if (typeof intentHex !== "string" || intentHex.length > MAX_INTENT_HEX || !intentHex.startsWith(NATIVE_INTENT_HEX_MAGIC) || !/^[0-9a-f]+$/.test(intentHex) || intentHex.length % 2 !== 0) {
    throw badRequest("The transaction is not a token or NFT operation.");
  }
  if (body.kind !== "collection" && body.kind !== "nft") throw badRequest("Only collections and NFTs are published here.");
  if (typeof body.metadataHash !== "string" || !ID_RE.test(body.metadataHash)) throw badRequest("The metadata hash is not valid.");
  const manifest = hexBytes(body.manifestHex, MAX_MANIFEST_BYTES, "The details");
  if (contentHash(METADATA_DOMAIN, manifest) !== body.metadataHash) throw badRequest("The details don't match their hash.");
  let parsed: { schema?: unknown; kind?: unknown; image?: { hash?: unknown; bytes?: unknown; width?: unknown; height?: unknown; media_type?: unknown } };
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifest));
  } catch {
    throw badRequest("The details could not be read.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw badRequest("The details could not be read.");
  if (parsed.image !== undefined && (!parsed.image || typeof parsed.image !== "object")) throw badRequest("The details could not be read.");
  if (parsed.schema !== 1 || parsed.kind !== body.kind) throw badRequest("The details are for a different kind of asset.");
  let image: Buffer | null = null;
  const given = (body.imageBase64 ?? null) !== null || (body.imageHex ?? null) !== null;
  if ((body.imageBase64 ?? null) !== null && (body.imageHex ?? null) !== null) throw badRequest("Send the picture once.");
  if (parsed.image) {
    image = (body.imageBase64 ?? null) !== null ? base64Bytes(body.imageBase64, MAX_IMAGE_BYTES, "The picture") : hexBytes(body.imageHex, MAX_IMAGE_BYTES, "The picture");
    const size = pngSize(image);
    const limit = body.kind === "nft" ? 2048 : 512;
    if (
      parsed.image.media_type !== "image/png" ||
      parsed.image.hash !== contentHash(IMAGE_DOMAIN, image) ||
      parsed.image.bytes !== image.length ||
      !size ||
      size.width !== parsed.image.width ||
      size.height !== parsed.image.height ||
      size.width < 1 ||
      size.height < 1 ||
      size.width > limit ||
      size.height > limit
    ) {
      throw badRequest("The picture doesn't match the details.");
    }
  } else if (body.kind === "nft") {
    throw badRequest("An NFT needs a picture.");
  } else if (given) {
    throw badRequest("The details have no picture.");
  }
  return { txid: body.txid, intentHex, kind: body.kind, metadataHash: body.metadataHash, manifest, image };
}

export function migratePublish(db: Db) {
  // The first layout (never in a release) kept intents in their own table:
  // its queue is disposable, so it is rebuilt.
  const cols = db.prepare("PRAGMA table_info(publish_jobs)").all() as { name: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name === "bound")) db.exec("DROP TABLE IF EXISTS publish_items; DROP TABLE publish_jobs;");
  db.exec("DROP TABLE IF EXISTS publish_intents");
  db.exec(`
    CREATE TABLE IF NOT EXISTS publish_jobs (
      txid TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      state TEXT NOT NULL,            -- waiting | publishing | done | expired | too_late
      intent_hex TEXT,                -- dropped once the receipt is built or the job ends
      bound TEXT NOT NULL,            -- JSON: the items the transaction creates
      height INTEGER,
      receipt_hex TEXT,
      published_from INTEGER,         -- when publishing started
      updated_at INTEGER NOT NULL,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS publish_items (
      txid TEXT NOT NULL,
      metadata_hash TEXT NOT NULL,
      kind TEXT NOT NULL,
      manifest BLOB NOT NULL,
      image BLOB,
      state TEXT NOT NULL,            -- queued | published | unbound | failed
      attempts INTEGER NOT NULL DEFAULT 0,
      next_try INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (txid, metadata_hash)
    );
  `);
}

async function runTool<T>(tool: string, input: object): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(tool, [], { stdio: ["pipe", "pipe", "ignore"], timeout: 30_000 });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      out += d;
      if (out.length > 4 * 1024 * 1024) child.kill();
    });
    child.on("error", reject);
    // A tool that exits before reading everything must not crash the server.
    child.stdin.on("error", () => {});
    child.on("close", () => {
      try {
        resolve(JSON.parse(out) as T);
      } catch {
        reject(new Error("noid-receipt gave no answer"));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

export class Publisher {
  private running = false;
  readonly enabled: boolean;
  private readonly call: <T>(method: RpcMethod, params?: unknown[], timeoutMs?: number) => Promise<T>;
  private readonly now: () => number;
  private readonly log: (m: string) => void;

  constructor(
    private db: Db,
    private deps: PublishDeps,
  ) {
    migratePublish(db);
    this.call = deps.rpc ?? (<T>(m: RpcMethod, p?: unknown[], t?: number) => nodeRpc<T>(m, p ?? [], t));
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    const tool = !!deps.buildReceipt || (!!deps.receiptTool && existsSync(deps.receiptTool));
    this.enabled = !!deps.mediaOrigin && tool;
  }

  private pendingBytes(): number {
    const items = this.db.prepare("SELECT COALESCE(SUM(LENGTH(image) + LENGTH(manifest)), 0) AS n FROM publish_items WHERE state = 'queued'").get() as { n: number };
    const intents = this.db.prepare("SELECT COALESCE(SUM(LENGTH(intent_hex)), 0) AS n FROM publish_jobs WHERE intent_hex IS NOT NULL").get() as { n: number };
    return items.n + intents.n;
  }

  /** Checks run the receipt tool: two at a time, a few more waiting (the worker runs its own, one at a time). */
  private readonly checkGate = makeGate({ running: 2, waiting: 8, perClient: 10 });

  private async checkIntent(input: CheckInput): Promise<CheckOutput> {
    const r = await this.checkGate.run("all", () =>
      this.deps.checkIntent ? this.deps.checkIntent(input) : runTool<CheckOutput>(this.deps.receiptTool!, input),
    );
    if (!r) throw new Error("too many checks at once");
    return r.value;
  }

  /** Queue one item, if the transaction is real and creates it. */
  async enqueue(item: CheckedItem): Promise<"queued" | "full" | "closed" | "too_many" | "not_seen" | "unbound" | "unavailable"> {
    let job = this.db.prepare("SELECT state, bound FROM publish_jobs WHERE txid = ?").get(item.txid) as { state: string; bound: string } | undefined;
    if (job && job.state !== "waiting" && job.state !== "publishing") return "closed";
    let bound: Bound[];
    if (job) {
      bound = JSON.parse(job.bound) as Bound[];
    } else {
      const active = (this.db.prepare("SELECT COUNT(*) AS n FROM publish_jobs WHERE state IN ('waiting', 'publishing')").get() as { n: number }).n;
      if (active >= MAX_ACTIVE_JOBS) return "full";
      if (this.pendingBytes() + item.intentHex.length > MAX_PENDING_BYTES) return "full";
      // Only transactions the node already has: in its mempool or on chain.
      const seen = (await this.call<unknown | null>("getMempoolEntry", [item.txid])) ?? (await this.call<unknown | null>("getTx", [item.txid]));
      if (!seen) return "not_seen";
      let checked: CheckOutput;
      try {
        checked = await this.checkIntent({ mode: "check", txid: item.txid, intent_hex: item.intentHex });
      } catch (e) {
        this.log(`publish check: ${(e as Error).message.slice(0, 200)}`);
        return "unavailable";
      }
      if (!Array.isArray(checked.bound)) return "unbound";
      bound = checked.bound;
      // A job opens only for an item the transaction creates.
      if (!bound.some((b) => b.kind === item.kind && b.metadata_hash === item.metadataHash)) return "unbound";
      // Checked again after the waits above, so concurrent requests can't pass the caps.
      const activeNow = (this.db.prepare("SELECT COUNT(*) AS n FROM publish_jobs WHERE state IN ('waiting', 'publishing')").get() as { n: number }).n;
      if (activeNow >= MAX_ACTIVE_JOBS || this.pendingBytes() + item.intentHex.length > MAX_PENDING_BYTES) return "full";
      const t = this.now();
      this.db
        .prepare("INSERT OR IGNORE INTO publish_jobs (txid, created_at, state, intent_hex, bound, updated_at) VALUES (?, ?, 'waiting', ?, ?, ?)")
        .run(item.txid, t, item.intentHex, JSON.stringify(bound), t);
      job = this.db.prepare("SELECT state, bound FROM publish_jobs WHERE txid = ?").get(item.txid) as { state: string; bound: string };
      bound = JSON.parse(job.bound) as Bound[];
    }
    // The transaction must create exactly this item.
    if (!bound.some((b) => b.kind === item.kind && b.metadata_hash === item.metadataHash)) return "unbound";
    const exists = this.db.prepare("SELECT 1 FROM publish_items WHERE txid = ? AND metadata_hash = ?").get(item.txid, item.metadataHash);
    if (exists) return "queued";
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM publish_items WHERE txid = ?").get(item.txid) as { n: number }).n;
    if (count >= MAX_ITEMS_PER_TX) return "too_many";
    if (this.pendingBytes() + item.manifest.length + (item.image?.length ?? 0) > MAX_PENDING_BYTES) return "full";
    this.db
      .prepare("INSERT OR IGNORE INTO publish_items (txid, metadata_hash, kind, manifest, image, state) VALUES (?, ?, ?, ?, ?, 'queued')")
      .run(item.txid, item.metadataHash, item.kind, item.manifest, item.image);
    return "queued";
  }

  status(txid: string) {
    const job = this.db.prepare("SELECT state, height, error FROM publish_jobs WHERE txid = ?").get(txid) as { state: string; height: number | null; error: string | null } | undefined;
    if (!job) return null;
    const items = this.db.prepare("SELECT metadata_hash AS metadataHash, kind, state FROM publish_items WHERE txid = ? ORDER BY metadata_hash").all(txid);
    return { txid, state: job.state, height: job.height, items };
  }

  /** One pass over the queue. Safe to call often; runs one pass at a time. */
  async step() {
    if (!this.enabled || this.running) return;
    this.running = true;
    try {
      await this.stepInner();
    } finally {
      this.running = false;
    }
  }

  private setJob(
    txid: string,
    fields: { state?: string; height?: number | null; receipt_hex?: string | null; intent_hex?: null; published_from?: number | null; error?: string | null },
  ) {
    const sets: string[] = ["updated_at = ?"];
    const vals: unknown[] = [this.now()];
    for (const [k, v] of Object.entries(fields)) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    this.db.prepare(`UPDATE publish_jobs SET ${sets.join(", ")} WHERE txid = ?`).run(...vals, txid);
  }

  private async stepInner() {
    const t = this.now();
    // Old finished jobs go, with their pictures.
    const old = this.db.prepare("SELECT txid FROM publish_jobs WHERE state NOT IN ('waiting', 'publishing') AND updated_at < ?").all(t - KEEP_DONE_MS) as { txid: string }[];
    for (const { txid } of old) this.forget(txid);

    const jobs = this.db
      .prepare("SELECT txid, created_at, state, height, receipt_hex, intent_hex, published_from FROM publish_jobs WHERE state IN ('waiting', 'publishing') ORDER BY created_at LIMIT ?")
      .all(MAX_ACTIVE_JOBS) as {
      txid: string;
      created_at: number;
      state: string;
      height: number | null;
      receipt_hex: string | null;
      intent_hex: string | null;
      published_from: number | null;
    }[];
    if (jobs.length === 0) return;
    // Receipts first, for every job: a job must be built within 40 blocks of
    // its own, so slow uploads below must never hold it back (L15).
    const chain = await this.call<ChainInfo>("getChainInfo");
    for (const job of jobs) {
      if (job.state !== "waiting") continue;
      try {
        await this.tryReceipt(job, chain.height, t);
      } catch (e) {
        this.log(`publish ${job.txid.slice(0, 12)}: ${(e as Error).message.slice(0, 200)}`);
      }
    }
    // Then uploads, within their own time budget; what is left waits for the
    // next pass without counting as a failed attempt.
    const stopAt = Date.now() + UPLOAD_PASS_MS;
    const publishing = this.db
      .prepare("SELECT txid, receipt_hex, published_from FROM publish_jobs WHERE state = 'publishing' ORDER BY created_at LIMIT ?")
      .all(MAX_ACTIVE_JOBS) as { txid: string; receipt_hex: string | null; published_from: number | null }[];
    for (const job of publishing) {
      if (Date.now() > stopAt) break;
      try {
        if (job.published_from !== null && t - job.published_from > PUBLISH_DEADLINE_MS) this.dropPictures(job.txid, "done", "publishing took too long");
        else if (job.receipt_hex) await this.tryPublish(job.txid, job.receipt_hex, t, stopAt);
      } catch (e) {
        this.log(`publish ${job.txid.slice(0, 12)}: ${(e as Error).message.slice(0, 200)}`);
      }
    }
  }

  private forget(txid: string) {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM publish_items WHERE txid = ?").run(txid);
      this.db.prepare("DELETE FROM publish_jobs WHERE txid = ?").run(txid);
    })();
  }

  private dropPictures(txid: string, state: string, error: string) {
    this.db.prepare("UPDATE publish_items SET image = NULL, state = 'failed' WHERE txid = ? AND state = 'queued'").run(txid);
    this.setJob(txid, { state, error, intent_hex: null });
  }

  private async tryReceipt(job: { txid: string; created_at: number; height: number | null; intent_hex: string | null }, tip: number, t: number) {
    const info = await this.call<{ height: number } | null>("getTx", [job.txid]);
    if (!info) {
      if (t - job.created_at > WAIT_MS) this.dropPictures(job.txid, "expired", "not confirmed in time");
      return;
    }
    const height = info.height;
    if (job.height !== height) this.setJob(job.txid, { height });
    if (tip < height + CONFIRMATIONS) return;
    if (tip > height + LAST_CHANCE_DEPTH) {
      this.dropPictures(job.txid, "too_late", "the block was no longer served");
      return;
    }
    const [block, header, parent] = await Promise.all([
      this.call<string | null>("getBlock", [height]),
      this.call<string | null>("getHeaderByHeight", [height]),
      this.call<string | null>("getHeaderByHeight", [height - 1]),
    ]);
    if (!block || !header || !parent || !job.intent_hex) return;
    const input: ReceiptInput = { block_hex: block, header_hex: header, parent_hex: parent, txid: job.txid, intent_hex: job.intent_hex };
    const built = this.deps.buildReceipt ? await this.deps.buildReceipt(input) : await runTool<ReceiptOutput>(this.deps.receiptTool!, input);
    if (!built.receipt_hex || built.height !== height) {
      this.setJob(job.txid, { error: (built.error ?? "no receipt").slice(0, 200) });
      return;
    }
    const bound = new Set((built.bound ?? []).map((b) => `${b.kind}:${b.metadata_hash}`));
    const items = this.db.prepare("SELECT metadata_hash, kind FROM publish_items WHERE txid = ? AND state = 'queued'").all(job.txid) as { metadata_hash: string; kind: string }[];
    for (const it of items) {
      if (!bound.has(`${it.kind}:${it.metadata_hash}`)) {
        this.db.prepare("UPDATE publish_items SET state = 'unbound', image = NULL WHERE txid = ? AND metadata_hash = ?").run(job.txid, it.metadata_hash);
      }
    }
    this.setJob(job.txid, { state: "publishing", receipt_hex: built.receipt_hex, published_from: t, error: null });
  }

  private async tryPublish(txid: string, receiptHex: string, t: number, stopAt = Infinity) {
    // The node must see the receipt as canonical and confirmed (the media
    // service checks the same with its own node).
    const verified = await this.call<{ merkle_valid?: boolean; canonical?: boolean; confirmed?: boolean }>("verifyReceipt", [receiptHex]);
    if (!verified?.merkle_valid || !verified.canonical || !verified.confirmed) {
      // A reorg: start over from the block (the intent is kept until the job ends).
      if (verified?.merkle_valid && verified.canonical === false) this.setJob(txid, { state: "waiting", receipt_hex: null, height: null, published_from: null });
      return;
    }
    const items = this.db
      .prepare("SELECT metadata_hash, manifest, image, attempts FROM publish_items WHERE txid = ? AND state = 'queued' AND next_try <= ?")
      .all(txid, t) as { metadata_hash: string; manifest: Buffer; image: Buffer | null; attempts: number }[];
    for (const it of items) {
      // Out of time for this pass: the rest stays queued, untouched.
      if (Date.now() > stopAt) return;
      const upload: Upload = {
        schema: 1,
        metadata_hash: it.metadata_hash,
        manifest_hex: it.manifest.toString("hex"),
        image_hex: it.image ? it.image.toString("hex") : null,
        receipt_hex: receiptHex,
      };
      let result: PostResult = "retry";
      try {
        result = this.deps.postPublish ? await this.deps.postPublish(upload) : await this.post(upload);
      } catch {
        result = "retry";
      }
      if (result === "ok") {
        this.db.prepare("UPDATE publish_items SET state = 'published', image = NULL WHERE txid = ? AND metadata_hash = ?").run(txid, it.metadata_hash);
      } else {
        const attempts = it.attempts + 1;
        const state = result === "permanent" || attempts >= MAX_PUBLISH_ATTEMPTS ? "failed" : "queued";
        const next = t + Math.min(60_000 * 2 ** attempts, 6 * 60 * 60 * 1000);
        this.db
          .prepare("UPDATE publish_items SET attempts = ?, next_try = ?, state = ?, image = CASE WHEN ? = 'failed' THEN NULL ELSE image END WHERE txid = ? AND metadata_hash = ?")
          .run(attempts, next, state, state, txid, it.metadata_hash);
      }
    }
    const left = (this.db.prepare("SELECT COUNT(*) AS n FROM publish_items WHERE txid = ? AND state = 'queued'").get(txid) as { n: number }).n;
    if (left > 0) return;
    // Done once every item the transaction creates has arrived and is final,
    // or the phone had its chance to hand over the rest.
    const row = this.db.prepare("SELECT bound, published_from FROM publish_jobs WHERE txid = ?").get(txid) as { bound: string; published_from: number | null };
    const have = new Set((this.db.prepare("SELECT metadata_hash FROM publish_items WHERE txid = ?").all(txid) as { metadata_hash: string }[]).map((r) => r.metadata_hash));
    const all = (JSON.parse(row.bound) as Bound[]).every((b) => have.has(b.metadata_hash));
    if (all || (row.published_from !== null && t - row.published_from > LATE_ITEMS_MS)) this.setJob(txid, { state: "done", intent_hex: null });
  }

  private async post(upload: Upload): Promise<PostResult> {
    const url = new URL("publish", this.deps.mediaOrigin);
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(upload),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    const body = await readBounded(res, MAX_MANIFEST_BYTES);
    if (!body) return "retry";
    if (!res.ok) {
      this.log(`media service refused ${upload.metadata_hash.slice(0, 12)}: ${res.status} ${Buffer.from(body).toString("utf8").slice(0, 200)}`);
      // A refusal of the request itself is final; overload and outages are retried.
      return res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429 ? "permanent" : "retry";
    }
    try {
      return (JSON.parse(Buffer.from(body).toString("utf8")) as { metadata_hash?: string }).metadata_hash === upload.metadata_hash ? "ok" : "retry";
    } catch {
      return "retry";
    }
  }
}

export function registerPublishRoutes(app: FastifyInstance, publisher: Publisher) {
  // Two limits, so a few clients that stall their uploads can't block
  // publishing for everyone:
  // - receiving: bodies still arriving. Wide (RECEIVING / RECEIVING_PER_CLIENT),
  //   so a stalled upload only holds a receiving place, and an idle socket is
  //   dropped after UPLOAD_IDLE_MS without data.
  // - handling: uploads whose body has fully arrived (MAX_UPLOADS /
  //   MAX_UPLOADS_PER_CLIENT). Taken only after the body is read.
  const receiving = makeCounter(RECEIVING, RECEIVING_PER_CLIENT);
  const handling = makeCounter(MAX_UPLOADS, MAX_UPLOADS_PER_CLIENT);
  const busy = (reply: FastifyReply) => {
    reply.code(503).send({ error: { code: "busy", message: "The wallet server is busy. Try again in a moment." } });
    return reply;
  };

  app.post<{ Body: Body }>(
    "/v1/publish",
    {
      // One item per request: a collection, or one NFT of a mint (picture up to 4 MB as hex).
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      bodyLimit: 2 * MAX_IMAGE_BYTES + 2 * MAX_MANIFEST_BYTES + MAX_INTENT_HEX + 4096,
      // Before the body is read: refuse at once when publishing is off or too
      // many bodies are already coming in.
      onRequest: async (req, reply) => {
        if (!publisher.enabled) {
          reply.code(503).send({ error: { code: "publish_unavailable", message: "Publishing details is not available right now." } });
          return reply;
        }
        const key = clientKey(req.ip);
        if (!receiving.take(req, key)) return busy(reply);
        // A connection that sends nothing for a while is closed (a slow
        // trickle is still bounded by the server's 2 minute request timeout).
        idle(req.raw.socket, UPLOAD_IDLE_MS);
        // The response's "close" always fires, also when the client hangs up
        // after sending everything (then the hooks below may not run).
        reply.raw.once("close", () => {
          idle(req.raw.socket, 0);
          receiving.release(req, key);
          handling.release(req, key);
        });
      },
      // The body has arrived: it no longer counts as receiving, and it takes a
      // handling place now.
      preHandler: async (req, reply) => {
        const key = clientKey(req.ip);
        receiving.release(req, key);
        idle(req.raw.socket, 0);
        if (!handling.take(req, key)) return busy(reply);
      },
      onResponse: async (req) => {
        const key = clientKey(req.ip);
        receiving.release(req, key);
        handling.release(req, key);
      },
      onRequestAbort: async (req) => {
        const key = clientKey(req.ip);
        receiving.release(req, key);
        handling.release(req, key);
      },
    },
    async (req, reply) => {
      const item = checkItem(req.body ?? {});
      const r = await publisher.enqueue(item);
      if (r === "unavailable") {
        reply.code(503);
        return { error: { code: "publish_unavailable", message: "Publishing details is not available right now." } };
      }
      if (r === "not_seen") {
        reply.code(404);
        return { error: { code: "not_seen", message: "The network hasn't seen this transaction yet. Try again shortly." } };
      }
      if (r === "unbound") {
        reply.code(400);
        return { error: { code: "unbound", message: "These details aren't created by this transaction." } };
      }
      if (r === "full") {
        reply.code(503);
        return { error: { code: "busy", message: "The wallet server is busy. Try again later." } };
      }
      if (r === "closed") {
        reply.code(409);
        return { error: { code: "closed", message: "This transaction's details were already handled." } };
      }
      if (r === "too_many") {
        reply.code(400);
        return { error: { code: "too_many", message: "Too many items for one transaction." } };
      }
      return publisher.status(item.txid);
    },
  );

  app.get<{ Params: { txid: string } }>("/v1/publish/:txid", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    if (!ID_RE.test(req.params.txid)) {
      reply.code(400);
      return { error: { code: "bad_request", message: "The transaction ID is not valid." } };
    }
    const s = publisher.status(req.params.txid);
    if (!s) {
      reply.code(404);
      return { error: { code: "not_found", message: "Nothing is queued for this transaction." } };
    }
    return s;
  });
}
