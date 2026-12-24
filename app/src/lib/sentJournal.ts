// The phone's own record of payments it signed, kept after the wallet server
// has given its verdict on them.
//
// "Confirmed" is the server's word. A dishonest server could accept a payment
// without relaying it, report it as confirmed, hide its coins, and later take
// it out of Activity again. The phone would then remember nothing, the user
// would pay a second time with other coins, and the server could relay both.
// The phone can't prove what the chain holds yet (REVIEW.md, known limits),
// but it can refuse to forget what it signed:
//
//  - every payment the server called confirmed stays here for as long as it
//    could still be mined (lib/txLife.ts);
//  - if one of its coins is listed again as the same coin, the "confirmation"
//    did not hold: it becomes a refusal, so the next payment must reuse one of
//    its coins (lib/send.ts) and only one of the two can ever confirm;
//  - a refused payment whose coin one of these spent is accounted for by it
//    (journalSpent), instead of being forgotten when the server said "accepted";
//  - if the server's history stops listing it, or never lists it, Activity
//    shows it anyway, and a second payment to the same address is refused
//    until it can no longer be mined;
//  - a second payment to an address paid in that time is pointed out on the
//    review screen.
//
// Payments that were shown as sent and then turned out dead are kept too
// ('failed'), only so Activity can say so instead of the row just vanishing.
import type { PendingTx } from './storage';
import { canStillBeMined } from './txLife';

export interface SentEntry {
  /** The wallet it was sent from. */
  address: string;
  txid: string;
  kind: PendingTx['kind'];
  to: string | null;
  amount: number;
  fee: number;
  walletFee?: number;
  item?: string;
  inputSlots: number[];
  inputIds?: string[];
  inputValues?: number[];
  recordSlots?: number[];
  recordIds?: string[];
  refusalScope?: string;
  /** Collections, mints and burns: what it did (PendingTx.action). */
  action?: string;
  builtAtHeight?: number;
  /** When the phone signed it. */
  createdAt: number;
  fate: 'confirmed' | 'failed';
  /** When the server gave that verdict. */
  at: number;
  confirmedHeight?: number;
  /** confirmed: the server's history has shown it at least once. */
  wasListed?: boolean;
  /** confirmed: the server was asked about it again later and still called it confirmed. */
  vouchedAt?: number;
  /** confirmed: when the server last answered a direct question about it, whatever the answer. */
  askedAt?: number;
  /** confirmed: the server's history should show it and doesn't, or the server no longer calls it confirmed. */
  missing?: boolean;
  /** confirmed: one of its coins has been listed again since this time. */
  backSince?: number;
  /** confirmed: its coin stayed listed, so it is guarded as a refusal now. */
  reopened?: boolean;
}

/** A confirmed payment the server has neither listed nor vouched for this long after confirming is treated like one it dropped. */
export const NEVER_LISTED_MS = 10 * 60_000;
/**
 * A coin of a confirmed payment must stay listed this long before the
 * confirmation is taken as void. A block that is replaced by another one
 * (which happens on an honest chain) shows the coin again for a moment.
 */
export const REOPEN_AFTER_MS = 5 * 60_000;
/** How often the server is asked again about a payment its newest history page does not reach. */
export const VOUCH_EVERY_MS = 5 * 60_000;

let entries: SentEntry[] = [];
let store: { load: () => unknown[]; save: (j: SentEntry[]) => void } | null = null;

const slotList = (x: unknown): x is number[] => Array.isArray(x) && x.every((n) => Number.isSafeInteger(n) && n >= 0);
const strList = (x: unknown): x is string[] => Array.isArray(x) && x.every((n) => typeof n === 'string');
const KINDS: ReadonlySet<string> = new Set(['send', 'consolidate', 'gift', 'claim', 'token', 'nft', 'collection', 'mint', 'burn']);

function isEntry(e: unknown): e is SentEntry {
  const x = e as SentEntry;
  return (
    !!x &&
    typeof x === 'object' &&
    typeof x.address === 'string' &&
    typeof x.txid === 'string' &&
    typeof x.kind === 'string' &&
    (x.to === null || typeof x.to === 'string') &&
    Number.isSafeInteger(x.amount) &&
    Number.isSafeInteger(x.fee) &&
    slotList(x.inputSlots) &&
    typeof x.createdAt === 'number' &&
    typeof x.at === 'number' &&
    (x.fate === 'confirmed' || x.fate === 'failed') &&
    KINDS.has(x.kind) &&
    (x.recordSlots === undefined || slotList(x.recordSlots)) &&
    (x.inputIds === undefined || strList(x.inputIds)) &&
    (x.recordIds === undefined || strList(x.recordIds)) &&
    (x.inputValues === undefined || slotList(x.inputValues))
  );
}

/** Keep the journal on disk (the wallet sets this at start). */
export function setJournalStore(s: { load: () => unknown[]; save: (j: SentEntry[]) => void }) {
  store = s;
  try {
    entries = s.load().filter(isEntry);
  } catch {
    entries = [];
  }
}

function persist() {
  try {
    store?.save(entries);
  } catch {
    // Memory still holds it for this session.
  }
}

/** A wallet removed from this phone takes its journal with it. */
export function forgetJournal(address: string) {
  entries = entries.filter((e) => e.address !== address);
  persist();
}

/** Forget everything, and stop writing to disk (the last wallet was removed; tests). */
export function resetJournal() {
  entries = [];
  store = null;
}

function add(address: string, p: PendingTx, fate: SentEntry['fate'], now: number, extra: Partial<SentEntry> = {}) {
  const entry: SentEntry = {
    address,
    txid: p.txid,
    kind: p.kind,
    to: p.to,
    amount: p.amount,
    fee: p.fee,
    ...(p.walletFee ? { walletFee: p.walletFee } : {}),
    ...(p.item ? { item: p.item } : {}),
    inputSlots: p.inputSlots,
    ...(p.inputIds ? { inputIds: p.inputIds } : {}),
    ...(p.inputValues ? { inputValues: p.inputValues } : {}),
    ...(p.recordSlots ? { recordSlots: p.recordSlots } : {}),
    ...(p.recordIds ? { recordIds: p.recordIds } : {}),
    ...(p.refusalScope ? { refusalScope: p.refusalScope } : {}),
    ...(p.action ? { action: p.action } : {}),
    ...(p.builtAtHeight !== undefined ? { builtAtHeight: p.builtAtHeight } : {}),
    createdAt: p.createdAt,
    fate,
    at: now,
    ...(p.confirmedHeight !== undefined ? { confirmedHeight: p.confirmedHeight } : {}),
    ...extra,
  };
  entries = [...entries.filter((e) => e.txid !== p.txid), entry];
  persist();
}

/**
 * The server called this payment confirmed and the wallet is about to drop
 * its saved record. Claims spend a gift's coins, not this wallet's, and
 * arrive in this wallet: nothing to guard.
 */
export function journalConfirmed(address: string, p: PendingTx, listedInHistory: boolean, now = Date.now()) {
  if (p.kind === 'claim') return;
  add(address, p, 'confirmed', p.confirmedAt ?? now, listedInHistory ? { wasListed: true } : {});
}

/** A payment that was shown as sent turned out dead (its coins are free again and guarded by a refusal). */
export function journalFailed(address: string, p: PendingTx, now = Date.now()) {
  if (p.kind === 'claim') return;
  add(address, p, 'failed', now);
}

const live = (e: SentEntry, now: number, height?: number) => canStillBeMined(e.createdAt, e.builtAtHeight, now, height);

/** Still guarded: the server calls it confirmed, and it could still be mined if that is not true. */
const guarded = (e: SentEntry, address: string, now: number, height?: number) =>
  e.address === address && e.fate === 'confirmed' && !e.reopened && live(e, now, height);

/**
 * The server's own answers no longer back its "confirmed": the history that
 * should show it doesn't (after having shown it, or for ten minutes), or
 * nothing has backed it at all for ten minutes (not listed, not vouched for,
 * for example because every history call fails).
 */
const dropped = (e: SentEntry, now: number) =>
  e.missing ? !!e.wasListed || now - e.at > NEVER_LISTED_MS : !e.wasListed && !e.vouchedAt && now - e.at > NEVER_LISTED_MS;

interface Listing {
  slotIndex: number;
  value: number;
  creationId: string | number;
}

/** "042" and "42" are the same coin. */
const sameId = (a: string | number | undefined, b: string | number | undefined) =>
  a !== undefined && b !== undefined && a !== '' && b !== '' && String(a).replace(/^0+(?=\d)/, '') === String(b).replace(/^0+(?=\d)/, '');

/**
 * Compare the journal with what the server shows now. Call on every refresh.
 *
 * - `onReopen` is called for each payment whose "confirmation" did not hold
 *   (one of its coins stayed listed for REOPEN_AFTER_MS) BEFORE the journal
 *   stops guarding it: the caller turns it into a refusal there
 *   (send.noteRefusedTx), so a crash in between can't lose both guards.
 * - `onRestore` is called when such a payment's coins are gone again and the
 *   server lists it once more: the caller withdraws that refusal.
 * - `history` is the newest page, or null when it could not be loaded.
 * - `asked` holds the server's answer about single payments the page does
 *   not reach (see journalToAsk): true when it still calls them confirmed.
 */
export function reviewJournal(
  address: string,
  utxos: Listing[],
  history: { items: { txid: string; height: number }[]; nextBefore?: string | null } | null,
  now = Date.now(),
  height?: number,
  onReopen: (e: SentEntry) => void = () => {},
  asked: ReadonlyMap<string, boolean> = new Map(),
  onRestore: (e: SentEntry) => void = () => {},
): SentEntry[] {
  const before = JSON.stringify(entries);
  entries = entries.filter((e) => live(e, now, height));
  const coins = new Map(utxos.map((u) => [u.slotIndex, u]));
  const reopened: SentEntry[] = [];
  const restored: SentEntry[] = [];
  entries = entries.map((e0) => {
    if (e0.address !== address || e0.fate !== 'confirmed') return e0;
    const e = asked.has(e0.txid) ? { ...e0, askedAt: now } : e0;
    // The same coin, never just the same slot: slots are reused for new coins.
    const back = e.inputSlots.some((s, i) => {
      const coin = coins.get(s);
      const value = e.inputValues?.[i];
      return !!coin && sameId(coin.creationId, e.inputIds?.[i]) && (value === undefined || coin.value === value);
    });
    const listed = !!history && history.items.some((h) => h.txid === e.txid);
    if (e.reopened) {
      // Mined after all (in another block): back to an ordinary confirmed payment.
      if (!back && listed) {
        restored.push(e);
        const { reopened: _r, backSince: _b, ...rest } = e;
        return { ...rest, wasListed: true, missing: false };
      }
      return e;
    }
    if (back) {
      const since = e.backSince ?? now;
      if (now - since < REOPEN_AFTER_MS) return { ...e, backSince: since };
      onReopen(e);
      const next = { ...e, backSince: since, reopened: true, missing: false };
      reopened.push(next);
      return next;
    }
    const { backSince: _b, ...settled } = e;
    const answer = asked.get(e.txid);
    if (listed) return { ...settled, wasListed: true, missing: false };
    // The server no longer calls it confirmed: its own word against itself.
    if (answer === false) return { ...settled, missing: true };
    if (!history) return answer === true ? { ...settled, vouchedAt: now } : settled;
    // Only a page that reaches below its block can be expected to show it.
    const covers = !history.nextBefore || (e.confirmedHeight !== undefined && history.items.some((h) => h.height < e.confirmedHeight!));
    if (covers) return { ...settled, missing: true };
    // Further down than the newest page shows (a busy wallet): the server is
    // asked about it directly instead.
    return answer === true ? { ...settled, vouchedAt: now, missing: false } : settled;
  });
  if (JSON.stringify(entries) !== before) persist();
  // Only now, with the journal guarding them again on disk, are their
  // refusals withdrawn: a crash in between leaves one guard too many, never none.
  restored.forEach(onRestore);
  return reopened;
}

/**
 * Payments the newest history page neither shows nor reaches below (a busy
 * wallet pushes them further down), or all guarded ones when the history
 * could not be loaded: the wallet asks the server about each directly
 * (`/v1/tx`), at most every VOUCH_EVERY_MS. A few per refresh.
 */
export function journalToAsk(
  address: string,
  history: { items: { txid: string; height: number }[]; nextBefore?: string | null } | null,
  now = Date.now(),
  height?: number,
): string[] {
  return entries
    .filter(
      (e) =>
        guarded(e, address, now, height) &&
        !(e.askedAt && now - e.askedAt < VOUCH_EVERY_MS) &&
        (!history ||
          (!!history.nextBefore &&
            !history.items.some((h) => h.txid === e.txid) &&
            !(e.confirmedHeight !== undefined && history.items.some((h) => h.height < e.confirmedHeight!)))),
    )
    // Longest unasked first, so none is starved by the ones before it.
    .sort((a, b) => (a.askedAt ?? 0) - (b.askedAt ?? 0))
    .slice(0, 5)
    .map((e) => e.txid);
}

/**
 * Did a payment of this phone that the server called confirmed (and that
 * could still be mined) spend the coin or record (slot, id)? An unknown id on
 * either side matches by slot.
 */
export function journalSpent(address: string, slot: number, id: string | undefined, now = Date.now(), height?: number): boolean {
  const has = (slots: number[] | undefined, ids: string[] | undefined) =>
    (slots ?? []).some((s, j) => s === slot && (id === undefined || ids?.[j] === undefined || sameId(ids[j], id)));
  return entries.some((e) => guarded(e, address, now, height) && (has(e.inputSlots, e.inputIds) || has(e.recordSlots, e.recordIds)));
}

/** A second payment to an address (or the same action again) whose first one the server stopped showing. */
export class PaidButUnlisted extends Error {
  readonly code = 'paid_but_unlisted';
  constructor(action = false) {
    super(
      action
        ? 'Your phone already sent this same transaction, and your wallet server reported it as confirmed but does not show it in Activity. It can still go through. To be safe, NOID won’t do it again until the first one can no longer go through, which takes about 12 hours and sometimes longer.'
        : 'Your phone already sent a payment to this address, and your wallet server reported it as confirmed but does not show it in Activity. It can still arrive. To be safe, NOID won’t pay this address again until it can no longer arrive, which takes about 12 hours and sometimes longer. Ask the recipient whether it arrived.',
    );
  }
}

// A collection, mint or burn saved by 1.3.1 has no action key: it counts for any action of its kind.
const sameTarget = (e: SentEntry, to: string | null | undefined, action: string | undefined) =>
  (!!to && e.to === to) || (!!action && (e.action === action || (!e.action && e.kind === action.split(':')[0])));

/** Throws when paying `to` again (or doing `action` again) could do it twice (see the top of this file). */
export function checkJournal(address: string, to: string | null | undefined, now = Date.now(), height?: number, action?: string) {
  if (!to && !action) return;
  if (entries.some((e) => guarded(e, address, now, height) && sameTarget(e, to, action) && dropped(e, now))) throw new PaidButUnlisted(!to);
}

/**
 * What this phone signed for the same address (or the same action) that the
 * server called confirmed and that could still be mined. Gift cards go to a
 * new address each time and are left out.
 */
export function recentSame(address: string, to: string | null | undefined, action: string | undefined, now = Date.now(), height?: number): SentEntry[] {
  if (!to && !action) return [];
  return entries.filter((e) => guarded(e, address, now, height) && e.kind !== 'gift' && sameTarget(e, to, action));
}

/** Payments to `to` (see recentSame). */
export function recentPaymentsTo(address: string, to: string, now = Date.now(), height?: number): SentEntry[] {
  return recentSame(address, to, undefined, now, height);
}

/** Should Activity say the server does not list this entry? (Otherwise it is just further down the list.) */
export function notListed(e: SentEntry, now = Date.now()): boolean {
  return e.fate === 'confirmed' && !e.reopened && dropped(e, now);
}

/**
 * What Activity can add from the journal: every payment the phone still
 * guards (the screens leave out the ones the server's list already shows),
 * ones that failed after being shown as sent, and ones whose confirmation
 * did not hold. Newest first.
 */
export function journalRows(address: string, now = Date.now(), height?: number): SentEntry[] {
  return entries.filter((e) => e.address === address && live(e, now, height)).sort((a, b) => b.at - a.at);
}

/** Everything kept for `address` (tests). */
export function journalFor(address: string): SentEntry[] {
  return entries.filter((e) => e.address === address);
}
