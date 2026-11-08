import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ApiError, type Api, type NativePrepareBody } from './api';
import type { BuiltNativeAction, NativeAction, NativeActionReview } from './core';
import { ActionFeeChanged, executeNativeAction, reviewNativeAction, walletFeeOf } from './nativeActions';
import { checkRefusals, RefusedButSpent, resetRefusals, SubmitUnknown } from './send';
import type { PendingTx } from './storage';
import { BURN_WALLET_FEE, COLLECTION_WALLET_FEE, MINT_WALLET_FEE_PER_NFT } from './walletFee';

const ME = 'o1wrznmh6td3mgg9mu0a3kkxxn2lnfu827uykrnpaa90mex8su9zcs5sjxrk';
const H1 = 'ab'.repeat(32);
const H2 = 'cd'.repeat(32);
const COLL = 'c0'.repeat(32);
const ASSET = 'a'.repeat(64);

const create: NativeAction = { kind: 'createCollection', maximumItems: '100', metadataHash: H1 };
const mint: NativeAction = { kind: 'mintNfts', collectionId: COLL, metadataHashes: [H1, H2] };
const burn: NativeAction = { kind: 'burnToken', assetId: ASSET, units: '5000000' };

function review(a: NativeAction, over: Partial<NativeActionReview> = {}): NativeActionReview {
  const networkFee = over.networkFee ?? 12_200;
  const walletFee = over.walletFee ?? walletFeeOf(a);
  const base: NativeActionReview = {
    kind: a.kind === 'createCollection' ? 'create_collection' : a.kind === 'mintNfts' ? 'mint_nfts' : 'burn_token',
    collectionId: a.kind === 'createCollection' ? COLL : a.kind === 'mintNfts' ? a.collectionId : null,
    maximumItems: a.kind === 'createCollection' ? a.maximumItems : null,
    firstSerial: a.kind === 'mintNfts' ? '4' : null,
    lastSerial: a.kind === 'mintNfts' ? '5' : null,
    metadataHashes: a.kind === 'createCollection' ? [a.metadataHash] : a.kind === 'mintNfts' ? a.metadataHashes : [],
    assetId: a.kind === 'burnToken' ? a.assetId : null,
    units: a.kind === 'burnToken' ? a.units : null,
    redemption: a.kind === 'burnToken' ? 5_000 : 0,
    networkFee,
    walletFee,
    noidDebit: networkFee + walletFee,
    inputCount: 2,
    outputCount: 4,
    parentHeight: 290_000,
    parentId: 'b'.repeat(64),
    txid: 't1',
  };
  return { ...base, ...over };
}

function harness(action: NativeAction, opts: { submits?: ('ok' | 'lost' | 'rejected')[]; reviews?: NativeActionReview[]; built?: Partial<BuiltNativeAction> } = {}) {
  resetRefusals();
  const store = new Map<string, PendingTx>();
  const calls = { prepare: [] as NativePrepareBody[], build: 0, submit: [] as string[], built: [] as string[] };
  const reviews = opts.reviews ?? [];
  const api = {
    nativePrepare: async (b: NativePrepareBody) => {
      calls.prepare.push(b);
      return { plan: { any: 'thing' }, slotHints: [500], relayFloor: 0 };
    },
    submit: async (_hex: string, txid: string) => {
      calls.submit.push(txid);
      const b = opts.submits?.shift() ?? 'ok';
      if (b === 'lost') throw new ApiError('offline', 'lost');
      if (b === 'rejected') throw new ApiError('rejected', 'no', 422, false);
      return { txid };
    },
  } as unknown as Api;
  const core = {
    checkNativeAction: async () => reviews.shift() ?? review(action),
    buildNativeAction: async (): Promise<BuiltNativeAction> => {
      calls.build++;
      return {
        review: review(action),
        intentHex: 'ab',
        txid: 't1',
        noidInputs: [{ slotIndex: 7, creationId: '42' }],
        recordInputSlots: [8],
        recordInputs: [{ slotIndex: 8, creationId: '88' }],
        outputSlots: [500, 501, 502],
        proveMs: 10,
        ...opts.built,
      };
    },
  };
  const c = {
    api,
    secretHex: 'x',
    keyIndex: 0,
    address: ME,
    pending: [] as PendingTx[],
    record: (p: PendingTx) => void store.set(p.txid, p),
    discard: (txid: string) => void store.delete(txid),
    action,
    reviewed: review(action),
    itemLabel: 'Night Garden',
    core,
    onSent: (b: BuiltNativeAction) => void calls.built.push(b.txid),
    utxos: async () => [{ slotIndex: 7, value: 1_000_000, creationId: '42' }],
  };
  return { c, store, calls };
}

test('wallet fees: 0.05 per collection, 0.01 per NFT minted, 0.005 per burn', () => {
  assert.equal(walletFeeOf(create), COLLECTION_WALLET_FEE);
  assert.equal(walletFeeOf(mint), 2 * MINT_WALLET_FEE_PER_NFT);
  assert.equal(walletFeeOf(burn), BURN_WALLET_FEE);
  assert.deepEqual([COLLECTION_WALLET_FEE, MINT_WALLET_FEE_PER_NFT, BURN_WALLET_FEE], [50_000, 10_000, 5_000]);
});

test('review: exact planner requests, and plans that differ are refused', async () => {
  for (const [a, body] of [
    [create, { owner: ME, action: 'create_collection', maximumItems: '100', metadataHash: H1 }],
    [mint, { owner: ME, action: 'mint_nfts', collectionId: COLL, metadataHashes: [H1, H2] }],
    [burn, { owner: ME, action: 'burn_token', assetId: ASSET, units: '5000000' }],
  ] as const) {
    const h = harness(a);
    await reviewNativeAction(h.c.api, ME, [], a, h.c.core);
    assert.deepEqual(h.calls.prepare[0], body);
  }
  const bad: [NativeAction, NativeActionReview][] = [
    [create, review(create, { maximumItems: '101' })],
    [create, review(create, { metadataHashes: [H2] })],
    [create, review(create, { collectionId: null })],
    [create, review(create, { walletFee: 5_000, noidDebit: 17_200 })],
    [mint, review(mint, { metadataHashes: [H2, H1] })],
    [mint, review(mint, { collectionId: 'ff'.repeat(32) })],
    [mint, review(mint, { walletFee: MINT_WALLET_FEE_PER_NFT, noidDebit: 22_200 })],
    [burn, review(burn, { units: '1' })],
    [burn, review(burn, { kind: 'mint_nfts' })],
    [burn, review(burn, { networkFee: 900_000, noidDebit: 905_000 })],
  ];
  for (const [a, r] of bad) {
    const g = harness(a, { reviews: [r] });
    await assert.rejects(reviewNativeAction(g.c.api, ME, [], a, g.c.core), /not the one you asked for/, JSON.stringify(r));
  }
});

test('review: a plan built on a block the phone knows differently is refused', async () => {
  const h = harness(create);
  await assert.rejects(reviewNativeAction(h.c.api, ME, [], create, h.c.core, () => 'f'.repeat(64)), /different chain/);
});

test('execute: saved, details queued, then submitted, with the right kind and fees', async () => {
  for (const [a, kind] of [
    [create, 'collection'],
    [mint, 'mint'],
    [burn, 'burn'],
  ] as const) {
    const h = harness(a);
    const { pending } = await executeNativeAction(h.c);
    assert.equal(pending.state, 'submitted');
    assert.deepEqual(
      { kind: pending.kind, item: pending.item, to: pending.to, amount: pending.amount, walletFee: pending.walletFee },
      { kind, item: 'Night Garden', to: null, amount: 0, walletFee: walletFeeOf(a) },
    );
    assert.deepEqual(h.calls.built, ['t1']);
    assert.deepEqual(h.calls.submit, ['t1']);
  }
});

test('execute: a changed fee, collection or serial is never accepted silently', async () => {
  const fee = harness(create, { reviews: [review(create, { networkFee: 13_000 })] });
  await assert.rejects(executeNativeAction(fee.c), (e) => e instanceof ActionFeeChanged && e.review.noidDebit === 63_000);
  assert.equal(fee.calls.build, 0);
  const serial = harness(mint, { reviews: [review(mint, { firstSerial: '5', lastSerial: '6' })] });
  await assert.rejects(executeNativeAction(serial.c), (e) => e instanceof ActionFeeChanged);
  assert.equal(serial.calls.build, 0);
});

test('execute: a different build is not sent; a lost reply keeps the saved one', async () => {
  const diff = harness(burn, { built: { review: review(burn, { units: '1' }) } });
  await assert.rejects(executeNativeAction(diff.c), /different transaction/);
  assert.equal(diff.calls.submit.length, 0);
  assert.equal(diff.store.size, 0);
  assert.deepEqual(diff.calls.built, []);
  const refused = harness(create, { submits: ['rejected'] });
  await assert.rejects(executeNativeAction(refused.c), /no/);
  assert.deepEqual(refused.calls.built, []); // a refused transaction's details are never handed over

  const lost = harness(create, { submits: ['lost'] });
  await assert.rejects(executeNativeAction(lost.c), (e) => e instanceof SubmitUnknown && e.txid === 't1');
  assert.equal(lost.store.get('t1')?.state, 'submitting');
  // Its details were queued: the transaction may still go through.
  assert.deepEqual(lost.calls.built, ['t1']);
});

test('execute: a refused burn that spent no NOID still makes the next one reuse its token reserve', async () => {
  const noNoid = {
    noidInputs: [],
    recordInputSlots: [3, 2],
    recordInputs: [
      { slotIndex: 3, creationId: '33' },
      { slotIndex: 2, creationId: '22' },
    ],
  };
  const h = harness(burn, { submits: ['rejected'], built: noNoid });
  await assert.rejects(executeNativeAction(h.c));
  const scope = `burn:${ASSET}`;
  // A different reserve record: the first burn may have confirmed. Say so.
  assert.throws(() => checkRefusals(ME, [], [], Date.now(), 290_000, { slots: [9, 8], scope }), (e) => e instanceof RefusedButSpent && e.missing);
  // The same reserve record: only one of the two can ever confirm.
  assert.doesNotThrow(() => checkRefusals(ME, [], [], Date.now(), 290_000, { slots: [3, 5], ids: ['33', '55'], scope }));
  // The same slot holding a new record (the first burn confirmed and its new
  // reserve landed there): not the same record, so it may have gone through.
  assert.throws(() => checkRefusals(ME, [], [], Date.now(), 290_000, { slots: [3, 5], ids: ['99', '55'], scope }), (e) => e instanceof RefusedButSpent && e.missing);
  assert.throws(() => checkRefusals(ME, [], [], Date.now(), 290_000, { slots: [3, 5], scope }), (e) => e instanceof RefusedButSpent && e.missing, 'IDs unknown: not the same');
  // Plain NOID payments and other actions aren't blocked by it.
  assert.doesNotThrow(() => checkRefusals(ME, [{ slotIndex: 7, value: 1, creationId: '1' }], [7], Date.now(), 290_000));
  assert.doesNotThrow(() => checkRefusals(ME, [], [7], Date.now(), 290_000, { slots: [] }));
  assert.doesNotThrow(() => checkRefusals(ME, [], [], Date.now(), 290_000, { slots: [9], scope: `burn:${'b'.repeat(64)}` }));
});

test('background refusal of a burn that spent no NOID is remembered by its records', async () => {
  resetRefusals();
  const { reconcileOne } = await import('./send');
  const p: PendingTx = {
    txid: 'a'.repeat(64), kind: 'burn', state: 'submitting', intentHex: 'ab', to: null, amount: 0, fee: 1, inputSlots: [],
    recordSlots: [3, 2], refusalScope: `burn:${ASSET}`, outputSlots: [], createdAt: 0, builtAtHeight: 290_000,
  };
  const api = {
    tx: async () => ({ txid: p.txid, status: 'unknown' }),
    submit: async () => {
      throw new ApiError('rejected', 'no', 422, false);
    },
  } as unknown as Api;
  assert.equal(await reconcileOne(api, p, ME), null);
  assert.throws(() => checkRefusals(ME, [], [], Date.now(), 290_000, { slots: [9], scope: `burn:${ASSET}` }), /refused/);
});

test('execute: refuses while another transaction is unresolved', async () => {
  const h = harness(burn);
  h.c.pending = [{ txid: 'x', kind: 'send', state: 'submitting', intentHex: '', to: null, amount: 0, fee: 0, inputSlots: [], outputSlots: [], createdAt: 0 }];
  await assert.rejects(executeNativeAction(h.c), /still being checked/);
});
