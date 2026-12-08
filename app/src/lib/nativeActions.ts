// NFT collections, minting and token burns (NOID 1.3). Same flow and safety
// rules as token and NFT sends (lib/nativeSend.ts): the server's plan is
// checked by the core, the review is computed on the phone, the transaction
// is saved before it is sent and only ever re-sent as the identical bytes,
// a refusal is remembered, and a fee that changed after review is never
// charged silently.
import { ApiError, type Api, type NativePrepareBody } from './api';
import type { BuiltNativeAction, NativeAction, NativeActionRequest, NativeActionReview, Utxo } from './core';
import { checkRefusals, feeLooksWrong, hasUnresolvedSend, noteRefused, RefusedButSpent, repeatReasons, RepeatUnconfirmed, SubmitUnknown, type Stage } from './send';
import { checkJournal } from './sentJournal';
import type { PendingTx } from './storage';
import { BURN_WALLET_FEE, COLLECTION_WALLET_FEE, MINT_WALLET_FEE_PER_NFT } from './walletFee';

type ActionCore = {
  checkNativeAction: (owner: string, request: NativeActionRequest, pendingOutputSlots: number[]) => Promise<NativeActionReview>;
  buildNativeAction: (secretHex: string, keyIndex: number, request: NativeActionRequest, pendingOutputSlots: number[]) => Promise<BuiltNativeAction>;
};

async function realCore(): Promise<ActionCore> {
  return (await import('./core')).core;
}

/** The plan changed what the user pays after review: show the new review. */
export class ActionFeeChanged extends Error {
  constructor(readonly review: NativeActionReview) {
    super('The network fee changed while sending. Review the new fee.');
  }
}

export function walletFeeOf(a: NativeAction): number {
  if (a.kind === 'createCollection') return COLLECTION_WALLET_FEE;
  if (a.kind === 'mintNfts') return MINT_WALLET_FEE_PER_NFT * a.metadataHashes.length;
  return BURN_WALLET_FEE;
}

function body(owner: string, a: NativeAction): NativePrepareBody {
  if (a.kind === 'createCollection') return { owner, action: 'create_collection', maximumItems: a.maximumItems, metadataHash: a.metadataHash };
  if (a.kind === 'mintNfts') return { owner, action: 'mint_nfts', collectionId: a.collectionId, metadataHashes: a.metadataHashes };
  return { owner, action: 'burn_token', assetId: a.assetId, units: a.units };
}

const pendingOutputs = (pending: PendingTx[]) => pending.flatMap((p) => p.outputSlots);
const pendingInputs = (pending: PendingTx[]) => new Set(pending.flatMap((p) => p.inputSlots));

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Belt and braces on top of the core's checks: the review is what was asked. */
export function reviewMatches(r: NativeActionReview, a: NativeAction): boolean {
  if (r.walletFee !== walletFeeOf(a) || r.noidDebit !== r.networkFee + r.walletFee) return false;
  if (feeLooksWrong(r.networkFee, r.inputCount, r.outputCount)) return false;
  if (a.kind === 'createCollection') {
    return r.kind === 'create_collection' && r.maximumItems === a.maximumItems && sameList(r.metadataHashes, [a.metadataHash]) && !!r.collectionId;
  }
  if (a.kind === 'mintNfts') {
    return r.kind === 'mint_nfts' && r.collectionId === a.collectionId && sameList(r.metadataHashes, a.metadataHashes);
  }
  return r.kind === 'burn_token' && r.assetId === a.assetId && r.units === a.units;
}

/** Get a plan from the server and the phone's own review of it. */
export async function reviewNativeAction(
  api: Api,
  owner: string,
  pending: PendingTx[],
  action: NativeAction,
  core?: ActionCore,
  knownBlockId?: (height: number) => string | null,
): Promise<{ request: NativeActionRequest; review: NativeActionReview }> {
  const prepared = await api.nativePrepare(body(owner, action));
  const request: NativeActionRequest = { plan: prepared.plan, action, slotHints: prepared.slotHints, relayFloor: prepared.relayFloor };
  const review = await (core ?? (await realCore())).checkNativeAction(owner, request, pendingOutputs(pending));
  if (!reviewMatches(review, action)) {
    throw new Error('The transaction your wallet server prepared is not the one you asked for, so nothing was signed.');
  }
  const known = knownBlockId?.(review.parentHeight);
  if (known && known !== review.parentId) {
    throw new Error('Your wallet server prepared this on a different chain than the one your phone checked, so nothing was signed. See Settings, Chain check.');
  }
  return { request, review };
}

export interface NativeActionOpts {
  api: Api;
  secretHex: string;
  keyIndex: number;
  address: string;
  pending: PendingTx[];
  record: (p: PendingTx) => Promise<void> | void;
  discard: (txid: string) => Promise<void> | void;
  action: NativeAction;
  reviewed: NativeActionReview;
  /** Shown in Activity: "Created collection Night Garden". */
  itemLabel: string;
  /** The user ticked "I mean to do this again" on the review (send.repeatReasons). */
  acknowledgedRepeat?: boolean;
  onStage?: (stage: Stage, attempt: number) => void;
  /**
   * Called once the network has the transaction, or may have it (a lost
   * reply): the moment its details can be handed over for publishing.
   */
  onSent?: (built: BuiltNativeAction) => void;
  knownBlockId?: (height: number) => string | null;
  /** Test hooks. */
  core?: ActionCore;
  utxos?: () => Promise<Utxo[]>;
}

/**
 * What an action does, in a form that is the same for every attempt at it:
 * minting these NFTs into a collection, burning a token, creating a
 * collection. Doing the same thing twice is what must not happen
 * unnoticed (lib/send.ts repeatReasons): these pay nobody, so there is no
 * address to go by.
 */
export function actionKey(a: NativeAction): string {
  // Any second collection counts: a retry with a typo fixed is still the same intent.
  if (a.kind === 'createCollection') return 'collection:new';
  // The same NFTs into the same collection (a series of different NFTs is not a repeat).
  if (a.kind === 'mintNfts') return `mint:${a.collectionId}:${a.metadataHashes.join(',')}`;
  return `burn:${a.assetId}`;
}

const PENDING_KIND: Record<NativeAction['kind'], PendingTx['kind']> = { createCollection: 'collection', mintNfts: 'mint', burnToken: 'burn' };

export async function executeNativeAction(c: NativeActionOpts): Promise<{ built: BuiltNativeAction; pending: PendingTx }> {
  if (hasUnresolvedSend(c.pending)) {
    throw new Error('Your last transaction is still being checked. Wait until it shows as sent or failed.');
  }
  const core = c.core ?? (await realCore());
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    c.onStage?.(attempt === 0 ? 'preparing' : 'retrying', attempt);
    const { request, review } = await reviewNativeAction(c.api, c.address, c.pending, c.action, core, c.knownBlockId);
    if (review.noidDebit !== c.reviewed.noidDebit) throw new ActionFeeChanged(review);
    // A mint or new collection gets its serials and ID from the plan: those
    // must also be the reviewed ones (the details are published for them).
    if (review.collectionId !== c.reviewed.collectionId || review.firstSerial !== c.reviewed.firstSerial) {
      throw new ActionFeeChanged(review);
    }
    // A burn must not pay out less than the review showed.
    if (review.redemption < c.reviewed.redemption) throw new ActionFeeChanged(review);

    c.onStage?.('forging', attempt);
    const built = await core.buildNativeAction(c.secretHex, c.keyIndex, request, pendingOutputs(c.pending));
    const b = built.review;
    if (!reviewMatches(b, c.action) || b.noidDebit !== review.noidDebit || b.txid !== review.txid || built.txid !== review.txid) {
      throw new Error('The wallet built a different transaction than the one you reviewed, so it was not sent. Try again.');
    }
    const noidSlots = built.noidInputs.map((i) => i.slotIndex);
    const noidIds = built.noidInputs.map((i) => i.creationId);
    const recordSlots = built.recordInputs.map((i) => i.slotIndex);
    const recordIds = built.recordInputs.map((i) => i.creationId);
    const scope = c.action.kind === 'burnToken' ? `burn:${c.action.assetId}` : undefined;
    const key = actionKey(c.action);
    const locked = pendingInputs(c.pending);
    if (noidSlots.some((s) => locked.has(s))) {
      throw new Error('This would reuse NOID from a payment that hasn’t confirmed yet. Try again in a minute.');
    }
    const utxos = c.utxos ? await c.utxos() : (await c.api.utxos(c.address)).utxos;
    try {
      checkRefusals(c.address, utxos, noidSlots, Date.now(), b.parentHeight, { slots: recordSlots, ids: recordIds, scope }, noidIds, null, c.pending);
      checkJournal(c.address, null, Date.now(), b.parentHeight, key);
      // The same collection, mint or burn this phone already signed and that
      // could still go through: never a second one without the user's tick.
      const repeats = repeatReasons(c.address, null, c.pending, utxos, Date.now(), b.parentHeight, key);
      if (!c.acknowledgedRepeat && repeats.length) throw new RepeatUnconfirmed(repeats);
    } catch (e) {
      if (!(e instanceof RefusedButSpent) || !e.plain) throw e;
      throw new RefusedButSpent(
        e.missing,
        e.missing
          ? 'Your last transaction was reported as refused, but what it used has changed since. It may have gone through. Wait a few minutes and look again before trying once more.'
          : 'Your last transaction was refused a short while ago. To be safe, the next one must reuse the same NOID, and the one your server prepared doesn’t. Try again in a few minutes; if it keeps happening, in about 12 hours.',
      );
    }

    const record: PendingTx = {
      txid: built.txid,
      kind: PENDING_KIND[c.action.kind],
      item: c.itemLabel,
      state: 'submitting',
      intentHex: built.intentHex,
      to: null,
      amount: 0,
      fee: b.networkFee,
      walletFee: b.walletFee,
      inputSlots: noidSlots,
      recordSlots,
      recordIds,
      ...(scope ? { refusalScope: scope } : {}),
      action: key,
      inputIds: noidIds,
      outputSlots: built.outputSlots,
      createdAt: Date.now(),
      builtAtHeight: b.parentHeight,
    };
    await c.record(record);

    c.onStage?.('submitting', attempt);
    try {
      await c.api.submit(built.intentHex, built.txid);
    } catch (e) {
      if (!(e instanceof ApiError) || e.ambiguous) {
        // It may still go through: its details are queued all the same.
        c.onSent?.(built);
        throw new SubmitUnknown(built.txid);
      }
      // Remembered first: a failed file write below must not lose the refusal.
      noteRefused(c.address, noidSlots, b.parentHeight, { ids: noidIds, records: recordSlots, recordIds, scope, to: null, action: key, txid: built.txid, item: c.itemLabel });
      await c.discard(built.txid);
      lastError = e;
      if (!e.retryable) throw e;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      continue;
    }
    const sent: PendingTx = { ...record, state: 'submitted' };
    await c.record(sent);
    c.onSent?.(built);
    return { built, pending: sent };
  }
  throw lastError instanceof Error ? lastError : new Error('The transaction could not be sent. Try again.');
}
