// On-device storage.
// - Wallet secrets live only in SecureStore: on Android it is encrypted
//   with a key held in the Android Keystore and excluded from cloud backups
//   (expo-secure-store config plugin).
// - A phone can hold several wallets (lib/wallets.ts). The first keeps the
//   names NOID always used; every other wallet's secret and files carry its
//   own id, so one wallet's pending payments can never be read as another's.
// - Pending transactions are public data (the finished, proven intent), kept
//   in a plain app file so a send can be safely re-sent after a lost reply.
import * as SecureStore from 'expo-secure-store';
import Constants from 'expo-constants';
import { File, Paths } from 'expo-file-system';
import * as Crypto from 'expo-crypto';

import { isAllowedServerUrl } from './api';
import type { Currency } from './safety';
import type { Refusal } from './send';
import { MAIN_ID, chooseRegistry, emptyRegistry, fileFor, parseRegistry, suffixOf, type Registry, type WalletMeta, type WalletOrigin } from './wallets';

const SECRET = 'noid.master.v1';
/** The single wallet of NOID 1.3 and older (read once, to build the list). */
const META = 'noid.meta.v1';
/** The list of wallets, and a second copy written after it (see loadRegistry). */
const REGISTRY = 'noid.wallets.v1';
const REGISTRY_COPY = 'noid.wallets.v1.copy';
const SETTINGS = 'noid.settings.v1';
const INSTALL_ID = 'noid.install.v1';
const PENDING_FILE = 'pending-v2.json';
const REFUSALS_FILE = 'refusals-v1.json';
const PRICE_GUARD_FILE = 'price-guard-v1.json';
/** Payments this phone signed that the server called confirmed (see lib/sentJournal.ts). */
const JOURNAL_FILE = 'sent-journal-v1.json';
const CONTACTS_FILE = 'contacts-v1.json';
const GIFTS_FILE = 'gifts-v1.json';
const SNAPSHOT_FILE = 'snapshot-v1.json';
const RECIPIENTS_FILE = 'recipients-v1.json';
/** The phone's own view of the chain (public data, checked by the core). */
const CHAIN_FILE = 'chain-v1.json';
const SENT_ITEMS_FILE = 'sent-items-v1.json';
const PUBLISH_FILE = 'publish-v1.json';
/** Highest gift number ever used on this phone; never reset, never reused. */
const GIFT_HIGH_WATER = 'noid.gifthw.v1';

/** Last balance and activity seen, shown while offline. Public chain data only. */
export interface Snapshot {
  address: string;
  utxos: { slotIndex: number; value: number; creationId: string }[];
  history: unknown[];
  at: number;
}

export type { WalletMeta, WalletOrigin };

export type { Currency };

export interface Settings {
  apiUrl: string;
  /** Show balances in this currency too (display only). */
  currency?: Currency;
  /** Push token registered with the wallet server, when notifications are on. */
  pushToken?: string | null;
  /** Hide amounts on the home screen (for using the app in public). */
  hideBalance?: boolean;
  /** The safety slides were shown (before the first wallet was made). */
  safetySeen?: boolean;
}

export interface Contact {
  id: string;
  name: string;
  address: string;
  createdAt: number;
}

/**
 * A gift card this wallet made. Its secret is NOT stored: it is re-derived
 * from the master secret by `index` whenever it is needed (sharing again or
 * taking the gift back), so a restored wallet can find its gifts too.
 */
export interface GiftRecord {
  index: number;
  address: string;
  /** What the recipient receives, in μNOID (claim fee already covered). */
  amount: number;
  message: string;
  theme: string;
  from: string;
  createdAt: number;
  fundTxid: string | null;
  /** draft: saved before funding. funded: waiting to be claimed. claimed/takenBack: finished. */
  status: 'draft' | 'funded' | 'claimed' | 'takenBack';
  takeBackTxid?: string;
  /** Removed from the list by the user. Kept so its number is never reused. */
  hidden?: boolean;
}

export interface PendingTx {
  txid: string;
  /**
   * gift: funding a gift card. claim: moving a gift into this wallet (its inputs are not ours).
   * token, nft: sending a token or NFT (`amount` is 0 NOID; `item` says what went).
   * collection, mint, burn: creating an NFT collection, minting NFTs, burning
   *   tokens (`amount` is 0 NOID; `item` says what was done).
   */
  kind: 'send' | 'consolidate' | 'gift' | 'claim' | 'token' | 'nft' | 'collection' | 'mint' | 'burn';
  /** For token and NFT sends: what was sent, as shown ("30 NEMO", "Cool Cats #3"). */
  item?: string;
  /**
   * submitting: built and saved, but the server has not confirmed it received it.
   *   Never build another transaction while one is in this state; re-send this one.
   * submitted: the network has it.
   */
  state: 'submitting' | 'submitted';
  /** The exact signed-equivalent intent, so a lost reply is answered by re-sending it. */
  intentHex: string;
  to: string | null;
  amount: number;
  fee: number;
  /** NOID wallet fee paid with it (sends and gifts). */
  walletFee?: number;
  /** Chain height it was built at (it can be mined until its epoch ends). */
  builtAtHeight?: number;
  inputSlots: number[];
  /** Token, NFT and collection records it spends (collections, mints, burns). */
  recordSlots?: number[];
  /** Creation IDs of `recordSlots`, same order (NOID 1.3.1 and later). */
  recordIds?: string[];
  /** Which action, for refusals that spent records only ("burn:<token id>"). */
  refusalScope?: string;
  /** Collections, mints and burns: what it does ("mint:<collection id>"), so the same thing is not done twice unnoticed. */
  action?: string;
  /** Origin ids of the input coins (same order), so a reused slot number is never mistaken for them. */
  inputIds?: string[];
  /** Values of the input coins in μNOID as it spends them (same order; plain payments, NOID 1.3.2 and later). */
  inputValues?: number[];
  outputSlots: number[];
  createdAt: number;
  /**
   * Set once the network confirms it. The record is kept until the server's
   * history lists the transaction too (its index lags the node by a few
   * seconds), so the payment never vanishes from Activity in between.
   */
  confirmedAt?: number;
  /** Height of the block the server said it confirmed in. */
  confirmedHeight?: number;
}

// Empty until you deploy a production server and set extra.defaultApiUrl in app.json.
const defaultApiUrl = (Constants.expoConfig?.extra?.defaultApiUrl as string | undefined) ?? '';

async function readJson<T>(key: string): Promise<T | null> {
  const raw = await SecureStore.getItemAsync(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseFile<T>(name: string): T | undefined {
  try {
    const f = new File(Paths.document, name);
    if (!f.exists) return undefined;
    return (JSON.parse(f.textSync()) as T) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The saved copy, or the new copy a write left behind if it was cut off before the swap. */
function readFileJson<T>(name: string, fallback: T): T {
  return parseFile<T>(name) ?? parseFile<T>(`${name}.tmp`) ?? fallback;
}

/**
 * Write a whole new copy, then swap it in. A crash or a dead battery mid-write
 * leaves either the old file or the new one intact, never half of each.
 */
function writeFileJson(name: string, value: unknown) {
  const tmp = new File(Paths.document, `${name}.tmp`);
  if (tmp.exists) tmp.delete();
  tmp.create();
  tmp.write(JSON.stringify(value));
  tmp.moveSync(new File(Paths.document, name), { overwrite: true });
}

function deleteFiles(names: string[]) {
  // Also the half-written copies, so an old wallet's list can never come back.
  for (const name of [...names, ...names.map((n) => `${n}.tmp`)]) {
    try {
      const f = new File(Paths.document, name);
      if (f.exists) f.delete();
    } catch {
      // nothing to remove
    }
  }
}

/** Files one wallet owns. */
const walletFiles = (id: string) => [fileFor(PENDING_FILE, id), fileFor(SNAPSHOT_FILE, id)];
/** Files that belong to a secret (shared by every wallet made from it). */
const secretFiles = (secretId: string) => [fileFor(GIFTS_FILE, secretId)];
/** Files shared by all wallets on this phone. Entries in them say which address they are about. */
const SHARED_FILES = [CONTACTS_FILE, RECIPIENTS_FILE, REFUSALS_FILE, JOURNAL_FILE, CHAIN_FILE, SENT_ITEMS_FILE, PUBLISH_FILE];

export const storage = {
  /** `secretId` says where it is kept: wallets made from one secret share it. */
  async saveSecret(secretId: string, secretHex: string) {
    await SecureStore.setItemAsync(`${SECRET}${suffixOf(secretId)}`, secretHex);
  },
  /** Only call right before a proof or a secret reveal, after the user unlocked. */
  async readSecret(secretId: string): Promise<string> {
    const s = await SecureStore.getItemAsync(`${SECRET}${suffixOf(secretId)}`);
    if (!s) throw new Error('This phone no longer has your wallet secret. Restore it from your backup.');
    return s;
  },

  /**
   * The wallets on this phone. A phone coming from NOID 1.3 or older has one
   * wallet and no list: the list is built around it, and its secret and files
   * stay where they are.
   *
   * The list is written twice. If the first copy can't be read, the second is
   * used, so one bad write can never hide a wallet whose secret is still here.
   */
  async loadRegistry(): Promise<Registry> {
    const [primary, copy, legacy] = await Promise.all([readJson<unknown>(REGISTRY), readJson<unknown>(REGISTRY_COPY), readJson<unknown>(META)]);
    const { registry, rebuilt } = chooseRegistry(primary, copy, legacy, Date.now());
    // Saved so the wallet keeps the same details from now on. If this write
    // fails, the older record is still there and the next start tries again.
    if (rebuilt) await storage.saveRegistry(registry).catch(() => {});
    return registry;
  },
  /** The first wallet's secret, if this phone has one (see the rescue in state/wallet.tsx). */
  mainSecret: () => SecureStore.getItemAsync(SECRET).catch(() => null),
  async saveRegistry(r: Registry) {
    const text = JSON.stringify(r);
    // Never write a list this app could not read back: that would hide every wallet in it.
    if (!parseRegistry(JSON.parse(text))) throw new Error('Could not save your wallets. Nothing was changed.');
    await SecureStore.setItemAsync(REGISTRY, text);
    await SecureStore.setItemAsync(REGISTRY_COPY, text);
  },
  async loadSettings(): Promise<Settings> {
    const s: Settings = { apiUrl: defaultApiUrl, ...((await readJson<Partial<Settings>>(SETTINGS)) ?? {}) };
    // A server address this build no longer accepts (plain http in a release
    // build) falls back to the built-in one.
    if (s.apiUrl && !isAllowedServerUrl(s.apiUrl)) s.apiUrl = defaultApiUrl;
    return s;
  },
  saveSettings: (s: Settings) => SecureStore.setItemAsync(SETTINGS, JSON.stringify(s)),

  /** Random per-install id, sent so server rate limits work on shared mobile IPs. */
  async installId(): Promise<string> {
    let id = await SecureStore.getItemAsync(INSTALL_ID);
    if (!id) {
      id = Array.from(Crypto.getRandomBytes(16), (b) => b.toString(16).padStart(2, '0')).join('');
      await SecureStore.setItemAsync(INSTALL_ID, id);
    }
    return id;
  },

  /** Pending payments of one wallet (by wallet id): never mixed with another's. */
  loadPending(walletId: string): PendingTx[] {
    const parsed = readFileJson<unknown>(fileFor(PENDING_FILE, walletId), []);
    return Array.isArray(parsed) ? (parsed as PendingTx[]) : [];
  },
  savePending(walletId: string, p: PendingTx[]) {
    writeFileJson(fileFor(PENDING_FILE, walletId), p);
  },

  /** Refused payments still guarded against (see lib/send.ts). */
  loadRefusals: () => {
    const r = readFileJson<unknown>(REFUSALS_FILE, []);
    return Array.isArray(r) ? (r as Refusal[]) : [];
  },
  saveRefusals: (r: Refusal[]) => writeFileJson(REFUSALS_FILE, r),

  loadJournal: (): unknown[] => {
    const r = readFileJson<unknown>(JOURNAL_FILE, []);
    return Array.isArray(r) ? r : [];
  },
  saveJournal: (j: unknown[]) => writeFileJson(JOURNAL_FILE, j),

  /** Last trusted value of 1 NOID per currency (see lib/priceGuard.ts). */
  loadPriceGuard: () => readFileJson<Record<string, unknown>>(PRICE_GUARD_FILE, {}),
  savePriceGuard: (g: Record<string, unknown>) => writeFileJson(PRICE_GUARD_FILE, g),

  loadSnapshot(walletId: string, address: string): Snapshot | null {
    const s = readFileJson<Snapshot | null>(fileFor(SNAPSHOT_FILE, walletId), null);
    return s && s.address === address && Array.isArray(s.utxos) ? s : null;
  },
  /** Forget every wallet's saved balance and activity (they reload from the server). */
  async clearSnapshots() {
    const ids = [MAIN_ID, ...(await storage.loadRegistry().catch(() => emptyRegistry())).wallets.map((w) => w.id)];
    deleteFiles([...new Set(ids)].map((id) => fileFor(SNAPSHOT_FILE, id)));
  },
  /** Returns the time it was saved. */
  saveSnapshot(walletId: string, s: Omit<Snapshot, 'at'>): number {
    const at = Date.now();
    writeFileJson(fileFor(SNAPSHOT_FILE, walletId), { ...s, at });
    return at;
  },
  /** Addresses this wallet has paid (used to spot look-alike addresses). */
  loadRecipients(): string[] {
    const r = readFileJson<string[]>(RECIPIENTS_FILE, []);
    return Array.isArray(r) ? r.filter((x) => typeof x === 'string') : [];
  },
  saveRecipients(r: string[]) {
    writeFileJson(RECIPIENTS_FILE, r.slice(-500));
  },
  async giftHighWater(): Promise<number> {
    const raw = await SecureStore.getItemAsync(GIFT_HIGH_WATER);
    const n = raw ? Number(raw) : -1;
    return Number.isInteger(n) ? n : -1;
  },
  async raiseGiftHighWater(index: number) {
    if (index > (await storage.giftHighWater())) await SecureStore.setItemAsync(GIFT_HIGH_WATER, String(index));
  },
  loadContacts(): Contact[] {
    const c = readFileJson<Contact[]>(CONTACTS_FILE, []);
    return Array.isArray(c) ? c : [];
  },
  saveContacts(c: Contact[]) {
    writeFileJson(CONTACTS_FILE, c);
  },
  /**
   * Gifts belong to a secret (each gift's own secret is derived from it), so
   * wallets made from one secret share one list and can never give two gifts
   * the same number.
   */
  loadGifts(secretId: string): GiftRecord[] {
    const g = readFileJson<GiftRecord[]>(fileFor(GIFTS_FILE, secretId), []);
    return Array.isArray(g) ? g : [];
  },
  saveGifts(secretId: string, g: GiftRecord[]) {
    writeFileJson(fileFor(GIFTS_FILE, secretId), g);
  },

  /** What each token or NFT send carried, by txid ("1 NEMO"), for Activity. */
  loadSentItems: (): Record<string, string> => {
    const r = readFileJson<unknown>(SENT_ITEMS_FILE, {});
    return r && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, string>) : {};
  },
  saveSentItems: (m: Record<string, string>) => writeFileJson(SENT_ITEMS_FILE, m),
  /** Collection and NFT details still to hand to the server (lib/publishQueue.ts). */
  loadPublishQueue: (): unknown[] => {
    const r = readFileJson<unknown>(PUBLISH_FILE, []);
    return Array.isArray(r) ? r : [];
  },
  savePublishQueue: (q: unknown[]) => writeFileJson(PUBLISH_FILE, q),
  loadChain: () => readFileJson<unknown>(CHAIN_FILE, null),
  saveChain: (state: unknown) => writeFileJson(CHAIN_FILE, state),
  clearChain() {
    for (const name of [CHAIN_FILE, `${CHAIN_FILE}.tmp`]) {
      try {
        const f = new File(Paths.document, name);
        if (f.exists) f.delete();
      } catch {
        // nothing to remove
      }
    }
  },

  /** One wallet's own files. Its secret is a separate step (removeSecret). */
  async removeWalletFiles(walletId: string) {
    deleteFiles(walletFiles(walletId));
    // The first wallet's old record too, so it can never be listed again from it.
    if (walletId === MAIN_ID) await SecureStore.deleteItemAsync(META);
  },
  /** A secret no wallet uses any more, and the gifts list that went with it. */
  async removeSecret(secretId: string) {
    await SecureStore.deleteItemAsync(`${SECRET}${suffixOf(secretId)}`);
    deleteFiles(secretFiles(secretId));
  },

  /** Everything, for every wallet in `r` (the last wallet was removed). */
  async wipe(r: Registry) {
    const secretIds = [...new Set([MAIN_ID, ...r.wallets.map((w) => w.secretId)])];
    const walletIds = [...new Set([MAIN_ID, ...r.wallets.map((w) => w.id)])];
    await Promise.all(secretIds.map((id) => SecureStore.deleteItemAsync(`${SECRET}${suffixOf(id)}`)));
    await Promise.all([META, REGISTRY, REGISTRY_COPY].map((k) => SecureStore.deleteItemAsync(k)));
    // The price guard file stays: it holds the last trusted prices, not wallet
    // data, and without it the next wallet would trust the first price it sees.
    deleteFiles([...walletIds.flatMap(walletFiles), ...secretIds.flatMap(secretFiles), ...SHARED_FILES]);
  },
};
