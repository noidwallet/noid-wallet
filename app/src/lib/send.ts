// Plan -> (user reviews) -> forge proof on the phone -> save -> submit.
//
// Double-payment safety: every built transaction is saved BEFORE it is sent.
// If the reply is lost (network drop, timeout, server error) we do not know
// whether the network has it, so we never build a replacement. The wallet
// re-sends the same saved transaction instead, which can only ever be
// accepted once (same coins, same txid).
//
// Retries follow the official wallet: up to 3 attempts, rebuilding only after
// the node clearly refused (fee rose, new block, coins in use). A fee that
// changed after review is never charged silently.
import { ApiError, type Api } from './api';
import type { BuiltTx, ConsolidationPlan, SendPlan, Utxo } from './core';
import type { PendingTx } from './storage';
import { checkJournal, journalSpent, recentSame } from './sentJournal';
import { canStillBeMined } from './txLife';
import { WALLET_FEE_ADDRESS, walletFeeFor } from './walletFee';

/**
 * Refused-payment memory (guards against a dishonest wallet server).
 *
 * When the server says a payment was refused, its coins become free again and
 * the user usually tries once more. A dishonest server could relay the first
 * payment anyway and hide its coins, so the retry picks other coins and both
 * confirm. So after a refusal:
 *  - every coin of the refused payment must still be listed as unspent, and
 *  - the next payment must spend at least one of them,
 * which makes the two payments mutually exclusive: at most one can confirm.
 *
 * A coin is its slot AND its creation ID. Once a coin is spent, its slot can
 * hold a new coin, but every new coin gets a fresh creation ID and a spend is
 * bound to the exact one (noid_chain state.rs). Comparing slots alone would
 * let a server that relayed the "refused" payment pay a small coin into the
 * freed slot and pass the retry as "the same coin": both would confirm.
 *
 * Every refusal is remembered, whatever reason the server gives, on disk (so a
 * restart doesn't forget it), for at least 12 hours, and longer while the
 * chain height says the refused transaction could still be mined (until the
 * end of the epoch after the one it was built in; an epoch is 144 blocks,
 * about 72 minutes). Heights come from the server, so they can only extend
 * the 12 hours, never shorten them.
 *
 * A refusal is never forgotten or set aside because the server accepted a
 * later payment: "accepted" and "confirmed" are only the server's word, and
 * the later payment may be one the server knows can never be mined. Every
 * refusal stays guarded until it lapses. What changes is how a new payment is
 * judged against it when it can't reuse one of its coins (checkRefusals):
 *
 *  - the coin is held by another saved payment of this phone that has not
 *    settled: a payment to the address the refused one paid has to wait for
 *    it; payments to others go ahead;
 *  - the coin is gone and a payment of this phone that the server called
 *    confirmed spent it: allowed, and a payment to the refused one's address
 *    is pointed out on the review screen and needs the user's tick
 *    (repeatReasons), since the phone can't prove which of them was mined;
 *  - the coin is gone and nothing this phone sent explains it: the refused
 *    payment may have gone through. Never a second payment to its address;
 *    others only after the user allows it with the phone lock.
 *
 * A coin is also compared by value where the refusal knows it: the value is
 * the server's word, and a coin listed with another value than the refused
 * payment spent is not the coin the phone signed for.
 */
export interface Refusal {
  address: string;
  slots: number[];
  /** Creation IDs of `slots`, in the same order (refusals saved by NOID 1.3.0 and older lack them). */
  ids?: string[];
  /**
   * Token, NFT or collection records it spent (not in the NOID coin list). A
   * burn can spend no NOID at all when its payout covers the fees; its token
   * reserve record then plays the part of the coins: only one transaction
   * spending it can ever confirm.
   */
  records?: number[];
  /** Creation IDs of `records`, in the same order. */
  recordIds?: string[];
  /**
   * For a refusal that spent records only (a burn whose payout covers the
   * fees): which action it was ("burn:<token id>"). Only the same action is
   * checked against it.
   */
  scope?: string;
  at: number;
  /** Chain height the refused transaction was built at. */
  height?: number;
  /** Values of `slots` in μNOID as the refused payment spent them (NOID 1.3.2 and later, plain payments). */
  values?: number[];
  /**
   * Who the refused payment paid; null when it paid nobody (combining coins,
   * collections, mints, burns). Missing on refusals saved by NOID 1.3.1 and
   * older, which are judged as if they could have paid anyone.
   */
  to?: string | null;
  /** μNOID it would have paid, for the review screen's reminder. */
  amount?: number;
  /**
   * What it did when it paid nobody ("mint:<collection id>", "burn:<token
   * id>", "collection:<details hash>"): doing the same thing again is what
   * must not happen twice unnoticed.
   */
  action?: string;
  /** The transaction it stands for, when it was noted for a saved one (so it can be withdrawn, see withdrawRefusal). */
  txid?: string;
  /** What it carried, for the reminder ("30 NEMO", "Minted 2 NFTs"). */
  item?: string;
  /** The user allowed other payments although its coins vanished (never one to `to`). */
  overridden?: boolean;
}
let refused: Refusal[] = [];
let refusalStore: { load: () => Refusal[]; save: (r: Refusal[]) => void } | null = null;

const idList = (x: unknown, n: number): x is string[] => Array.isArray(x) && x.length === n && x.every((i) => typeof i === 'string');
const valueList = (x: unknown, n: number): x is number[] => Array.isArray(x) && x.length === n && x.every((i) => Number.isSafeInteger(i) && i >= 0);

/** One saved refusal, with anything malformed dropped (older versions' slot-only comparison still applies). */
function cleanRefusal(r: Refusal): Refusal {
  const { ids, recordIds, values, to, amount, overridden, records, action, txid, item, ...rest } = r;
  return {
    ...rest,
    ...(idList(ids, r.slots.length) ? { ids } : {}),
    ...(idList(recordIds, (r.records ?? []).length) ? { recordIds } : {}),
    ...(valueList(values, r.slots.length) ? { values } : {}),
    ...(Array.isArray(records) && records.every((n) => Number.isSafeInteger(n)) ? { records } : {}),
    ...(typeof to === 'string' || to === null ? { to } : {}),
    ...(Number.isSafeInteger(amount) ? { amount } : {}),
    ...(typeof action === 'string' ? { action } : {}),
    ...(typeof txid === 'string' ? { txid } : {}),
    ...(typeof item === 'string' ? { item } : {}),
    ...(overridden === true ? { overridden } : {}),
  };
}
const isRefusal = (r: unknown): r is Refusal =>
  !!r &&
  typeof r === 'object' &&
  typeof (r as Refusal).address === 'string' &&
  Array.isArray((r as Refusal).slots) &&
  (r as Refusal).slots.every((n) => Number.isSafeInteger(n)) &&
  typeof (r as Refusal).at === 'number';

/** Keep refusals on disk (the wallet sets this at start). */
export function setRefusalStore(store: { load: () => Refusal[]; save: (r: Refusal[]) => void }) {
  refusalStore = store;
  try {
    refused = store.load().filter(isRefusal).map(cleanRefusal);
  } catch {
    refused = [];
  }
}

function persist() {
  try {
    refusalStore?.save(refused);
  } catch {
    // Memory still holds it for this session.
  }
}

/** Could the refused transaction still be mined? Exported for tests. */
export function refusalLive(r: Refusal, now: number, height?: number): boolean {
  return canStillBeMined(r.at, r.height, now, height);
}

/** A creation ID in one spelling ("042" and "42" are the same coin), or undefined when it isn't known. */
function known(id: string | number | undefined | null): string | undefined {
  if (id === undefined || id === null || id === '') return undefined;
  const t = String(id);
  return /^\d{1,25}$/.test(t) ? BigInt(t).toString() : t;
}

/**
 * Is the coin (slot, id) one of `slots` (with creation IDs `ids`)? A coin whose
 * ID isn't known (a refusal saved by an older version) matches by slot alone;
 * a known ID must match exactly.
 */
function among(slot: number, id: string | undefined, slots: number[], ids: (string | undefined)[] | undefined): boolean {
  return slots.some((s, j) => s === slot && (id === undefined || known(ids?.[j]) === id));
}

export function noteRefused(
  address: string,
  slots: number[],
  height?: number,
  extra: {
    ids?: string[];
    records?: number[];
    recordIds?: string[];
    scope?: string;
    values?: number[];
    to?: string | null;
    amount?: number;
    action?: string;
    txid?: string;
    item?: string;
  } = {},
) {
  const records = extra.records ?? [];
  if (!slots.length && !(records.length && extra.scope)) return;
  refused.push({
    address,
    slots,
    at: Date.now(),
    ...(idList(extra.ids, slots.length) ? { ids: extra.ids } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(records.length ? { records } : {}),
    ...(records.length && idList(extra.recordIds, records.length) ? { recordIds: extra.recordIds } : {}),
    ...(extra.scope ? { scope: extra.scope } : {}),
    ...(valueList(extra.values, slots.length) ? { values: extra.values } : {}),
    ...(typeof extra.to === 'string' || extra.to === null ? { to: extra.to } : {}),
    ...(Number.isSafeInteger(extra.amount) ? { amount: extra.amount } : {}),
    ...(extra.action ? { action: extra.action } : {}),
    ...(extra.txid ? { txid: extra.txid } : {}),
    ...(extra.item ? { item: extra.item } : {}),
  });
  persist();
}

/**
 * Take back the refusal noted for a saved transaction: the server showed its
 * coin again for a while (a short chain reorganisation looks like that) and
 * now lists the transaction as confirmed once more.
 */
export function withdrawRefusal(address: string, txid: string) {
  const before = refused.length;
  refused = refused.filter((r) => !(r.address === address && r.txid === txid));
  if (refused.length !== before) persist();
}

/** The refusal a saved transaction leaves behind when it turns out dead or unconfirmed. */
export function noteRefusedTx(
  address: string,
  p: Pick<PendingTx, 'txid' | 'inputSlots' | 'inputIds' | 'inputValues' | 'recordSlots' | 'recordIds' | 'refusalScope' | 'builtAtHeight' | 'to' | 'amount' | 'action' | 'item'>,
) {
  noteRefused(address, p.inputSlots, p.builtAtHeight, {
    ids: p.inputIds,
    values: p.inputValues,
    records: p.recordSlots,
    recordIds: p.recordIds,
    scope: p.refusalScope,
    to: p.to,
    amount: p.amount,
    action: p.action,
    txid: p.txid,
    item: p.item,
  });
}

export class RefusedButSpent extends Error {
  readonly code = 'refused_but_spent';
  /**
   * True when the refused payment's coins are no longer listed (it may have
   * gone through). False when they are, but this payment can't use them.
   */
  readonly missing: boolean;
  /**
   * The vanished coins belonged to a payment to this same address: paying it
   * again could pay twice, so this one can't be allowed by the user.
   */
  readonly sameRecipient: boolean;
  /** One of the two standard cases, whose wording a caller may replace with its own. */
  readonly plain: boolean;
  constructor(missing = true, message?: string, sameRecipient = false) {
    super(
      message ??
        (missing
          ? 'Your last payment was reported as refused, but the money it used is no longer in your balance. It may have gone through. Ask the recipient before paying them again.'
          : 'Your last payment was refused a short while ago. To be safe, the next payment must reuse the same money, and this one can’t. Try a different amount, combine your coins (Settings), or try again in about 12 hours.'),
    );
    this.missing = missing;
    this.sameRecipient = sameRecipient;
    this.plain = message === undefined;
  }
}

/** Shown when the next payment goes to the address a possibly-relayed refused payment paid. */
export const SAME_RECIPIENT_TEXT =
  'Your last payment to this address was reported as refused, but the money it used is no longer in your balance, so it may have gone through. Ask the recipient before paying again: Activity comes from your wallet server and can’t settle this. To be safe, NOID won’t pay this address again until that payment can no longer arrive, which takes about 12 hours and sometimes longer.';
const WAIT_FOR_OTHER_TEXT =
  'An earlier payment or transaction of yours was refused, and the money it used is now in another one that has not settled yet. Wait until that one shows as confirmed or failed, then try again.';

/** The review showed a reminder that needs the user's tick, and this send came without it. */
export class RepeatUnconfirmed extends Error {
  readonly code = 'repeat_unconfirmed';
  /** What the review has to show (the list the send was judged on). */
  constructor(readonly reasons: Repeat[]) {
    super('Your phone already sent, or tried to send, the same thing. Look at the reminder and confirm that you mean to do it again.');
  }
}

/** Live refusals for `address` (pure read; used to steer coin choice). */
function liveRefusals(address: string, now: number, height?: number): Refusal[] {
  return refused.filter((r) => r.address === address && refusalLive(r, now, height));
}

/** The listed coins by slot: value and creation ID. */
function listing(utxos: Utxo[]) {
  return new Map(utxos.map((u) => [u.slotIndex, { value: u.value, id: known(u.creationId) }]));
}

/** Every coin of `r` is still listed, as the same coin (same creation ID, and same value where known). */
function allStillListed(r: Refusal, listed: ReturnType<typeof listing>): boolean {
  return r.slots.every((s, i) => {
    const coin = listed.get(s);
    const id = known(r.ids?.[i]);
    const value = r.values?.[i];
    return !!coin && (id === undefined || coin.id === id) && (value === undefined || coin.value === value);
  });
}

/**
 * Coins to leave out of the next plan so the core (which takes the largest
 * coins first) starts with a refused coin: every other coin at least as large
 * as the largest refused one. Null when nothing needs steering.
 */
export function steerToRefused(address: string, utxos: Utxo[], now = Date.now(), height?: number, pending: PendingTx[] = []): number[] | null {
  const listed = listing(utxos);
  const locked = new Set(pending.flatMap((p) => p.inputSlots));
  // Live refusals whose coins are all there to be reused: listed as the same
  // coins and not held by another saved payment. The others are judged by
  // checkRefusals; there is nothing to steer to.
  const free = liveRefusals(address, now, height)
    .filter((r) => r.slots.length && r.slots.every((s, i) => sameCoinListed(r, i, listed) && !locked.has(s)))
    .map((r) => r.slots);
  if (!free.length) return null;
  // The next payment must share a coin with every one of them: start from a
  // coin they all have in common when there is one.
  const common = free[0]!.filter((s) => free.every((slots) => slots.includes(s)));
  const wanted = new Set(common.length ? common : free.flat());
  const top = Math.max(...[...wanted].map((s) => listed.get(s)!.value));
  return utxos.filter((u) => !wanted.has(u.slotIndex) && u.value >= top).map((u) => u.slotIndex);
}

/** Throws unless a new spend from `address` is safe given recent refusals. Exported for tests. */
export function checkRefusals(
  address: string,
  utxos: Utxo[],
  inputSlots: number[],
  now = Date.now(),
  height?: number,
  /** Records the new transaction spends (token, NFT and collection actions), their creation IDs, and which action it is. */
  records?: { slots: number[]; ids?: string[]; scope?: string },
  /**
   * Creation IDs of `inputSlots`, as the new transaction spends them. Left
   * out for a plain payment, which spends the coins exactly as listed.
   */
  inputIds?: string[],
  /** Who the new transaction pays, if anyone. */
  to?: string | null,
  /** This phone's other saved payments: a refused coin one of them holds is accounted for. */
  pending: PendingTx[] = [],
) {
  const before = refused.length;
  refused = refused.filter((r) => refusalLive(r, now, height));
  if (refused.length !== before) persist();
  const listed = listing(utxos);
  const newIds = inputIds ?? inputSlots.map((s) => listed.get(s)?.id);
  const newRecords = records?.slots ?? [];
  const payee = to ?? null;
  for (const r of refused) {
    if (r.address !== address) continue;
    const refusedRecords = r.records ?? [];
    const sharesRecord = refusedRecords.some((s, i) => among(s, known(r.recordIds?.[i]), newRecords, records?.ids));
    if (!r.slots.length) {
      // Spent records only: only the same action can repeat it. Its records
      // (the token's single reserve record) change when it confirms, so a new
      // plan that can't reuse them means it may have gone through, unless a
      // transaction of this phone is what used them.
      if (!r.scope || r.scope !== records?.scope) continue;
      if (sharesRecord) continue;
      const by = refusedRecords.map((s, i) => ownSpend(address, s, known(r.recordIds?.[i]), pending, now, height));
      if (by.some((b) => b === 'pending')) throw new RefusedButSpent(false, WAIT_FOR_OTHER_TEXT);
      if (by.every((b) => b === 'confirmed')) continue;
      if (r.overridden) continue;
      throw new RefusedButSpent(true);
    }
    if (r.slots.some((s, i) => among(s, known(r.ids?.[i]), inputSlots, newIds) && sameCoinListed(r, i, listed)) || sharesRecord) continue;
    // It can't reuse a coin of the refused payment, so both could be mined.
    // Does that matter? Only if they would pay the same address. Refusals
    // from older versions don't say whom they paid: assume it could be anyone.
    const samePayee = r.to === undefined ? true : (r.to ?? null) === payee;
    const by = r.slots.map((s, i) => {
      const own = ownSpend(address, s, known(r.ids?.[i]), pending, now, height);
      if (own === 'pending') return 'pending';
      return sameCoinListed(r, i, listed) ? 'free' : own;
    });
    if (by.some((b) => b === 'pending')) {
      // Held by another saved payment that has not settled: that one and the
      // refused one exclude each other, this one and the refused one don't.
      if (samePayee) throw new RefusedButSpent(false, WAIT_FOR_OTHER_TEXT);
      continue;
    }
    // A coin of it was spent by a payment of this phone the server called
    // confirmed, so (on the server's word) the refused one can't be mined any
    // more. The phone can't prove that: the review screen points the refused
    // one out for the same address or action (repeatReasons).
    if (by.some((b) => b === 'confirmed') && by.every((b) => b !== null)) continue;
    // All of it is there to be reused: then it must be (the plan is steered to it).
    if (by.every((b) => b === 'free')) throw new RefusedButSpent(false);
    // A coin vanished and nothing this phone sent explains it: the refused
    // payment may have gone through. Never a second payment to its address;
    // others only once the user allowed it.
    if (r.to !== undefined && r.to !== null && r.to === payee) throw new RefusedButSpent(true, SAME_RECIPIENT_TEXT, true);
    if (r.overridden) continue;
    throw new RefusedButSpent(true);
  }
}

/** Coin `i` of `r` is listed as the same coin (creation ID, and value where known). */
function sameCoinListed(r: Refusal, i: number, listed: ReturnType<typeof listing>): boolean {
  const coin = listed.get(r.slots[i]!);
  const id = known(r.ids?.[i]);
  const value = r.values?.[i];
  return !!coin && (id === undefined || coin.id === id) && (value === undefined || coin.value === value);
}

/**
 * Did a saved payment of this phone spend the coin or record (slot, id)?
 * 'pending': one that has not settled holds it. 'confirmed': one the server
 * called confirmed spent it (lib/sentJournal). null: nothing explains it.
 */
function ownSpend(address: string, slot: number, id: string | undefined, pending: PendingTx[], now: number, height?: number): 'pending' | 'confirmed' | null {
  const has = (slots: number[] | undefined, ids: string[] | undefined) => (slots ?? []).some((s, j) => s === slot && (id === undefined || ids?.[j] === undefined || known(ids[j]) === id));
  if (pending.some((p) => p.kind !== 'claim' && (has(p.inputSlots, p.inputIds) || has(p.recordSlots, p.recordIds)))) return 'pending';
  return journalSpent(address, slot, id, now, height) ? 'confirmed' : null;
}

export interface Repeat {
  /** pending: on its way. confirmed: the server said so. refused: reported refused, but its money is gone. */
  kind: 'pending' | 'confirmed' | 'refused';
  /** μNOID paid (0 for a token or NFT). */
  amount: number;
  /** What a token or NFT send carried ("30 NEMO"). */
  item?: string;
  /** When the phone signed it (ms). */
  at: number;
}

/**
 * What this phone already signed for the same address (or, for a collection,
 * mint or burn, the same action) that could still be mined, and that a new
 * one would come on top of: shown on the review screen, where the user must
 * tick that a second one is meant. The server calling one confirmed, pending
 * or refused proves nothing about which of them arrive.
 */
export function repeatReasons(
  address: string,
  to: string | null,
  pending: PendingTx[],
  utxos: Utxo[],
  now = Date.now(),
  height?: number,
  /** For transactions that pay nobody: which action this is (see Refusal.action). */
  action?: string,
): Repeat[] {
  if (!to && !action) return [];
  // A collection, mint or burn saved by 1.3.1 has no action key: it counts for any action of its kind.
  const same = (x: { to?: string | null; action?: string; kind?: string }) =>
    (!!to && x.to === to) || (!!action && (x.action === action || (!x.action && !!x.kind && x.kind === action.split(':')[0])));
  const seen = new Set<string>();
  const out: Repeat[] = [];
  for (const p of pending) {
    if (p.kind === 'claim' || p.kind === 'gift' || !same(p) || seen.has(p.txid)) continue;
    seen.add(p.txid);
    out.push({ kind: p.confirmedAt ? 'confirmed' : 'pending', amount: p.amount, ...(p.item ? { item: p.item } : {}), at: p.createdAt });
  }
  for (const e of recentSame(address, to, action, now, height)) {
    if (seen.has(e.txid)) continue;
    seen.add(e.txid);
    out.push({ kind: 'confirmed', amount: e.amount, ...(e.item ? { item: e.item } : {}), at: e.createdAt });
  }
  const listed = listing(utxos);
  for (const r of liveRefusals(address, now, height)) {
    // A refusal saved by 1.3.1 doesn't say whom it paid: it could be this address.
    if (!(same(r) || (r.to === undefined && !r.action))) continue;
    // Its coins are all there: the next one must reuse one (checkRefusals), so only one can be mined.
    if (r.slots.length && allStillListed(r, listed)) continue;
    if (r.txid && seen.has(r.txid)) continue;
    out.push({ kind: 'refused', amount: r.amount ?? 0, ...(r.item ? { item: r.item } : {}), at: r.at });
  }
  return out;
}

/**
 * The user wants to go ahead although a refused transaction's coins vanished
 * (for example they really were spent from another wallet with the same
 * secret). The refusals are kept, marked as allowed: payments to other
 * addresses go ahead, but one to the address a refused payment paid stays
 * blocked until that refusal lapses, the review reminder still applies, and
 * if its coins are listed again it guards as before.
 */
export function overrideRefusals(address: string) {
  refused = refused.map((r) => (r.address === address ? { ...r, overridden: true } : r));
  persist();
}

/** Live refusals, for tests and for screens that explain a block. */
export function liveRefusalsFor(address: string, now = Date.now(), height?: number): Refusal[] {
  return liveRefusals(address, now, height);
}

/** A wallet removed from this phone takes its refusals with it. */
export function forgetRefusals(address: string) {
  refused = refused.filter((r) => r.address !== address);
  persist();
}

/** Forget everything, and stop writing to disk (the last wallet was removed; tests). */
export function resetRefusals() {
  refused = [];
  refusalStore = null;
}

/** Room above the network's worst case (0.02 NOID). Same as FEE_MARGIN in core/src/tx.rs. */
export const FEE_MARGIN = 20_000;
/** A busy node's relay floor is flat, not sized to the transaction (0.1 NOID). Same as the core. */
export const RELAY_FLOOR_CEILING = 100_000;

/**
 * A network fee above the larger of what the network can require for this
 * many inputs and outputs at full load and a busy relay floor, plus a small
 * margin, is refused rather than paid (at most about 0.12 NOID). The load
 * figures and fee floor come from the wallet server, so a dishonest server
 * could otherwise inflate the fee. Pass `outputs` including a change output a
 * send may have folded into its fee.
 */
export function feeLooksWrong(fee: number, inputs: number, outputs: number): boolean {
  const worst = 5_000 + 100 * inputs + 700 * outputs + 2_500 * 8 * Math.max(0, outputs - inputs);
  return !Number.isSafeInteger(fee) || fee < 0 || fee > Math.max(worst, RELAY_FLOOR_CEILING) + FEE_MARGIN;
}

export class FeeChanged extends Error {
  constructor(readonly newPlan: SendPlan | ConsolidationPlan) {
    super('The network fee changed while sending. Review the new fee.');
  }
}

/** The transaction was saved and may have reached the network; the wallet keeps checking. */
export class SubmitUnknown extends Error {
  constructor(readonly txid: string) {
    super('No answer from the network yet. Your wallet is checking whether the transaction went through. Do not send it again.');
  }
}

export type Stage = 'preparing' | 'forging' | 'submitting' | 'retrying' | 'waiting';

// Loaded lazily so this module (and its tests) can run without the native module.
async function getCore() {
  return (await import('./core')).core;
}

type Forge = (a: Parameters<Awaited<ReturnType<typeof getCore>>['buildTransaction']>[0]) => Promise<BuiltTx>;

interface Common {
  api: Api;
  secretHex: string;
  keyIndex: number;
  address: string;
  pending: PendingTx[];
  /** Persist (insert or replace by txid) before and after submitting. */
  record: (p: PendingTx) => Promise<void> | void;
  /** Drop a record the node definitely refused. */
  discard: (txid: string) => Promise<void> | void;
  onStage?: (stage: Stage, attempt: number) => void;
  /** The user ticked "I mean to pay this address again" on the review (see repeatReasons). */
  acknowledgedRepeat?: boolean;
  /** Test hook; defaults to the Rust core. */
  forge?: Forge;
  /** Test hook; defaults to a real pause. */
  wait?: (ms: number) => Promise<void>;
}

/**
 * Every payment carries the network's current epoch marker, which changes
 * every 144 blocks. A payment prepared just before a change is refused just
 * after it ("stale_anchor") and is simply built again. Seen on mainnet at an
 * epoch change: three payments in ten seconds, each built from fresh data,
 * all refused. So after two such refusals in a row the next try waits for the
 * chain to move on by a block, for at most NEXT_BLOCK_WAIT_MS.
 */
export const NEXT_BLOCK_WAIT_MS = 45_000;
const NEXT_BLOCK_POLL_MS = 3_000;
const NEXT_BLOCK_SETTLE_MS = 2_000;
export const STALE_ANCHOR_TEXT = 'The network kept changing while your payment was being prepared. Nothing was sent. Try again in a minute.';

async function nextBlock(api: Api, fromHeight: number, wait: (ms: number) => Promise<void>) {
  for (let waited = 0; waited < NEXT_BLOCK_WAIT_MS; waited += NEXT_BLOCK_POLL_MS) {
    await wait(NEXT_BLOCK_POLL_MS);
    // The height only decides how long to wait: a wrong one costs time, never money.
    const height = await api.status().then(
      (s) => s.height,
      () => null,
    );
    if (height !== null && height > fromHeight) break;
  }
  await wait(NEXT_BLOCK_SETTLE_MS);
}

export function hasUnresolvedSend(pending: PendingTx[]) {
  return pending.some((p) => p.state === 'submitting');
}

function pendingInputs(pending: PendingTx[]) {
  return pending.flatMap((p) => p.inputSlots);
}
function pendingOutputs(pending: PendingTx[]) {
  return pending.flatMap((p) => p.outputSlots);
}

export async function planSend(api: Api, address: string, pending: PendingTx[], amount: number) {
  const [{ utxos }, ctx] = await Promise.all([api.utxos(address), api.status()]);
  const core = await getCore();
  const walletFee = walletFeeFor(amount);
  const request = (skip: number[]) =>
    core.planSend({
      utxos,
      pendingInputSlots: [...pendingInputs(pending), ...skip],
      amount,
      fee: null,
      walletFee,
      activeSlotCount: ctx.activeSlotCount,
      logSlots: ctx.logSlots,
      relayFloor: ctx.relayFloor,
    });
  let plan = await request([]);
  // After a refusal the next payment must reuse one of its coins (see
  // checkRefusals). If the usual choice doesn't, plan again starting from one.
  const skip = steerToRefused(address, utxos, Date.now(), ctx.height, pending);
  if (skip && skip.length && !liveRefusals(address, Date.now(), ctx.height).every((r) => r.slots.some((s) => plan.selectedSlots.includes(s)))) {
    plan = await request(skip).catch(() => plan);
  }
  if (plan.walletFee !== walletFee) throw new Error('The wallet core planned a different wallet fee. Update NOID.');
  // Without change, a too-small leftover may have gone into the fee: allow for one more output.
  if (feeLooksWrong(plan.fee, plan.inputCount, plan.outputCount + (plan.change === 0 ? 1 : 0))) throw suspiciousFee();
  return { plan, utxos };
}

function suspiciousFee() {
  return Object.assign(
    new Error('The network fee your wallet server reports is unusually high. Try again later, or check your server in Settings.'),
    { code: 'fee_suspicious' },
  );
}

export async function planConsolidation(api: Api, address: string, pending: PendingTx[]) {
  const [{ utxos }, ctx] = await Promise.all([api.utxos(address), api.status()]);
  const core = await getCore();
  const plan = await core.planConsolidation({ utxos, pendingInputSlots: pendingInputs(pending), ...ctx });
  if (feeLooksWrong(plan.fee, plan.inputCount, 1)) throw suspiciousFee();
  return plan;
}

export async function submitLoop(
  c: Common,
  kind: PendingTx['kind'],
  to: string | null,
  reviewedFee: number,
  build: () => Promise<{ utxos: Utxo[]; plan: SendPlan | ConsolidationPlan; outputs: 1 | 2 | 3 }>,
): Promise<{ built: BuiltTx; pending: PendingTx }> {
  if (hasUnresolvedSend(c.pending)) {
    throw new Error('Your last send is still being checked. Wait until it shows as sent or failed.');
  }
  let lastError: unknown;
  const wait = c.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** "A new block arrived" refusals in a row. */
  let stale = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    c.onStage?.(attempt === 0 ? 'preparing' : 'retrying', attempt);
    const { utxos, plan, outputs } = await build();
    if (plan.fee !== reviewedFee) throw new FeeChanged(plan);
    const prep = await c.api.prepare(outputs);

    c.onStage?.('forging', attempt);
    const isSend = 'selectedSlots' in plan;
    const walletFee = isSend ? plan.walletFee : 0;
    const forge = c.forge ?? (await getCore()).buildTransaction;
    const built = await forge({
      secretHex: c.secretHex,
      keyIndex: c.keyIndex,
      utxos,
      selectedSlots: isSend ? plan.selectedSlots : plan.selectedInputSlots,
      to,
      amount: isSend ? plan.amount : plan.outputValue,
      ...(walletFee > 0 ? { walletFee, walletFeeTo: WALLET_FEE_ADDRESS } : {}),
      fee: plan.fee,
      epochAnchorHex: prep.epochAnchorHex,
      tipHeight: prep.height,
      slotHints: prep.slotHints,
      pendingOutputSlots: pendingOutputs(c.pending),
    });

    // The built transaction must be exactly the reviewed one before it is saved or sent.
    const selected = isSend ? plan.selectedSlots : plan.selectedInputSlots;
    const sameInputs =
      built.inputSlots.length === selected.length && built.inputSlots.every((s) => selected.includes(s));
    if (
      built.fee !== plan.fee ||
      built.amount !== (isSend ? plan.amount : plan.outputValue) ||
      (built.walletFee ?? 0) !== walletFee ||
      !sameInputs
    ) {
      throw new Error('The wallet built a different transaction than the one you reviewed, so it was not sent. Try again.');
    }

    // Claims spend the gift's coins, not this wallet's: tracked under the gift's address.
    // The coins it spends, exactly as listed (the core forges from this same list).
    const inputIds = built.inputSlots.map((s) => String(utxos.find((u) => u.slotIndex === s)?.creationId ?? ''));
    const inputValues = built.inputSlots.map((s) => utxos.find((u) => u.slotIndex === s)?.value ?? 0);
    // A claim pays this wallet from the gift's address: "the same recipient" means nothing there.
    const payee = kind === 'claim' ? null : to;
    checkRefusals(c.address, utxos, built.inputSlots, Date.now(), prep.height, undefined, undefined, payee, c.pending);
    checkJournal(c.address, payee, Date.now(), prep.height);
    // (A gift card goes to a new address each time: nothing to repeat, and its screen has no reminder.)
    const repeats = kind === 'gift' ? [] : repeatReasons(c.address, payee, c.pending, utxos, Date.now(), prep.height);
    if (!c.acknowledgedRepeat && repeats.length) throw new RepeatUnconfirmed(repeats);

    const record: PendingTx = {
      txid: built.txid,
      kind,
      state: 'submitting',
      intentHex: built.intentHex,
      to,
      amount: built.amount,
      fee: built.fee,
      ...(built.walletFee ? { walletFee: built.walletFee } : {}),
      inputSlots: built.inputSlots,
      inputIds,
      inputValues,
      outputSlots: built.outputSlots,
      createdAt: Date.now(),
      builtAtHeight: prep.height,
    };
    // Saved before sending: from here on, this exact transaction is the only one.
    await c.record(record);

    c.onStage?.('submitting', attempt);
    try {
      await c.api.submit(built.intentHex, built.txid);
    } catch (e) {
      if (!(e instanceof ApiError) || e.ambiguous) throw new SubmitUnknown(built.txid);
      // The node clearly refused it, so it was never relayed and cannot confirm.
      // Remembered first: a failed file write below must not lose the refusal.
      noteRefused(c.address, built.inputSlots, prep.height, { ids: inputIds, values: inputValues, to: payee, amount: built.amount, txid: built.txid });
      await c.discard(built.txid);
      lastError = e;
      // Built just before the Parano1d v2.1 upgrade but checked after it: the
      // proof format changed, so build it again once (with the new format).
      const upgradeRace = e.code === 'rejected' && prep.height + 1 < V2_1_ACTIVATION && prep.height + 1 >= V2_1_ACTIVATION - 3;
      if (!e.retryable && !(upgradeRace && attempt === 0)) throw e;
      stale = e.code === 'stale_anchor' ? stale + 1 : 0;
      if (attempt === 2) break;
      if (stale >= 2) {
        c.onStage?.('waiting', attempt);
        await nextBlock(c.api, prep.height, wait);
      } else await wait(400 * (attempt + 1));
      continue;
    }
    // Accepted is the server's word: every refusal stays guarded (see Refusal).
    const sent: PendingTx = { ...record, state: 'submitted' };
    await c.record(sent);
    return { built, pending: sent };
  }
  // Refused every time for the same reason: say what happened and what to do, in plain words.
  if (lastError instanceof ApiError && lastError.code === 'stale_anchor') {
    throw new ApiError('stale_anchor', STALE_ANCHOR_TEXT, lastError.status, true);
  }
  throw lastError instanceof Error ? lastError : new Error('The transaction could not be sent. Try again.');
}

export function executeSend(c: Common & { to: string; amount: number; reviewedFee: number; kind?: 'send' | 'gift' }) {
  return submitLoop(c, c.kind ?? 'send', c.to, c.reviewedFee, async () => {
    const { plan, utxos } = await planSend(c.api, c.address, c.pending, c.amount);
    return { plan, utxos, outputs: plan.outputCount as 1 | 2 | 3 };
  });
}

export function executeConsolidation(c: Common & { reviewedFee: number }) {
  return submitLoop(c, 'consolidate', null, c.reviewedFee, async () => {
    const [{ utxos }, ctx] = await Promise.all([c.api.utxos(c.address), c.api.status()]);
    const core = await getCore();
    const plan = await core.planConsolidation({ utxos, pendingInputSlots: pendingInputs(c.pending), ...ctx });
    if (feeLooksWrong(plan.fee, plan.inputCount, 1)) throw suspiciousFee();
    return { plan, utxos, outputs: 1 };
  });
}

/**
 * Move everything at an address (a gift) to `to`. `c.secretHex` is the gift's
 * secret, `c.address` the gift's address, and `c.pending` this wallet's own
 * pending list (so output slots already in use are avoided).
 */
export function executeSweep(c: Common & { to: string; reviewedFee: number; kind: 'claim' }) {
  return submitLoop(c, c.kind, c.to, c.reviewedFee, async () => {
    const { plan, utxos } = await planSweep(c.api, c.address, c.pending);
    return { plan, utxos, outputs: 1 };
  });
}

export async function planSweep(api: Api, address: string, pending: PendingTx[]) {
  const [{ utxos }, ctx] = await Promise.all([api.utxos(address), api.status()]);
  const core = await getCore();
  const plan = await core.planSweep({
    utxos,
    pendingInputSlots: pendingInputs(pending),
    activeSlotCount: ctx.activeSlotCount,
    logSlots: ctx.logSlots,
    relayFloor: ctx.relayFloor,
  });
  // A server-reported fee floor far above the network minimum would let fees
  // eat the gift: refuse instead (see gifts.sweepFeeTooHigh).
  const minimum = 5_000 + 100 * plan.inputCount + 700;
  if (plan.fee > Math.max(3 * minimum, 20_000)) {
    throw Object.assign(new Error('The network fee looks wrong. Check your wallet server in Settings.'), { code: 'fee_suspicious' });
  }
  return { plan, utxos };
}

/** Parano1d v2.1 activation height: proofs change format here (core/src/tx.rs). */
export const V2_1_ACTIVATION = 279_370;

/**
 * A payment the server called "confirmed" whose coins are still listed this
 * long afterwards is treated like a refused one (see settleConfirmed).
 */
export const CONFIRM_SETTLE_MS = 30 * 60_000;

/**
 * What to do with a record the server reported as confirmed.
 *
 * A server's word alone never frees coins: if it said "confirmed" without
 * relaying the payment and kept listing its coins, dropping the record would
 * let the next payment use other coins while it relays both later (a double
 * payment). So the record is dropped only once its coins are gone from the
 * coin list. If they are still listed after CONFIRM_SETTLE_MS, it becomes a
 * refusal: the coins are free again, but the next payment must reuse one of
 * them, so at most one of the two can ever go through.
 * Claims spend the gift's coins, not ours: those only wait for the history.
 */
export function settleConfirmed(
  p: PendingTx,
  liveCoins: ReadonlyMap<number, string>,
  listedInHistory: boolean,
  now: number,
): 'keep' | 'drop' | 'refuse' {
  if (!p.confirmedAt) return 'keep';
  const ours = p.kind !== 'claim';
  // The same coin, not just the same slot number (slots are reused for new coins).
  const stillListed = (s: number, i: number) =>
    liveCoins.has(s) && (p.inputIds?.[i] === undefined || liveCoins.get(s) === p.inputIds[i]);
  if (ours && p.inputSlots.some(stillListed)) {
    return now - p.confirmedAt > CONFIRM_SETTLE_MS ? 'refuse' : 'keep';
  }
  return listedInHistory || now - p.confirmedAt > 120_000 ? 'drop' : 'keep';
}

/** Codes after which a saved transaction can never confirm and its coins are free again. */
const DEAD = new Set(['inputs_spent', 'stale_anchor', 'fee_too_low', 'rejected', 'bad_request']);

/**
 * Decide what to do with one saved transaction. Pure apart from the API calls,
 * so the logic is easy to test.
 * - confirmed -> marked confirmedAt (the wallet drops it once history lists it)
 * - pending in mempool -> keep as submitted
 * - unknown -> re-send the identical intent; drop only if the node definitely refuses it
 */
export async function reconcileOne(api: Api, p: PendingTx, walletAddress?: string): Promise<PendingTx | null> {
  // Already confirmed: only waiting for the history to list it (see confirmedAt).
  if (p.confirmedAt) return p;
  const status = await api.tx(p.txid);
  if (status.status === 'confirmed') return { ...p, state: 'submitted', confirmedAt: Date.now(), confirmedHeight: status.height };
  if (status.status === 'pending') return p.state === 'submitted' ? p : { ...p, state: 'submitted' };
  try {
    await api.submit(p.intentHex, p.txid);
    return { ...p, state: 'submitted' };
  } catch (e) {
    if (e instanceof ApiError && !e.ambiguous && DEAD.has(e.code)) {
      if (walletAddress && p.kind !== 'claim') noteRefusedTx(walletAddress, p);
      return null;
    }
    return p;
  }
}
