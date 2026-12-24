import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState, Platform } from 'react-native';
import * as Crypto from 'expo-crypto';
import * as LocalAuthentication from 'expo-local-authentication';

import { createApi, isHistoryItem, type Api, type HistoryItem, type Price, type Status } from '@/lib/api';
import { core, type Utxo } from '@/lib/core';
import { assets } from '@/lib/assets';
import { createDirectPrice } from '@/lib/directPrice';
import { emitRelock } from '@/lib/lockEvents';
import { disablePush, ensurePushChannel, onPushTokenChange } from '@/lib/push';
import { forgetRefusals, hasUnresolvedSend, noteRefusedTx, reconcileOne, resetRefusals, setRefusalStore, settleConfirmed, withdrawRefusal } from '@/lib/send';
import { forgetJournal, journalConfirmed, journalFailed, journalRows, journalToAsk, resetJournal, reviewJournal, setJournalStore, type SentEntry } from '@/lib/sentJournal';
import { toast } from '@/components/ui';
import { syncChain } from '@/lib/chain';
import { actionLabel, clearSentItems, rememberSentItem } from '@/lib/sentItems';
import { clearPublishQueue, publishQueue } from '@/lib/publishStore';
import { perNoid } from '@/lib/currencies';
import { farFromAnchor, firstPriceOk, judgePrice, needsCrossCheck, type GuardState } from '@/lib/priceGuard';
import {
  storage,
  type Contact,
  type GiftRecord,
  type PendingTx,
  type Settings,
  type WalletOrigin,
} from '@/lib/storage';
import {
  MAIN_ID,
  activeWallet,
  addWallet,
  emptyRegistry,
  fromLegacyRecord,
  markSecretBackedUp,
  newId,
  nextColor,
  nextKeyIndex,
  nextName,
  removeWallet as removeFromList,
  renameWallet as renameInList,
  switchTo,
  type Registry,
  type WalletEntry,
} from '@/lib/wallets';

const REFRESH_MS = 15_000;
/** Used when the wallet server can't get the NOID price itself (see lib/directPrice). */
const directPrice = createDirectPrice();
const RELOCK_AFTER_MS = 60_000;
const SENDING_TEXT = 'A payment from this wallet is still being sent. Wait until it shows as sent or failed in Activity, then try again.';

export type LockState = 'secure' | 'no-screen-lock';

interface WalletState {
  loading: boolean;
  /** The wallet on screen. Everything below is about this one. */
  meta: WalletEntry | null;
  /** Every wallet on this phone, in the order they were added. */
  wallets: WalletEntry[];
  settings: Settings;
  api: Api;
  locked: boolean;
  /** Re-locked after time in the background: the lock covers the open screens. */
  paused: boolean;
  lockState: LockState;
  status: Status | null;
  utxos: Utxo[];
  balance: number;
  pending: PendingTx[];
  history: HistoryItem[];
  error: string | null;
  refreshing: boolean;
  /** NOID price for display; null when off or unavailable. */
  price: Price | null;
  /** When balance and activity were last loaded from the server (ms), or null if never. */
  lastUpdated: number | null;
  contacts: Contact[];
  gifts: GiftRecord[];
  /** Addresses this wallet has sent to: the trusted set for look-alike checks. */
  sentTo: string[];
  /**
   * Names for addresses: the other wallets on this phone ("Wallet 2 (yours)")
   * first, then saved contacts. For showing who a payment is to or from.
   */
  addressBook: { name: string; address: string }[];
  /** `sentTo` plus the other wallets on this phone: paying one of your own wallets is never a "first time". */
  trusted: string[];
  /**
   * Payments this phone signed that Activity must show whatever the server
   * says: ones its history leaves out and ones that failed (lib/sentJournal).
   */
  journal: SentEntry[];
}

interface WalletActions {
  /** Re-fetch everything. `manual` shows the pull-to-refresh spinner. */
  refresh: (opts?: { manual?: boolean }) => Promise<void>;
  /** Add a wallet (the first one, or one more) and show it. */
  createWallet: (secretHex: string, origin: WalletOrigin, keyIndex?: number) => Promise<void>;
  /** One more wallet from the secret of the wallet on screen: same backup, next address. Asks for the phone lock. */
  addDerivedWallet: () => Promise<boolean>;
  /** Show another wallet. Throws while a payment from this one is still being sent. */
  switchWallet: (id: string) => Promise<void>;
  renameWallet: (id: string, name: string, color?: string) => Promise<void>;
  /** The secret of the wallet this screen was opened for, even if another wallet is on screen by now. */
  readSecret: () => Promise<string>;
  markBackedUp: () => Promise<void>;
  /** Remove the wallet on screen. The last one takes everything on this phone with it. */
  removeWallet: () => Promise<void>;
  setApiUrl: (url: string) => Promise<void>;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  saveContact: (name: string, address: string) => void;
  removeContact: (id: string) => void;
  /** Insert or replace a gift record (by index) and persist it. */
  saveGift: (g: GiftRecord) => void;
  removeGift: (index: number) => void;
  /** Insert or replace a pending record (by txid) and persist it. */
  recordPending: (p: PendingTx) => void;
  discardPending: (txid: string) => void;
  unlock: (reason?: string) => Promise<boolean>;
  /** Phone lock (biometric or PIN/pattern) before sensitive actions. */
  confirmUser: (reason: string) => Promise<boolean>;
}

const Ctx = createContext<(WalletState & WalletActions) | null>(null);

/** Does this phone have any screen lock (PIN, pattern, password or biometrics)? */
export async function screenLockState(): Promise<LockState> {
  const level = await LocalAuthentication.getEnrolledLevelAsync();
  return level === LocalAuthentication.SecurityLevel.NONE ? 'no-screen-lock' : 'secure';
}

/**
 * Ask for the phone's own lock: fingerprint/face, or PIN/pattern/password
 * (Android falls back to the device credential when no biometrics are set).
 * A phone with no screen lock at all has nothing to check against; the app
 * then shows a permanent warning instead.
 */
export async function authenticate(reason: string): Promise<boolean> {
  if ((await screenLockState()) === 'no-screen-lock') return true;
  // Strong (class 3) biometrics only; weaker face unlock falls back to the PIN.
  // Android 9 and 10 can't combine strong biometrics with the PIN fallback in
  // one prompt (the prompt refuses to build), so there the standard
  // "biometric or PIN" prompt is used.
  const level = Platform.OS === 'android' && Number(Platform.Version) < 30 ? 'weak' : 'strong';
  try {
    const res = await LocalAuthentication.authenticateAsync({
      promptMessage: reason,
      disableDeviceFallback: false,
      biometricsSecurityLevel: level,
    });
    return res.success;
  } catch {
    if (level === 'weak') return false;
    // A phone that refuses the strong prompt for any other reason still gets
    // asked for its lock, never let through.
    const res = await LocalAuthentication.authenticateAsync({
      promptMessage: reason,
      disableDeviceFallback: false,
      biometricsSecurityLevel: 'weak',
    }).catch(() => ({ success: false }));
    return res.success;
  }
}

/**
 * A phone with a wallet secret but no readable record of the wallet must
 * never open as "no wallet here": creating a new wallet from that screen
 * would replace the secret. The wallet is listed again from the secret
 * itself (its first address), marked as not backed up so the app asks for a
 * backup. A wallet that used a later address is added back from Wallets.
 */
async function rescueFirstWallet(reg: Registry): Promise<Registry> {
  if (reg.wallets.length > 0) return reg;
  const secret = await storage.mainSecret();
  if (!secret) return reg;
  try {
    const info = await core.inspectSecret(secret.trim());
    const rescued = fromLegacyRecord({ keyId: info.keyId, address: info.address, keyIndex: 0, origin: 'imported', backedUp: false }, Date.now());
    if (!rescued) return reg;
    await storage.saveRegistry(rescued);
    return rescued;
  } catch {
    return reg;
  }
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [registry, setRegistry] = useState<Registry>(emptyRegistry);
  const registryRef = useRef<Registry>(registry);
  /** Id of the wallet on screen, updated the moment it changes (state follows a render later). */
  const activeIdRef = useRef('');
  const meta = useMemo(() => activeWallet(registry), [registry]);
  const [settings, setSettings] = useState<Settings>({ apiUrl: '' });
  const [installId, setInstallId] = useState('');
  const [locked, setLocked] = useState(true);
  const [paused, setPaused] = useState(false);
  const [lockState, setLockState] = useState<LockState>('secure');
  const [status, setStatus] = useState<Status | null>(null);
  const [utxos, setUtxos] = useState<Utxo[]>([]);
  const [pending, setPending] = useState<PendingTx[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [price, setPrice] = useState<Price | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [recipients, setRecipients] = useState<string[]>([]);
  const [gifts, setGifts] = useState<GiftRecord[]>([]);
  const [journal, setJournal] = useState<SentEntry[]>([]);
  const giftsRef = useRef<GiftRecord[]>([]);
  const backgroundedAt = useRef<number | null>(null);
  const pendingRef = useRef<PendingTx[]>([]);
  /** Id of the wallet a refresh is running for, or null. */
  const refreshInFlight = useRef<string | null>(null);
  /** The display currency right now, also while a refresh started under another one is still running. */
  const currencyRef = useRef<string | undefined>(undefined);

  const api = useMemo(() => createApi(settings.apiUrl, installId), [settings.apiUrl, installId]);

  /** An address this phone's payment reached the network for: trusted by the look-alike check from then on. */
  const rememberRecipient = useCallback((p: PendingTx) => {
    if (!(p.kind === 'send' || p.kind === 'token' || p.kind === 'nft') || !p.to) return;
    const to = p.to;
    setRecipients((prev) => {
      if (prev.includes(to)) return prev;
      const next = [...prev, to];
      storage.saveRecipients(next);
      return next;
    });
  }, []);

  /**
   * Single write path for pending: functional, persisted, never from a stale
   * copy. Always for one named wallet: work that started under a wallet which
   * is no longer on screen still lands in that wallet's own file, never in
   * the list of the wallet shown now.
   */
  const updatePending = useCallback((walletId: string, fn: (prev: PendingTx[]) => PendingTx[]) => {
    if (walletId !== activeIdRef.current) {
      // Removed meanwhile: nothing of it may be written back.
      if (!registryRef.current.wallets.some((x) => x.id === walletId)) return;
      storage.savePending(walletId, fn(storage.loadPending(walletId)));
      return;
    }
    const next = fn(pendingRef.current);
    pendingRef.current = next;
    storage.savePending(walletId, next);
    setPending(next);
  }, []);

  /** The same for gifts, which belong to a secret. */
  const updateGifts = useCallback((secretId: string, fn: (prev: GiftRecord[]) => GiftRecord[]) => {
    const shown = activeWallet(registryRef.current);
    if (!shown || shown.secretId !== secretId) {
      if (!registryRef.current.wallets.some((x) => x.secretId === secretId)) return;
      storage.saveGifts(secretId, fn(storage.loadGifts(secretId)));
      return;
    }
    const next = fn(giftsRef.current);
    giftsRef.current = next;
    storage.saveGifts(secretId, next);
    setGifts(next);
  }, []);

  /** Put one wallet's saved data on screen (or clear the screen for none). */
  const showWallet = useCallback((w: WalletEntry | null) => {
    const p = w ? storage.loadPending(w.id) : [];
    pendingRef.current = p;
    setPending(p);
    const g = w ? storage.loadGifts(w.secretId) : [];
    giftsRef.current = g;
    setGifts(g);
    setJournal(w ? journalRows(w.address) : []);
    setError(null);
    const snap = w ? storage.loadSnapshot(w.id, w.address) : null;
    if (!snap) {
      setUtxos([]);
      setHistory([]);
      setLastUpdated(null);
      return;
    }
    // Checked again on load: a bad copy must never stop the app from opening.
    const okUtxo = (u: Utxo) =>
      !!u &&
      Number.isSafeInteger(u.slotIndex) &&
      u.slotIndex >= 0 &&
      Number.isSafeInteger(u.value) &&
      u.value >= 0 &&
      /^\d+$/.test(String(u.creationId));
    setUtxos(Array.isArray(snap.utxos) ? snap.utxos.filter(okUtxo) : []);
    setHistory(Array.isArray(snap.history) ? (snap.history as unknown[]).filter(isHistoryItem) : []);
    setLastUpdated(snap.at);
  }, []);

  /**
   * Make `next` the list in use. When the wallet on screen changes, its data
   * is swapped in the same step, so the screen never shows one wallet's
   * balance or pending payments under another wallet's name.
   */
  const adopt = useCallback(
    (next: Registry) => {
      const changed = next.active !== activeIdRef.current;
      registryRef.current = next;
      activeIdRef.current = next.active;
      if (changed) showWallet(activeWallet(next));
      setRegistry(next);
    },
    [showWallet],
  );

  /**
   * Changes to the list of wallets run one at a time, each starting from the
   * list as the one before left it. Two that overlapped (a double tap, or a
   * rename while a wallet is being added) could otherwise save a list that
   * misses the other's change, and a wallet missing from the list is a wallet
   * the phone can no longer open.
   */
  const listQueue = useRef<Promise<unknown>>(Promise.resolve());
  const exclusive = useCallback(<T,>(change: () => Promise<T>): Promise<T> => {
    const run = listQueue.current.then(change, change);
    listQueue.current = run.catch(() => {});
    return run;
  }, []);

  useEffect(() => {
    (async () => {
      const [reg, s, id, lock] = await Promise.all([
        storage.loadRegistry(),
        storage.loadSettings(),
        storage.installId(),
        screenLockState().catch(() => 'secure' as LockState),
      ]);
      setRefusalStore({ load: storage.loadRefusals, save: storage.saveRefusals });
      setJournalStore({ load: storage.loadJournal, save: storage.saveJournal });
      setContacts(storage.loadContacts());
      setRecipients(storage.loadRecipients());
      adopt(await rescueFirstWallet(reg));
      currencyRef.current = s.currency;
      setSettings(s);
      setInstallId(id);
      setLockState(lock);
      setLoading(false);
    })();
  }, [adopt]);

  // Re-lock after the app has been in the background for a while.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background') backgroundedAt.current = Date.now();
      if (next === 'active') {
        void screenLockState().then(setLockState, () => {});
        if (backgroundedAt.current && Date.now() - backgroundedAt.current > RELOCK_AFTER_MS) {
          emitRelock();
          setPaused(true);
        }
      }
    });
    return () => sub.remove();
  }, []);

  const refresh = useCallback(async (opts?: { manual?: boolean }) => {
    // Only a pull-to-refresh shows the spinner; the background poll is silent.
    // A pull during a poll keeps spinning until that poll finishes.
    if (opts?.manual) setRefreshing(true);
    if (!meta) {
      setRefreshing(false);
      return;
    }
    // One refresh per wallet at a time. One still running for a wallet that is
    // no longer on screen does not hold this one up (it stops itself, below).
    const walletId = meta.id;
    if (refreshInFlight.current === walletId) return;
    /** Still the wallet on screen? Checked after every wait, before anything is shown. */
    const mine = () => activeIdRef.current === walletId;
    if (!settings.apiUrl) {
      setRefreshing(false);
      // Nothing to talk to yet; the home screen asks the user to add a server.
      setStatus(null);
      setError(null);
      return;
    }
    refreshInFlight.current = walletId;
    try {
      const wantPrice = (settings.currency ?? 'none') !== 'none';
      // The first price for a currency is cross-checked with the phone's own
      // (lib/priceGuard); fetched alongside so it never delays the balance.
      let needsFirst = false;
      try {
        needsFirst = wantPrice && !!settings.currency && needsCrossCheck(storage.loadPriceGuard() as GuardState, settings.currency, Date.now());
      } catch {
        needsFirst = wantPrice;
      }
      const [st, coins, hist, priced, ownPx] = await Promise.all([
        api.status(),
        api.utxos(meta.address),
        api.history(meta.address).catch(() => null),
        wantPrice
          ? api
              .price()
              .then((p) => ({ p, own: false }))
              // Where a price came from is decided here, never by what it says about itself.
              .catch(() => directPrice.get(() => api.fx()).then((p) => (p ? { p, own: true } : null)))
              .catch(() => null)
          : Promise.resolve(null),
        needsFirst ? directPrice.get(() => api.fx()).catch(() => null) : Promise.resolve(null),
      ]);
      // Another wallet was opened while the server was answering: these are
      // not its coins. That wallet's own refresh is already on its way.
      if (!mine()) return;
      setStatus(st);
      // The phone checks the server's chain itself, in the background (lib/chain).
      if (st.features?.headers) void syncChain(api, st.height);
      // A failed price check keeps the last good price (it carries its own age),
      // so a value never flickers away mid-typing.
      const px = priced?.p ?? null;
      if (px) {
        // Typed currency amounts use this price: only if it isn't wildly off
        // the last value this phone trusted (see lib/priceGuard).
        let typingOk = true;
        const per = perNoid(px, settings.currency);
        if (per !== null && settings.currency) {
          try {
            const guard = storage.loadPriceGuard() as GuardState;
            // A first value, a value after days away, or a big move: believed
            // only if the phone's own NOID price agrees and the exchange rate
            // is believable (lib/priceGuard). The phone's own price is fetched
            // here only when a big move calls for it.
            let firstOk = false;
            let ownPer: number | undefined;
            if (needsCrossCheck(guard, settings.currency, Date.now()) || farFromAnchor(guard, settings.currency, per)) {
              const own = priced?.own ? px : (ownPx ?? (await directPrice.get(() => api.fx()).catch(() => null)));
              firstOk = firstPriceOk(settings.currency, px.usd, own?.usd ?? null, per);
              // The same currency value, by the phone's own NOID price.
              if (firstOk && own) ownPer = per * (own.usd / px.usd);
            }
            const verdict = judgePrice(guard, settings.currency, per, Date.now(), firstOk, ownPer);
            storage.savePriceGuard(verdict.next);
            typingOk = verdict.ok;
          } catch {
            typingOk = false;
          }
        } else if (settings.currency && settings.currency !== 'none') typingOk = false;
        // The currency was changed while this refresh was running: this
        // verdict is about the old one. The next refresh judges the new one.
        if (currencyRef.current !== settings.currency) typingOk = false;
        setPrice({ ...px, receivedAt: Date.now(), typingOk });
      }
      else if (!wantPrice) setPrice(null);
      // Checking the price can take a moment too.
      if (!mine()) return;
      setUtxos(coins.utxos);
      if (hist) setHistory(hist.items);
      // A failed history call keeps the last saved history rather than an empty one.
      const savedHistory = hist?.items ?? storage.loadSnapshot(walletId, meta.address)?.history ?? [];
      setLastUpdated(storage.saveSnapshot(walletId, { address: meta.address, utxos: coins.utxos, history: savedHistory }));

      // Check every saved transaction; re-send the identical one if the network lost it.
      const listed = new Set((hist?.items ?? []).map((h) => h.txid));
      const liveCoins = new Map(coins.utxos.map((u) => [u.slotIndex, String(u.creationId)]));
      for (const p of [...pendingRef.current]) {
        // The rest is checked the next time this wallet is on screen.
        if (!mine()) return;
        let next = await reconcileOne(api, p, meta.address).catch(() => p);
        // The address of a payment that reached the network in the background
        // (after a lost reply) counts as one you paid, like any other.
        if (next && next.state === 'submitted' && p.state === 'submitting') rememberRecipient(next);
        // A confirmed payment stays until its coins are gone from the list and
        // the history shows it, so neither a lying server nor index lag can
        // free its coins early (see settleConfirmed).
        if (next?.confirmedAt) {
          const verdict = settleConfirmed(next, liveCoins, listed.has(next.txid), Date.now());
          // Still listed long after "confirmed": guarded as a refusal.
          if (verdict === 'refuse') {
            noteRefusedTx(meta.address, next);
            if (next.kind !== 'claim') {
              journalFailed(meta.address, next);
              toast('A payment did not go through. See Activity.', 'danger');
            }
          }
          // "Confirmed" is the server's word: the phone keeps its own record
          // for as long as the payment could still be mined (lib/sentJournal).
          if (verdict === 'drop') journalConfirmed(meta.address, next, listed.has(next.txid));
          if (verdict !== 'keep') next = null;
        } else if (next === null && p.state === 'submitted' && p.kind !== 'claim') {
          // It was shown as sent and is dead after all: say so, and keep a
          // "failed" row in Activity instead of letting it just vanish.
          journalFailed(meta.address, p);
          toast('A payment did not go through. See Activity.', 'danger');
        }
        if (next === p) continue;
        const verdict = next;
        updatePending(walletId, (prev) => {
          if (verdict === null) return prev.filter((x) => x.txid !== p.txid);
          // If a send screen dropped this record meanwhile but the network has
          // it after all, track it again so its coins are never reused. A
          // record the send screen saved meanwhile keeps its own fields: only
          // what this check found out is laid over it.
          return prev.some((x) => x.txid === p.txid)
            ? prev.map((x) =>
                x.txid === p.txid
                  ? {
                      ...x,
                      state: verdict.state,
                      ...(verdict.confirmedAt ? { confirmedAt: verdict.confirmedAt } : {}),
                      ...(verdict.confirmedHeight !== undefined ? { confirmedHeight: verdict.confirmedHeight } : {}),
                    }
                  : x,
              )
            : [...prev, verdict];
        });
      }
      // A "confirmed" payment whose coins are listed again was not confirmed:
      // the next payment must reuse one of its coins (lib/sentJournal).
      // A journal entry the newest history page does not reach (a busy wallet
      // pushes it further down), or any while the history can't be loaded:
      // the server is asked about that transaction directly, a few at a time.
      if (!mine()) return;
      const asked = new Map<string, boolean>();
      for (const txid of journalToAsk(meta.address, hist, Date.now(), st.height)) {
        const answer = await api.tx(txid).catch(() => null);
        if (answer) asked.set(txid, answer.status === 'confirmed');
      }
      reviewJournal(
        meta.address,
        coins.utxos,
        hist,
        Date.now(),
        st.height,
        (e) => noteRefusedTx(meta.address, e),
        asked,
        (e) => withdrawRefusal(meta.address, e.txid),
      );
      // Collection and NFT details the server doesn't have yet (lib/publishQueue).
      if (st.features?.publish) void publishQueue.flush(api).catch(() => {});
      if (!mine()) return;
      setJournal(journalRows(meta.address, Date.now(), st.height));
      setError(null);
    } catch (e) {
      if (mine()) setError((e as Error).message);
    } finally {
      if (refreshInFlight.current === walletId) refreshInFlight.current = null;
      setRefreshing(false);
    }
  }, [api, meta, settings.apiUrl, settings.currency, updatePending, rememberRecipient]);

  /** Every wallet's address, as one stable value for the effects below. */
  const allAddresses = registry.wallets.map((x) => x.address).join(',');

  // The server forgets notification subscriptions the app does not renew.
  // Every wallet on this phone is subscribed, not just the one on screen.
  useEffect(() => {
    if (!allAddresses || !settings.pushToken || !settings.apiUrl) return;
    const token = settings.pushToken;
    void ensurePushChannel().catch(() => {});
    for (const address of allAddresses.split(',')) void api.pushSubscribe(address, token).catch(() => {});
  }, [api, allAddresses, settings.apiUrl, settings.pushToken]);

  // Firebase can rotate a phone's push token; keep the server's copy current.
  useEffect(() => {
    if (!allAddresses || !settings.pushToken) return;
    return onPushTokenChange((token) => {
      void Promise.all(allAddresses.split(',').map((address) => api.pushSubscribe(address, token)))
        .then(async () => {
          const s = { ...settings, pushToken: token };
          await storage.saveSettings(s);
          setSettings(s);
        })
        .catch(() => {});
    });
  }, [api, allAddresses, settings]);

  useEffect(() => {
    if (!meta || locked || paused) return;
    const first = setTimeout(() => void refresh(), 0);
    const t = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [meta, locked, paused, refresh]);

  const createWallet = useCallback(
    (secretHex: string, origin: WalletOrigin, keyIndex = 0) => exclusive(async () => {
      const secret = secretHex.trim().toLowerCase();
      const reg = registryRef.current;
      // This wallet's unconfirmed payment is re-sent only while it is on screen.
      if (hasUnresolvedSend(pendingRef.current)) throw new Error(SENDING_TEXT);
      const info = await core.inspectSecret(secret);
      const address = keyIndex === 0 ? info.address : (await core.deriveAddresses(secret, keyIndex, 1))[0]?.address;
      if (!address) throw new Error('This secret has no more addresses to use.');
      const first = reg.wallets.length === 0;
      let id = first ? MAIN_ID : newId(Crypto.getRandomBytes(8));
      while (reg.wallets.some((x) => x.id === id || x.secretId === id)) id = newId(Crypto.getRandomBytes(8));
      // A secret this phone already keeps is not stored twice. Compared by the
      // secret itself, never by its short id alone.
      let sibling: WalletEntry | null = null;
      for (const x of reg.wallets) {
        if (x.keyId !== info.keyId || sibling) continue;
        const stored = await storage.readSecret(x.secretId).catch(() => null);
        if (stored !== null && stored.trim().toLowerCase() === secret) sibling = x;
      }
      const entry: WalletEntry = {
        id,
        secretId: sibling ? sibling.secretId : id,
        keyId: info.keyId,
        address,
        keyIndex,
        origin,
        // A restored secret is already backed up, and a new one is only created
        // after the user typed two groups back from their paper copy. Photo
        // wallets still need the hex backup: the photo alone is too easy to edit or lose.
        // One more wallet from a secret already here shares that secret's backup.
        backedUp: sibling ? sibling.backedUp : origin === 'imported' || origin === 'generated',
        createdAt: Date.now(),
        name: nextName(reg.wallets),
        color: nextColor(reg.wallets),
      };
      // Checked before anything is written: full phone, or a wallet already here.
      const next = addWallet(reg, entry);
      if (first) {
        // The first wallet's secret goes where an older NOID kept its only
        // wallet. A working secret already there belongs to a wallet that is
        // not listed (see rescueFirstWallet): it is never written over.
        const old = (await storage.mainSecret())?.trim().toLowerCase();
        if (old && old !== secret && (await core.inspectSecret(old).then(() => true, () => false))) {
          throw new Error('This phone still holds a wallet that is not shown. Close NOID fully and open it again before adding a wallet.');
        }
        // Nothing of an earlier wallet may be picked up by the first one.
        await storage.removeWalletFiles(MAIN_ID);
        storage.saveGifts(MAIN_ID, []);
      }
      if (!sibling) await storage.saveSecret(entry.secretId, secret);
      await storage.saveRegistry(next);
      adopt(next);
      setLocked(false);
      setPaused(false);
    }),
    [adopt, exclusive],
  );

  // Tied to the wallet a screen was opened for: if another wallet is on screen
  // by the time a slow step finishes, the old screen still gets its own secret.
  const shownSecretId = meta?.secretId;
  const readSecret = useCallback(
    () => (shownSecretId ? storage.readSecret(shownSecretId) : Promise.reject(new Error('No wallet on this phone.'))),
    [shownSecretId],
  );

  const unlock = useCallback(async (reason = 'Unlock NOID') => {
    const ok = await authenticate(reason);
    if (ok) {
      setLocked(false);
      setPaused(false);
    }
    return ok;
  }, []);

  const value = useMemo(() => {
    const sentTo = [
      ...new Set([
        ...recipients,
        ...pending.filter((p) => (p.kind === 'send' || p.kind === 'token' || p.kind === 'nft') && p.to).map((p) => p.to!),
      ]),
    ];
    /** Every wallet on this phone except the one on screen, named as the user named it. */
    const others = registry.wallets.filter((x) => x.id !== meta?.id).map((x) => ({ name: `${x.name} (yours)`, address: x.address }));
    return {
      loading,
      meta,
      wallets: registry.wallets,
      settings,
      api,
      locked,
      paused,
      lockState,
      status,
      utxos,
      balance: utxos.reduce((s, u) => s + u.value, 0),
      pending,
      history,
      error,
      refreshing,
      price,
      lastUpdated,
      contacts,
      gifts,
      // Only what this phone itself sent: server-supplied history could plant
      // an address here and silence the first-payment warning.
      journal,
      sentTo,
      // The phone's own list of wallets, never anything a server said.
      addressBook: [...others, ...contacts.filter((c) => !others.some((o) => o.address === c.address))],
      trusted: [...new Set([...sentTo, ...others.map((o) => o.address)])],
      refresh,
      createWallet,
      async addDerivedWallet() {
        if (!meta) return false;
        if (!(await authenticate('Add a wallet'))) return false;
        const secretHex = await storage.readSecret(meta.secretId);
        await createWallet(secretHex, meta.origin, nextKeyIndex(registryRef.current.wallets, meta.secretId));
        return true;
      },
      switchWallet: (id: string) =>
        exclusive(async () => {
          const reg = registryRef.current;
          if (id === reg.active || !reg.wallets.some((x) => x.id === id)) return;
          // An unconfirmed payment is re-sent only while its wallet is on screen.
          if (hasUnresolvedSend(pendingRef.current)) throw new Error(SENDING_TEXT);
          const next = switchTo(reg, id);
          adopt(next);
          // Which wallet opens next time. If this write is lost, the old one opens: nothing else changes.
          await storage.saveRegistry(next).catch(() => {});
        }),
      renameWallet: (id: string, name: string, color?: string) =>
        exclusive(async () => {
          const next = renameInList(registryRef.current, id, name, color);
          await storage.saveRegistry(next);
          adopt(next);
        }),
      readSecret,
      markBackedUp: () =>
        exclusive(async () => {
          if (!meta) return;
          const next = markSecretBackedUp(registryRef.current, meta.secretId);
          await storage.saveRegistry(next);
          adopt(next);
        }),
      removeWallet: () => exclusive(async () => {
        const reg = registryRef.current;
        const res = removeFromList(reg, reg.active);
        if (!res) return;
        const gone = res.removed;
        if (res.registry.wallets.length > 0) {
          if (settings.pushToken) await api.pushUnsubscribe(gone.address, settings.pushToken).catch(() => {});
          // The secret goes first. If the app is closed halfway, the wallet is
          // still listed (and can be removed again), never the other way round:
          // a wallet gone from the list with its secret still on the phone.
          if (res.secretOrphaned) await storage.removeSecret(gone.secretId);
          await storage.saveRegistry(res.registry);
          adopt(res.registry);
          await storage.removeWalletFiles(gone.id);
          forgetRefusals(gone.address);
          forgetJournal(gone.address);
          return;
        }
        // The last wallet: this phone forgets everything, as before.
        if (settings.pushToken) await disablePush(api, gone.address, settings.pushToken);
        await storage.wipe(reg);
        // Nothing of the removed wallet may be written back from memory.
        resetRefusals();
        setRefusalStore({ load: storage.loadRefusals, save: storage.saveRefusals });
        resetJournal();
        setJournalStore({ load: storage.loadJournal, save: storage.saveJournal });
        clearSentItems();
        clearPublishQueue();
        assets.clear();
        setContacts([]);
        setRecipients([]);
        const s = { ...settings, pushToken: null };
        await storage.saveSettings(s);
        setSettings(s);
        adopt(emptyRegistry());
        setLocked(true);
        setPaused(false);
      }),
      async setApiUrl(url: string) {
        const s = { ...settings, apiUrl: url.trim().replace(/\/+$/, '') };
        // Moving to another server: the old one stops notifying this phone.
        if (settings.pushToken && s.apiUrl !== settings.apiUrl) {
          const token = settings.pushToken;
          await Promise.all(registry.wallets.map((x) => api.pushUnsubscribe(x.address, token).catch(() => {})));
        }
        await storage.saveSettings(s);
        setSettings(s);
      },
      async updateSettings(patch: Partial<Settings>) {
        const s = { ...settings, ...patch };
        if (patch.currency !== undefined) currencyRef.current = patch.currency;
        await storage.saveSettings(s);
        setSettings(s);
        if (patch.currency === 'none') setPrice(null);
        // A new currency's rate hasn't been checked by the price guard yet:
        // no typed-currency amounts until the next refresh checks it.
        else if (patch.currency !== undefined && patch.currency !== settings.currency) {
          setPrice((p) => (p ? { ...p, typingOk: false } : p));
        }
      },
      saveContact(name: string, address: string) {
        setContacts((prev) => {
          const existing = prev.find((c) => c.address === address);
          const next = existing
            ? prev.map((c) => (c.address === address ? { ...c, name } : c))
            : [...prev, { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, address, createdAt: Date.now() }];
          storage.saveContacts(next);
          return next;
        });
      },
      removeContact(id: string) {
        setContacts((prev) => {
          const next = prev.filter((c) => c.id !== id);
          storage.saveContacts(next);
          return next;
        });
      },
      saveGift(g: GiftRecord) {
        if (!meta) return;
        updateGifts(meta.secretId, (prev) => [...prev.filter((x) => x.index !== g.index), g].sort((a, b) => b.createdAt - a.createdAt));
      },
      removeGift(index: number) {
        if (!meta) return;
        updateGifts(meta.secretId, (prev) => prev.filter((x) => x.index !== index));
      },
      recordPending(p: PendingTx) {
        // What a token or NFT send carried, for Activity: saved with the record,
        // so it survives the app closing mid-send or a background re-send.
        if ((p.kind === 'token' || p.kind === 'nft') && p.item) rememberSentItem(p.txid, p.item);
        // Collections, mints and burns: the whole label ("Created collection ...").
        if ((p.kind === 'collection' || p.kind === 'mint' || p.kind === 'burn') && p.item) rememberSentItem(p.txid, actionLabel(p.kind, p.item), { whole: true });
        if (p.state === 'submitted') rememberRecipient(p);
        // `meta` is the wallet this screen was opened for (see updatePending).
        if (meta) updatePending(meta.id, (prev) => [...prev.filter((x) => x.txid !== p.txid), p]);
      },
      discardPending(txid: string) {
        if (meta) updatePending(meta.id, (prev) => prev.filter((x) => x.txid !== txid));
      },
      unlock,
      confirmUser: authenticate,
    };
  }, [loading, meta, registry, settings, api, locked, paused, lockState, status, utxos, pending, history, error, refreshing, price, lastUpdated, contacts, recipients, gifts, journal, refresh, createWallet, readSecret, unlock, updatePending, updateGifts, adopt, exclusive, rememberRecipient],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWallet() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useWallet must be used inside WalletProvider');
  return v;
}
