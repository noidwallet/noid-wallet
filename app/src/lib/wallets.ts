// The list of wallets on this phone (pure logic; lib/storage.ts keeps it).
//
// A wallet is one address. Several wallets can come from the same secret
// (numbered 0, 1, 2...: one backup covers them all), and a wallet can also
// have a secret of its own. Each wallet keeps its own pending payments and
// saved balance; wallets that share a secret share its backup and its gifts.
//
// The wallet NOID had before it could hold several is "main": its secret and
// its files stay exactly where they were, so upgrading the app moves nothing.

export type WalletOrigin = 'generated' | 'imported' | 'photo';

export interface WalletMeta {
  keyId: string;
  address: string;
  keyIndex: number;
  origin: WalletOrigin;
  backedUp: boolean;
  createdAt: number;
}

export interface WalletEntry extends WalletMeta {
  /** Names this wallet's own files. Never reused on this phone. */
  id: string;
  /** Which stored secret it is derived from. */
  secretId: string;
  name: string;
  color: string;
}

export interface Registry {
  v: 1;
  /** Id of the wallet on screen. */
  active: string;
  wallets: WalletEntry[];
}

export const MAIN_ID = 'main';
/** As many as one phone can get notifications for (the server's limit per phone). */
export const MAX_WALLETS = 5;
export const MAX_NAME = 24;
/** Highest address number a wallet may use (the core's own limit is far higher). */
export const MAX_KEY_INDEX = 9_999;

/** One per wallet, so a glance tells them apart. All readable on the dark background. */
export const WALLET_COLORS = ['#3FD1A0', '#F2B45A', '#7FB2FF', '#C39BFF', '#FF8FA3'] as const;

const ID = /^[a-z0-9]{1,16}$/;
const ORIGINS: WalletOrigin[] = ['generated', 'imported', 'photo'];

function isEntry(x: unknown): x is WalletEntry {
  const e = x as WalletEntry;
  return (
    !!e &&
    typeof e === 'object' &&
    typeof e.id === 'string' &&
    ID.test(e.id) &&
    typeof e.secretId === 'string' &&
    ID.test(e.secretId) &&
    typeof e.keyId === 'string' &&
    e.keyId.length > 0 &&
    e.keyId.length <= 128 &&
    typeof e.address === 'string' &&
    e.address.length > 0 &&
    e.address.length <= 128 &&
    Number.isSafeInteger(e.keyIndex) &&
    e.keyIndex >= 0 &&
    e.keyIndex <= MAX_KEY_INDEX &&
    ORIGINS.includes(e.origin) &&
    typeof e.backedUp === 'boolean' &&
    typeof e.createdAt === 'number' &&
    typeof e.name === 'string' &&
    typeof e.color === 'string'
  );
}

/** Letters, digits and plain punctuation, one line, at most MAX_NAME characters. */
export function cleanName(raw: string, fallback: string): string {
  const s = String(raw ?? '')
    // Control characters and the marks that reorder or hide text.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = Array.from(s).slice(0, MAX_NAME).join('').trim();
  return cut || fallback;
}

function cleanColor(c: string, fallback: string): string {
  return (WALLET_COLORS as readonly string[]).includes(c) ? c : fallback;
}

/**
 * A saved list, checked field by field. Anything unexpected makes the whole
 * list unreadable (null) rather than half-trusted: the caller then falls back
 * to its second copy.
 */
export function parseRegistry(raw: unknown): Registry | null {
  const r = raw as Registry;
  if (!r || typeof r !== 'object' || r.v !== 1 || !Array.isArray(r.wallets)) return null;
  if (r.wallets.length > MAX_WALLETS || !r.wallets.every(isEntry)) return null;
  const ids = new Set(r.wallets.map((w) => w.id));
  const addresses = new Set(r.wallets.map((w) => w.address));
  if (ids.size !== r.wallets.length || addresses.size !== r.wallets.length) return null;
  // Wallets that share a secret must agree on which secret that is.
  const keyOf = new Map<string, string>();
  for (const w of r.wallets) {
    const seen = keyOf.get(w.secretId);
    if (seen !== undefined && seen !== w.keyId) return null;
    keyOf.set(w.secretId, w.keyId);
  }
  const wallets = r.wallets.map((w, i) => ({
    id: w.id,
    secretId: w.secretId,
    keyId: w.keyId,
    address: w.address,
    keyIndex: w.keyIndex,
    origin: w.origin,
    backedUp: w.backedUp,
    createdAt: w.createdAt,
    name: cleanName(w.name, `Wallet ${i + 1}`),
    color: cleanColor(w.color, WALLET_COLORS[i % WALLET_COLORS.length]!),
  }));
  if (wallets.length === 0) return { v: 1, active: '', wallets };
  const active = typeof r.active === 'string' && ids.has(r.active) ? r.active : wallets[0]!.id;
  return { v: 1, active, wallets };
}

export const emptyRegistry = (): Registry => ({ v: 1, active: '', wallets: [] });

/** The one wallet an older NOID kept, as the first entry of the list. */
export function fromLegacy(meta: WalletMeta): Registry {
  return {
    v: 1,
    active: MAIN_ID,
    wallets: [{ ...meta, id: MAIN_ID, secretId: MAIN_ID, name: 'Wallet 1', color: WALLET_COLORS[0] }],
  };
}

/**
 * The same from whatever an older NOID saved. Only the address and the wallet
 * id are required: a record written by an early version, with a field missing,
 * must still open as the user's wallet and never look like "no wallet here".
 * A missing backup mark counts as not backed up, so the app asks again.
 */
export function fromLegacyRecord(raw: unknown, now: number): Registry | null {
  const m = raw as Partial<WalletMeta> | null;
  if (!m || typeof m !== 'object' || typeof m.address !== 'string' || !m.address || typeof m.keyId !== 'string' || !m.keyId) return null;
  return parseRegistry(
    fromLegacy({
      keyId: m.keyId,
      address: m.address,
      keyIndex: Number.isSafeInteger(m.keyIndex) && m.keyIndex! >= 0 && m.keyIndex! <= MAX_KEY_INDEX ? m.keyIndex! : 0,
      origin: ORIGINS.includes(m.origin as WalletOrigin) ? (m.origin as WalletOrigin) : 'imported',
      backedUp: m.backedUp === true,
      createdAt: typeof m.createdAt === 'number' && Number.isFinite(m.createdAt) ? m.createdAt : now,
    }),
  );
}

/**
 * Which list to use, from what the phone has saved: the list, else its second
 * copy, else the single wallet an older NOID kept. A saved list with no
 * wallets in it counts as missing (the app never saves one: removing the last
 * wallet deletes the list), so it can never hide a wallet the copy still has.
 * `rebuilt` means the list came from the older record and must be saved.
 */
export function chooseRegistry(primary: unknown, copy: unknown, legacy: unknown, now: number): { registry: Registry; rebuilt: boolean } {
  for (const raw of [primary, copy]) {
    const r = parseRegistry(raw);
    if (r && r.wallets.length > 0) return { registry: r, rebuilt: false };
  }
  const old = fromLegacyRecord(legacy, now);
  return old ? { registry: old, rebuilt: true } : { registry: emptyRegistry(), rebuilt: false };
}

export const activeWallet = (r: Registry): WalletEntry | null => r.wallets.find((w) => w.id === r.active) ?? null;

/** "Wallet 2", skipping names already in use. */
export function nextName(wallets: WalletEntry[]): string {
  const used = new Set(wallets.map((w) => w.name.toLowerCase()));
  for (let n = wallets.length + 1; ; n++) {
    if (!used.has(`wallet ${n}`)) return `Wallet ${n}`;
  }
}

/** The first colour no wallet uses yet. */
export function nextColor(wallets: WalletEntry[]): string {
  const used = new Set(wallets.map((w) => w.color));
  return WALLET_COLORS.find((c) => !used.has(c)) ?? WALLET_COLORS[wallets.length % WALLET_COLORS.length]!;
}

/** The next unused address number for a secret already on this phone. */
export function nextKeyIndex(wallets: WalletEntry[], secretId: string): number {
  const mine = wallets.filter((w) => w.secretId === secretId).map((w) => w.keyIndex);
  return mine.length ? Math.max(...mine) + 1 : 0;
}


export class WalletListError extends Error {}

/** Add a wallet and show it. Throws (WalletListError) with words for the user. */
export function addWallet(r: Registry, entry: WalletEntry): Registry {
  if (r.wallets.length >= MAX_WALLETS) throw new WalletListError(`This phone can hold ${MAX_WALLETS} wallets. Remove one to add another.`);
  if (r.wallets.some((w) => w.address === entry.address)) throw new WalletListError('This wallet is already on this phone.');
  if (r.wallets.some((w) => w.id === entry.id)) throw new WalletListError('Could not add the wallet. Try again.');
  const sameSecret = r.wallets.find((w) => w.secretId === entry.secretId);
  if (sameSecret && sameSecret.keyId !== entry.keyId) throw new WalletListError('Could not add the wallet. Try again.');
  const checked = parseRegistry({ v: 1, active: entry.id, wallets: [...r.wallets, entry] });
  if (!checked) throw new WalletListError('Could not add the wallet. Try again.');
  return checked;
}

export interface Removal {
  registry: Registry;
  removed: WalletEntry;
  /** No other wallet uses its secret: the secret (and its gifts list) goes too. */
  secretOrphaned: boolean;
}

export function removeWallet(r: Registry, id: string): Removal | null {
  const removed = r.wallets.find((w) => w.id === id);
  if (!removed) return null;
  const wallets = r.wallets.filter((w) => w.id !== id);
  const active = r.active === id ? (wallets[0]?.id ?? '') : r.active;
  return {
    registry: { v: 1, active, wallets },
    removed,
    secretOrphaned: !wallets.some((w) => w.secretId === removed.secretId),
  };
}

export function switchTo(r: Registry, id: string): Registry {
  return r.wallets.some((w) => w.id === id) ? { ...r, active: id } : r;
}

export function renameWallet(r: Registry, id: string, name: string, color?: string): Registry {
  return {
    ...r,
    wallets: r.wallets.map((w, i) =>
      w.id === id ? { ...w, name: cleanName(name, w.name || `Wallet ${i + 1}`), color: color ? cleanColor(color, w.color) : w.color } : w,
    ),
  };
}

/** A backup is of the secret: every wallet from that secret is backed up with it. */
export function markSecretBackedUp(r: Registry, secretId: string): Registry {
  return { ...r, wallets: r.wallets.map((w) => (w.secretId === secretId ? { ...w, backedUp: true } : w)) };
}

/** File and key names: the first wallet keeps the names NOID always used. */
export const suffixOf = (id: string): string => (id === MAIN_ID ? '' : `.${id}`);

/** "pending-v2.json" for the first wallet, "pending-v2.k3f9a2c1.json" for another. */
export function fileFor(base: string, id: string): string {
  if (!ID.test(id)) throw new Error('bad wallet id');
  if (id === MAIN_ID) return base;
  const dot = base.lastIndexOf('.');
  return dot < 0 ? `${base}.${id}` : `${base.slice(0, dot)}.${id}${base.slice(dot)}`;
}

/** A new id from random bytes: 8 characters, never "main". */
export function newId(bytes: Uint8Array): string {
  const s = Array.from(bytes.slice(0, 8), (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
  if (s.length !== 8) throw new Error('not enough random bytes');
  return s === MAIN_ID ? `w${s.slice(1)}` : s;
}
