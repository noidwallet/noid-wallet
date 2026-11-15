// Client for the wallet backend (/backend). The phone never sends secrets here:
// it only reads public chain data and submits finished, proven transactions.
import type { FeeContext, Utxo } from './core';

const DEFINITE_REJECTIONS = new Set(['fee_too_low', 'stale_anchor', 'stale_inputs', 'inputs_spent', 'busy', 'rejected']);

/**
 * What the wallet shows for each answer the server can give. The server's own
 * words are never shown: a dishonest server could use them to tell the user
 * to do something unsafe.
 */
const APP_TEXT: Record<string, string> = {
  fee_too_low: 'The network fee rose while you were sending. Try again.',
  stale_anchor: 'A new block arrived while your payment was being prepared. Try again.',
  stale_inputs: 'Your balance changed while your payment was being prepared. Try again.',
  inputs_spent: 'Some of the money this payment used was already spent. Refresh and try again.',
  busy: 'The network is busy. Try again in a minute.',
  rejected: 'The network refused this payment.',
  node_error: 'The wallet server had a problem. Try again in a minute.',
  node_unavailable: 'The wallet server cannot reach the network right now. Try again in a minute.',
  price_unavailable: 'The NOID price is not available right now.',
  fx_unavailable: 'Exchange rates are not available right now.',
  push_disabled: 'This wallet server does not send notifications.',
  push_refused: 'The wallet server could not turn on notifications for this address right now.',
  unknown_status: 'The network did not answer in time. Your wallet is checking whether it went through.',
  bad_request: 'The wallet server could not read this request.',
  rate_limited: 'Too many requests. Wait a minute and try again.',
  bad_response: 'The wallet server sent an answer this wallet cannot use.',
  assets_unsupported: 'This wallet server does not show tokens yet.',
  media_missing: 'This token has no published name or picture.',
  media_unavailable: 'Token names and pictures are not available right now.',
  media_disabled: 'This wallet server does not show token names and pictures.',
  media_too_large: 'This token’s picture is too large to show.',
  state_changed: 'A new block arrived while the transfer was being prepared. Try again.',
  cannot_prepare: 'Your wallet server could not prepare this transfer. Check that you still hold it and have a little NOID for the fees, then try again.',
};

/** App text for a server answer (exported for tests). */
export function appText(code: string, status: number): string {
  if (status === 429) return APP_TEXT.rate_limited!;
  if (Object.prototype.hasOwnProperty.call(APP_TEXT, code)) return APP_TEXT[code]!;
  // Only a short, plain code is ever repeated back (never server-written text).
  const shown = /^[a-z0-9_]{1,40}$/.test(code) ? code : 'unknown';
  return `The wallet server could not do this right now (error ${status || shown}).`;
}

const PUBLISH_STATES = new Set(['waiting', 'publishing', 'done', 'expired', 'too_late']);
const ITEM_STATES = new Set(['queued', 'published', 'unbound', 'failed']);
function isPublishStatus(r: PublishStatus, txid: string): boolean {
  return (
    !!r &&
    r.txid === txid &&
    PUBLISH_STATES.has(r.state) &&
    Array.isArray(r.items) &&
    r.items.length <= 64 &&
    r.items.every((i) => !!i && /^[0-9a-f]{64}$/.test(i.metadataHash) && ITEM_STATES.has(i.state))
  );
}

const DIRECTIONS = new Set(['sent', 'received', 'self', 'mined', 'contract', 'token_in', 'nft_in']);
const ADDRESS_RE = /^o1[02-9ac-hj-np-z]{20,100}$/;
const VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const isCountValue = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/**
 * One history row as the app will show it. Exported so a saved snapshot is
 * checked the same way when it is loaded again.
 */
export function isHistoryItem(i: unknown): i is HistoryItem {
  const h = i as HistoryItem | null;
  return (
    !!h &&
    typeof h === 'object' &&
    typeof h.txid === 'string' &&
    /^[0-9a-f]{64}$/.test(h.txid) &&
    isCountValue(h.height) &&
    isCountValue(h.time) &&
    typeof h.direction === 'string' &&
    DIRECTIONS.has(h.direction) &&
    isCountValue(h.amount) &&
    isCountValue(h.fee) &&
    (h.walletFee === undefined || h.walletFee === null || isCountValue(h.walletFee)) &&
    (h.blockHash === undefined || h.blockHash === null || (typeof h.blockHash === 'string' && /^[0-9a-f]{64}$/.test(h.blockHash))) &&
    (h.counterparty === null || (typeof h.counterparty === 'string' && ADDRESS_RE.test(h.counterparty))) &&
    okReceivedItem(h)
  );
}

/** A received token or NFT row names what arrived; other rows name nothing. */
function okReceivedItem(h: HistoryItem): boolean {
  const arrival = h.direction === 'token_in' || h.direction === 'nft_in';
  const none = (v: unknown) => v === undefined || v === null;
  if (!arrival) return none(h.itemId) && none(h.itemUnits) && none(h.itemCount);
  return (
    typeof h.itemId === 'string' &&
    /^[0-9a-f]{64}$/.test(h.itemId) &&
    (h.itemUnits === null || (typeof h.itemUnits === 'string' && /^\d{1,20}$/.test(h.itemUnits))) &&
    typeof h.itemCount === 'number' &&
    Number.isSafeInteger(h.itemCount) &&
    h.itemCount >= 1 &&
    h.amount === 0
  );
}

/** App versions the server announces: x.y.z or nothing. */
function okAppVersions(app: unknown): boolean {
  if (app === undefined) return true;
  if (!app || typeof app !== 'object') return false;
  const a = app as { latest?: unknown; min?: unknown };
  const ok = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && VERSION_RE.test(v));
  return ok(a.latest) && ok(a.min);
}

/** Exchange rates: currency code to a positive finite number. */
function okRates(rates: unknown): boolean {
  if (rates === undefined) return true;
  if (!rates || typeof rates !== 'object' || Array.isArray(rates)) return false;
  return Object.entries(rates as Record<string, unknown>).every(
    ([k, v]) => /^[A-Z]{3}$/.test(k) && typeof v === 'number' && Number.isFinite(v) && v > 0,
  );
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 0,
    readonly retryable = false,
  ) {
    super(message);
  }
  /**
   * True when we cannot know whether the server acted on the request
   * (network drop, timeout, 5xx). A submit that ends this way may have
   * gone through and must never be rebuilt.
   */
  get ambiguous(): boolean {
    // Only answers our own server gives BEFORE relaying count as a definite
    // "not sent". Anything else (a proxy's 4xx, a timeout, a 5xx) might have
    // reached the network, so the saved transaction must be kept and re-sent.
    if (this.status === 422 && DEFINITE_REJECTIONS.has(this.code)) return false;
    if (this.status === 400 && this.code === 'bad_request') return false;
    if (this.status === 429) return false;
    // Our server's own "busy" on submit comes before it relays anything.
    if (this.status === 503 && this.code === 'busy' && this.retryable) return false;
    return true;
  }
}

export interface Status extends FeeContext {
  height: number;
  synced: boolean;
  syncStage: string;
  peers: number | null;
  /** Optional server features; missing on older servers. */
  features?: { price?: boolean; push?: boolean; assets?: boolean; media?: boolean; headers?: boolean; nativeSend?: boolean; nativeActions?: boolean; publish?: boolean; slotProofs?: boolean };
  /** App versions the server announces (see backend config). */
  app?: { latest?: string | null; min?: string | null };
}

export interface Price {
  usd: number;
  ngn: number | null;
  /** Units of each supported currency per 1 USD (see lib/currencies). */
  rates?: Record<string, number>;
  source: string;
  updatedAt: number;
  /** How old the price was when the server sent it (ms; server clock, so no phone clock skew). */
  ageMs?: number;
  /** When this phone received it (set by the wallet, phone clock). */
  receivedAt?: number;
  /** False when it is far off the last price this phone trusted: no typed-currency amounts. */
  typingOk?: boolean;
}

export type NativePrepareBody =
  | { owner: string; action: 'transfer_token'; assetId: string; units: string; recipient: string }
  | { owner: string; action: 'transfer_nft'; collectionId: string; serial: string; recipient: string }
  | { owner: string; action: 'create_collection'; maximumItems: string; metadataHash: string }
  | { owner: string; action: 'mint_nfts'; collectionId: string; metadataHashes: string[] }
  | { owner: string; action: 'burn_token'; assetId: string; units: string };

/** One collection's or NFT's details for the server to publish once the transaction confirms. */
export interface PublishItem {
  txid: string;
  intentHex: string;
  kind: 'collection' | 'nft';
  metadataHash: string;
  manifestHex: string;
  /** The prepared PNG, base64: a third smaller to upload than hex. */
  imageBase64?: string;
}

export interface PublishStatus {
  txid: string;
  state: 'waiting' | 'publishing' | 'done' | 'expired' | 'too_late';
  height: number | null;
  items: { metadataHash: string; kind: string; state: 'queued' | 'published' | 'unbound' | 'failed' }[];
}

export interface NativePrepared {
  /** The node's NativeClientPlan, passed to the core as it came. */
  plan: unknown;
  slotHints: number[];
  relayFloor: number;
}

export interface Prepared extends FeeContext {
  epochAnchorHex: string;
  slotHints: number[];
  height: number;
}

export interface HistoryItem {
  txid: string;
  height: number;
  time: number;
  /** token_in / nft_in: a token or NFT arrived (no NOID; amount 0). */
  direction: 'sent' | 'received' | 'self' | 'mined' | 'contract' | 'token_in' | 'nft_in';
  amount: number;
  fee: number;
  /** NOID wallet fee paid with this send (servers that know the fee address). */
  walletFee?: number;
  counterparty: string | null;
  /** Id of the block it is in, for the phone's own chain check (newer servers). */
  blockHash?: string | null;
  /** token_in: the token ID; nft_in: the (first) NFT's collection ID. */
  itemId?: string | null;
  /** token_in: units received; nft_in: the (first) NFT's serial. Null when not exact. */
  itemUnits?: string | null;
  /** How many NFTs arrived (1 for tokens). */
  itemCount?: number | null;
}

/** One Parano1d v2.1 State record, passed on as the node sent it (checked by the core). */
export interface AssetRecord {
  root: string;
  kind: number;
  openingHex: string;
  dependencyHex: string | null;
  slotIndex: number;
  creationId: string;
  amountMicronoid: string;
  /** Decimal string (u64: a sender can lock tokens until any height). */
  unlockHeight: string;
  reserved: boolean;
}

export interface AssetsPage {
  owner: string;
  height: number;
  blockHash: string;
  stateRoot: string;
  holdings: AssetRecord[];
  /** False when the address holds more records than the server reads at once. */
  complete: boolean;
}

export interface AssetMarket {
  height: number;
  blockHash: string;
  stateRoot: string;
  item: { key: string; primary: AssetRecord; related: AssetRecord[] } | null;
}

export type TxStatus =
  | { txid: string; status: 'pending' | 'unknown' }
  | { txid: string; status: 'confirmed'; height: number; confirmations: number; blockHash?: string };

/** One page of raw block headers (hex), contiguous from `from`. */
export interface HeadersPage {
  from: number;
  tip: number;
  headers: string[];
}
export const HEADERS_PAGE = 300;

/** Hermes may not ship AbortSignal.timeout, so build the timeout by hand. */
function timeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

export function createApi(baseUrl: string, _installId = '') {
  const base = baseUrl.replace(/\/+$/, '');

  async function request<T>(path: string, init?: RequestInit, timeoutMs = 20_000): Promise<T> {
    const t = timeoutSignal(timeoutMs);
    let res: Response;
    try {
      res = await fetch(base + path, {
        ...init,
        // No device identifier is sent: the server limits by IP address only.
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
        signal: t.signal,
      });
    } catch {
      throw new ApiError('offline', 'Cannot reach the wallet server. Check your connection.');
    } finally {
      t.clear();
    }
    const body = (await res.json().catch(() => ({}))) as {
      error?: { code: string; message: string; retryable?: boolean };
    } & T;
    if (!res.ok || body.error) {
      const code = typeof body.error?.code === 'string' ? body.error.code : 'http_error';
      throw new ApiError(code, appText(code, res.status), res.status, body.error?.retryable === true);
    }
    return body;
  }

  /** A field that must be a whole number of base units (or height), 0 or more. */
  const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const isHex64 = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
  const isDecimal = (s: unknown): s is string => typeof s === 'string' && /^(0|[1-9]\d{0,19})$/.test(s);
  const isRecord = (h: AssetRecord | null | undefined): boolean =>
    !!h &&
    isHex64(h.root) &&
    isCount(h.kind) &&
    typeof h.openingHex === 'string' &&
    h.openingHex.length <= 4096 &&
    (h.dependencyHex === null || (typeof h.dependencyHex === 'string' && h.dependencyHex.length <= 4096)) &&
    isCount(h.slotIndex) &&
    isDecimal(h.creationId) &&
    isDecimal(h.amountMicronoid) &&
    isDecimal(h.unlockHeight) &&
    typeof h.reserved === 'boolean';
  function check<T>(value: T, ok: boolean): T {
    if (!ok) throw new ApiError('bad_response', APP_TEXT.bad_response!, 200);
    return value;
  }

  return {
    status: async () => {
      const r = await request<Status>('/v1/status');
      return check(
        r,
        isCount(r.height) &&
          isCount(r.activeSlotCount) &&
          isCount(r.logSlots) &&
          isCount(r.relayFloor) &&
          typeof r.synced === 'boolean' &&
          okAppVersions(r.app),
      );
    },
    utxos: async (address: string) => {
      const r = await request<{ address: string; balance: number; utxos: Utxo[] }>(`/v1/address/${address}/utxos`);
      const ok =
        r.address === address &&
        Array.isArray(r.utxos) &&
        r.utxos.every((u) => u && isCount(u.slotIndex) && isCount(u.value) && typeof u.creationId === 'string' && /^(0|[1-9]\d{0,19})$/.test(u.creationId)) &&
        new Set(r.utxos.map((u) => u.slotIndex)).size === r.utxos.length &&
        isCount(r.balance) &&
        r.balance === r.utxos.reduce((sum, u) => sum + u.value, 0);
      return check(r, ok);
    },
    prepare: async (outputs: 1 | 2 | 3) => {
      const r = await request<Prepared>('/v1/prepare', { method: 'POST', body: JSON.stringify({ outputs }) });
      const ok =
        isCount(r.height) &&
        isCount(r.activeSlotCount) &&
        isCount(r.logSlots) &&
        isCount(r.relayFloor) &&
        typeof r.epochAnchorHex === 'string' &&
        /^[0-9a-f]+$/i.test(r.epochAnchorHex) &&
        Array.isArray(r.slotHints) &&
        r.slotHints.every(isCount);
      return check(r, ok);
    },
    /** Idempotent: resubmitting the same intent returns success, never a second payment. */
    submit: (intentHex: string, txid: string) =>
      request<{ txid: string; already?: boolean }>(
        '/v1/submit',
        { method: 'POST', body: JSON.stringify({ intentHex, txid }) },
        100_000,
      ),
    tx: async (txid: string) => {
      const r = await request<TxStatus>(`/v1/tx/${txid}`);
      const ok =
        r.txid === txid &&
        (r.status === 'pending' ||
          r.status === 'unknown' ||
          (r.status === 'confirmed' &&
            isCount(r.height) &&
            isCount(r.confirmations) &&
            (r.blockHash === undefined || isHex64(r.blockHash))));
      return check(r, ok);
    },
    /**
     * The node's unsigned plan for a token or NFT transfer from `owner`. Only
     * its shape is checked here; the core decodes and checks every input and
     * output before anything is signed (core/src/native_send.rs).
     */
    nativePrepare: async (body: NativePrepareBody) => {
      const r = await request<NativePrepared>('/v1/native/prepare', { method: 'POST', body: JSON.stringify(body) }, 90_000);
      const p = r.plan as Record<string, unknown> | null;
      const ok =
        !!p &&
        typeof p === 'object' &&
        p.schema_version === 1 &&
        typeof p.owner === 'string' &&
        p.owner === body.owner &&
        isCount(p.candidate_height) &&
        typeof p.parent_header_hex === 'string' &&
        /^[0-9a-f]{424}$/.test(p.parent_header_hex) &&
        isHex64(p.chain_id) &&
        isHex64(p.epoch_anchor) &&
        p.owner_authorization_version === 4 &&
        p.intent_kind === 'operation' &&
        typeof p.unsigned_intent_hex === 'string' &&
        p.unsigned_intent_hex.length <= 400_000 &&
        /^[0-9a-f]+$/.test(p.unsigned_intent_hex) &&
        Array.isArray(r.slotHints) &&
        r.slotHints.length <= 16 &&
        r.slotHints.every(isCount) &&
        isCount(r.relayFloor);
      return check(r, ok);
    },
    /** Hand the server a new collection's or NFT's details to publish after confirmation. */
    publish: async (item: PublishItem) => {
      // Up to 4 MB of picture: give slow connections time.
      const r = await request<PublishStatus>('/v1/publish', { method: 'POST', body: JSON.stringify(item) }, 120_000);
      return check(r, isPublishStatus(r, item.txid));
    },
    publishStatus: async (txid: string) => {
      const r = await request<PublishStatus>(`/v1/publish/${txid}`);
      return check(r, isPublishStatus(r, txid));
    },
    /**
     * Coin proofs for sorted, unique slot indices: one proof per node-sized
     * piece. Only the shape is checked here; the core checks each proof
     * against a header the phone checked itself (core/src/slot_proof.rs).
     */
    slotProofs: async (indices: number[]) => {
      const r = await request<{ proofs: unknown[]; rest?: number[] }>('/v1/slots/proof', { method: 'POST', body: JSON.stringify({ indices }) }, 60_000);
      const ok =
        Array.isArray(r.proofs) &&
        r.proofs.length >= 1 &&
        r.proofs.length <= indices.length &&
        (r.rest === undefined || (Array.isArray(r.rest) && r.rest.length < indices.length && r.rest.every(isCount))) &&
        r.proofs.every((p) => !!p && typeof p === 'object' && Array.isArray((p as { slots?: unknown }).slots));
      return check(r, ok);
    },
    /** Raw headers from `from`, for the core to check (never trusted as given). */
    headers: async (from: number, count = HEADERS_PAGE) => {
      const r = await request<HeadersPage>(`/v1/headers?from=${from}&count=${count}`, undefined, 30_000);
      const ok =
        r.from === from &&
        isCount(r.tip) &&
        Array.isArray(r.headers) &&
        r.headers.length <= count &&
        r.headers.every((h) => typeof h === 'string' && /^[0-9a-f]{424}$/.test(h));
      return check(r, ok);
    },
    /** Tokens and NFTs: the node's raw records, checked by the core before use. */
    assets: async (address: string) => {
      const r = await request<AssetsPage>(`/v1/address/${address}/assets`, undefined, 30_000);
      const ok =
        r.owner === address &&
        isCount(r.height) &&
        isHex64(r.blockHash) &&
        isHex64(r.stateRoot) &&
        typeof r.complete === 'boolean' &&
        Array.isArray(r.holdings) &&
        r.holdings.length <= 4096 &&
        r.holdings.every(isRecord);
      return check(r, ok);
    },
    asset: async (assetId: string) => {
      const r = await request<AssetMarket>(`/v1/asset/${assetId}`);
      const item = r.item;
      const ok =
        isCount(r.height) &&
        isHex64(r.blockHash) &&
        isHex64(r.stateRoot) &&
        (item === null ||
          (!!item &&
            typeof item.key === 'string' &&
            isRecord(item.primary) &&
            Array.isArray(item.related) &&
            item.related.length <= 4 &&
            item.related.every(isRecord)));
      return check(r, ok);
    },
    /** Public token or NFT details (checked by the core against the hash in State). */
    mediaMetadata: async (hash: string) => {
      const r = await request<{ hash: string; text: string }>(`/v1/media/metadata/${hash}`);
      return check(r, r.hash === hash && typeof r.text === 'string' && r.text.length <= 8192);
    },
    /** Where to download a token or NFT picture (checked by the core after download). */
    mediaImageUrl: (hash: string) => `${base}/v1/media/image/${hash}`,
    price: async () => {
      const r = await request<Price>('/v1/price', undefined, 10_000);
      const ok =
        typeof r.usd === 'number' &&
        Number.isFinite(r.usd) &&
        r.usd > 0 &&
        (r.ngn === null || r.ngn === undefined || (typeof r.ngn === 'number' && Number.isFinite(r.ngn) && r.ngn > 0)) &&
        okRates(r.rates) &&
        isCount(r.updatedAt) &&
        (r.ageMs === undefined || (typeof r.ageMs === 'number' && Number.isFinite(r.ageMs)));
      // A negative age would keep a price "fresh" forever.
      return check({ ...r, ...(r.ageMs !== undefined ? { ageMs: Math.max(0, r.ageMs) } : {}) }, ok);
    },
    /** Exchange rates only (units per 1 USD), for when the server has no NOID price. */
    fx: async () => {
      const r = await request<{ rates: Record<string, number>; updatedAt: number; ageMs?: number }>('/v1/fx', undefined, 10_000);
      const ok =
        r.rates !== undefined &&
        okRates(r.rates) &&
        isCount(r.updatedAt) &&
        (r.ageMs === undefined || (typeof r.ageMs === 'number' && Number.isFinite(r.ageMs)));
      return check({ ...r, ...(r.ageMs !== undefined ? { ageMs: Math.max(0, r.ageMs) } : {}) }, ok);
    },
    pushSubscribe: (address: string, token: string) =>
      request<{ ok: true }>('/v1/push/subscribe', { method: 'POST', body: JSON.stringify({ address, token }) }),
    pushUnsubscribe: (address: string, token: string) =>
      request<{ ok: true }>('/v1/push/unsubscribe', { method: 'POST', body: JSON.stringify({ address, token }) }),
    /** Which of these addresses were ever used (servers from before this return 404). */
    addressesUsed: async (addresses: string[]) => {
      const r = await request<{ used: string[] }>('/v1/addresses/used', { method: 'POST', body: JSON.stringify({ addresses }) });
      return check(r, Array.isArray(r.used) && r.used.every((a) => typeof a === 'string'));
    },
    history: async (address: string, before?: string) => {
      const r = await request<{ items: HistoryItem[]; nextBefore: string | null; indexedFrom: number | null }>(
        // native=1: include received token and NFT rows (servers without them ignore it).
        `/v1/address/${address}/history?native=1${before ? `&before=${encodeURIComponent(before)}` : ''}`,
      );
      const ok =
        Array.isArray(r.items) &&
        r.items.length <= 200 &&
        r.items.every(isHistoryItem) &&
        (r.nextBefore === null || r.nextBefore === undefined || typeof r.nextBefore === 'string');
      return check(r, ok);
    },
  };
}

export type Api = ReturnType<typeof createApi>;

declare const __DEV__: boolean | undefined;
const DEV_BUILD = typeof __DEV__ !== 'undefined' && !!__DEV__;

/**
 * https everywhere. Plain http only in test builds, for a server on your own
 * Wi-Fi: the release app never talks to a server without encryption.
 */
export function isAllowedServerUrl(url: string, allowHttp: boolean = DEV_BUILD): boolean {
  // No user:pass@ part, a plain host, an optional port and path.
  const m = /^(https?):\/\/([a-z0-9.-]+)(:\d{1,5})?(\/[^\s]*)?$/i.exec(url.trim());
  if (!m) return false;
  if (m[1]!.toLowerCase() === 'https') return true;
  if (!allowHttp) return false;
  const host = m[2]!.toLowerCase();
  if (host === 'localhost') return true;
  // Plain http only to a private IP address written as numbers.
  const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ip || ip.slice(1).some((p) => Number(p) > 255)) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}
