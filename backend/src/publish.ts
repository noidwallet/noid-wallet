import type { FastifyInstance } from "fastify";
import { blake3 } from "@noble/hashes/blake3";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

import type { Db } from "./db.js";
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
 * and receipt themselves. Limits keep the queue and storage bounded.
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
const MAX_INTENTS_PER_TX = 4;
/** Unpublished pictures kept at once, in all. */
const MAX_PENDING_BYTES = 300 * 1024 * 1024;
/** Build the receipt after this many blocks on top (reorg margin)... */
const CONFIRMATIONS = 2;
/** ...and before the node prunes the body (18 + 18 + 6 = 42 blocks retained). */
const LAST_CHANCE_DEPTH = 40;
/** A transaction not confirmed within this long is dropped. */
const WAIT_MS = 3 * 60 * 60 * 1000;
const MAX_PUBLISH_ATTEMPTS = 8;
const KEEP_DONE_MS = 7 * 24 * 60 * 60 * 1000;

export interface PublishDeps {
  rpc?: <T>(method: RpcMethod, params?: unknown[], timeoutMs?: number) => Promise<T>;
  /** Media service origin, e.g. https://tradedata.parano1d.org/. Unset: off. */
  mediaOrigin?: string;
  /** Path to the noid-receipt tool. Unset or missing: off. */
  receiptTool?: string;
  /** Replaces running the tool (tests). */
  buildReceipt?: (input: ReceiptInput) => Promise<ReceiptOutput>;
  /** Replaces the POST to the media service (tests). */
  postPublish?: (upload: Upload) => Promise<boolean>;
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
  bound?: { kind: string; metadata_hash: string }[];
  error?: string;
}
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
  if (parsed.schema !== 1 || parsed.kind !== body.kind) throw badRequest("The details are for a different kind of asset.");
  let image: Buffer | null = null;
  if (parsed.image) {
    image = hexBytes(body.imageHex, MAX_IMAGE_BYTES, "The picture");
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
  } else if (body.imageHex !== undefined && body.imageHex !== null) {
    throw badRequest("The details have no picture.");
  }
  return { txid: body.txid, intentHex, kind: body.kind, metadataHash: body.metadataHash, manifest, image };
}

export function migratePublish(db: Db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS publish_jobs (
      txid TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      state TEXT NOT NULL,            -- waiting | publishing | done | expired | too_late
      height INTEGER,
      receipt_hex TEXT,
      updated_at INTEGER NOT NULL,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS publish_intents (
      txid TEXT NOT NULL,
      intent_hex TEXT NOT NULL,
      PRIMARY KEY (txid, intent_hex)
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

async function runTool(tool: string, input: ReceiptInput): Promise<ReceiptOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(tool, [], { stdio: ["pipe", "pipe", "ignore"], timeout: 30_000 });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      out += d;
      if (out.length > 4 * 1024 * 1024) child.kill();
    });
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolve(JSON.parse(out) as ReceiptOutput);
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
    const r = this.db.prepare("SELECT COALESCE(SUM(LENGTH(image) + LENGTH(manifest)), 0) AS n FROM publish_items WHERE state = 'queued'").get() as { n: number };
    return r.n;
  }

  /** Queue one item. Returns false when the queue is full. */
  enqueue(item: CheckedItem): "queued" | "full" | "closed" | "too_many" {
    const t = this.now();
    const job = this.db.prepare("SELECT state FROM publish_jobs WHERE txid = ?").get(item.txid) as { state: string } | undefined;
    if (job && job.state !== "waiting" && job.state !== "publishing") return "closed";
    const exists = this.db.prepare("SELECT 1 FROM publish_items WHERE txid = ? AND metadata_hash = ?").get(item.txid, item.metadataHash);
    if (!exists) {
      const count = (this.db.prepare("SELECT COUNT(*) AS n FROM publish_items WHERE txid = ?").get(item.txid) as { n: number }).n;
      if (count >= MAX_ITEMS_PER_TX) return "too_many";
      if (this.pendingBytes() + item.manifest.length + (item.image?.length ?? 0) > MAX_PENDING_BYTES) return "full";
    }
    const intents = (this.db.prepare("SELECT COUNT(*) AS n FROM publish_intents WHERE txid = ?").get(item.txid) as { n: number }).n;
    const knownIntent = this.db.prepare("SELECT 1 FROM publish_intents WHERE txid = ? AND intent_hex = ?").get(item.txid, item.intentHex);
    if (!knownIntent && intents >= MAX_INTENTS_PER_TX) return "too_many";
    this.db.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO publish_jobs (txid, created_at, state, updated_at) VALUES (?, ?, 'waiting', ?)").run(item.txid, t, t);
      this.db.prepare("INSERT OR IGNORE INTO publish_intents (txid, intent_hex) VALUES (?, ?)").run(item.txid, item.intentHex);
      this.db
        .prepare("INSERT OR IGNORE INTO publish_items (txid, metadata_hash, kind, manifest, image, state) VALUES (?, ?, ?, ?, ?, 'queued')")
        .run(item.txid, item.metadataHash, item.kind, item.manifest, item.image);
    })();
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

  private setJob(txid: string, fields: { state?: string; height?: number | null; receipt_hex?: string | null; error?: string | null }) {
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

    const jobs = this.db.prepare("SELECT txid, created_at, state, height, receipt_hex FROM publish_jobs WHERE state IN ('waiting', 'publishing') ORDER BY created_at LIMIT 50").all() as {
      txid: string;
      created_at: number;
      state: string;
      height: number | null;
      receipt_hex: string | null;
    }[];
    if (jobs.length === 0) return;
    const chain = await this.call<ChainInfo>("getChainInfo");
    for (const job of jobs) {
      try {
        if (job.state === "waiting") await this.tryReceipt(job, chain.height, t);
        else await this.tryPublish(job.txid, job.receipt_hex!, t);
      } catch (e) {
        this.log(`publish ${job.txid.slice(0, 12)}: ${(e as Error).message.slice(0, 200)}`);
      }
    }
  }

  private forget(txid: string) {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM publish_items WHERE txid = ?").run(txid);
      this.db.prepare("DELETE FROM publish_intents WHERE txid = ?").run(txid);
      this.db.prepare("DELETE FROM publish_jobs WHERE txid = ?").run(txid);
    })();
  }

  private dropPictures(txid: string, state: string, error: string) {
    this.db.prepare("UPDATE publish_items SET image = NULL, state = 'failed' WHERE txid = ? AND state = 'queued'").run(txid);
    this.setJob(txid, { state, error });
  }

  private async tryReceipt(job: { txid: string; created_at: number; height: number | null }, tip: number, t: number) {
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
    if (!block || !header || !parent) return;
    const intents = this.db.prepare("SELECT intent_hex FROM publish_intents WHERE txid = ?").all(job.txid) as { intent_hex: string }[];
    let built: ReceiptOutput | null = null;
    let lastError = "";
    for (const { intent_hex } of intents) {
      const input: ReceiptInput = { block_hex: block, header_hex: header, parent_hex: parent, txid: job.txid, intent_hex };
      const out = this.deps.buildReceipt ? await this.deps.buildReceipt(input) : await runTool(this.deps.receiptTool!, input);
      if (out.receipt_hex && out.height === height) {
        built = out;
        break;
      }
      lastError = out.error ?? "no receipt";
    }
    if (!built) {
      this.setJob(job.txid, { error: lastError.slice(0, 200) });
      return;
    }
    const bound = new Set((built.bound ?? []).map((b) => `${b.kind}:${b.metadata_hash}`));
    const items = this.db.prepare("SELECT metadata_hash, kind FROM publish_items WHERE txid = ? AND state = 'queued'").all(job.txid) as { metadata_hash: string; kind: string }[];
    for (const it of items) {
      if (!bound.has(`${it.kind}:${it.metadata_hash}`)) {
        this.db.prepare("UPDATE publish_items SET state = 'unbound', image = NULL WHERE txid = ? AND metadata_hash = ?").run(job.txid, it.metadata_hash);
      }
    }
    this.setJob(job.txid, { state: "publishing", receipt_hex: built.receipt_hex!, error: null });
    await this.tryPublish(job.txid, built.receipt_hex!, t);
  }

  private async tryPublish(txid: string, receiptHex: string, t: number) {
    // The node must see the receipt as canonical and confirmed (the media
    // service checks the same with its own node).
    const verified = await this.call<{ merkle_valid?: boolean; canonical?: boolean; confirmed?: boolean }>("verifyReceipt", [receiptHex]);
    if (!verified?.merkle_valid || !verified.canonical || !verified.confirmed) {
      // A reorg: start over from the block.
      if (verified?.merkle_valid && verified.canonical === false) this.setJob(txid, { state: "waiting", receipt_hex: null, height: null });
      return;
    }
    const items = this.db
      .prepare("SELECT metadata_hash, manifest, image, attempts FROM publish_items WHERE txid = ? AND state = 'queued' AND next_try <= ?")
      .all(txid, t) as { metadata_hash: string; manifest: Buffer; image: Buffer | null; attempts: number }[];
    for (const it of items) {
      const upload: Upload = {
        schema: 1,
        metadata_hash: it.metadata_hash,
        manifest_hex: it.manifest.toString("hex"),
        image_hex: it.image ? it.image.toString("hex") : null,
        receipt_hex: receiptHex,
      };
      let ok = false;
      try {
        ok = this.deps.postPublish ? await this.deps.postPublish(upload) : await this.post(upload);
      } catch {
        ok = false;
      }
      if (ok) {
        this.db.prepare("UPDATE publish_items SET state = 'published', image = NULL WHERE txid = ? AND metadata_hash = ?").run(txid, it.metadata_hash);
      } else {
        const attempts = it.attempts + 1;
        const state = attempts >= MAX_PUBLISH_ATTEMPTS ? "failed" : "queued";
        const next = t + Math.min(60_000 * 2 ** attempts, 6 * 60 * 60 * 1000);
        this.db
          .prepare("UPDATE publish_items SET attempts = ?, next_try = ?, state = ?, image = CASE WHEN ? = 'failed' THEN NULL ELSE image END WHERE txid = ? AND metadata_hash = ?")
          .run(attempts, next, state, state, txid, it.metadata_hash);
      }
    }
    const left = (this.db.prepare("SELECT COUNT(*) AS n FROM publish_items WHERE txid = ? AND state = 'queued'").get(txid) as { n: number }).n;
    if (left === 0) this.setJob(txid, { state: "done" });
  }

  private async post(upload: Upload): Promise<boolean> {
    const url = new URL("publish", this.deps.mediaOrigin);
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(upload),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    const body = await readBounded(res, MAX_MANIFEST_BYTES);
    if (!body) return false;
    if (!res.ok) {
      this.log(`media service refused ${upload.metadata_hash.slice(0, 12)}: ${res.status} ${Buffer.from(body).toString("utf8").slice(0, 200)}`);
      return false;
    }
    try {
      return (JSON.parse(Buffer.from(body).toString("utf8")) as { metadata_hash?: string }).metadata_hash === upload.metadata_hash;
    } catch {
      return false;
    }
  }
}

export function registerPublishRoutes(app: FastifyInstance, publisher: Publisher) {
  app.post<{ Body: Body }>(
    "/v1/publish",
    // One item per request: a collection, or one NFT of a mint (picture up to 4 MB as hex).
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, bodyLimit: 2 * MAX_IMAGE_BYTES + 2 * MAX_MANIFEST_BYTES + MAX_INTENT_HEX + 4096 },
    async (req, reply) => {
      if (!publisher.enabled) {
        reply.code(503);
        return { error: { code: "publish_unavailable", message: "Publishing details is not available right now." } };
      }
      const item = checkItem(req.body ?? {});
      const r = publisher.enqueue(item);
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
