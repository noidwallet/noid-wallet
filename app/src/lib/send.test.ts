import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ApiError, type Api } from './api';
import {
  checkRefusals,
  clearRefusals,
  feeLooksWrong,
  hasUnresolvedSend,
  overrideRefusals,
  reconcileOne,
  RefusedButSpent,
  refusalLive,
  resetRefusals,
  V2_1_ACTIVATION,
  setRefusalStore,
  settleConfirmed,
  CONFIRM_SETTLE_MS,
  steerToRefused,
  submitLoop,
  SubmitUnknown,
  type Refusal,
} from './send';
import type { BuiltTx, SendPlan, Utxo } from './core';
import type { PendingTx } from './storage';
import { WALLET_FEE_ADDRESS } from './walletFee';

const plan = (fee = 9000, walletFee = 0): SendPlan => ({
  amount: 1_000_000,
  walletFee,
  fee,
  totalSpend: 1_000_000 + fee,
  inputCount: 1,
  outputCount: 2,
  change: 5,
  spendable: 2_000_000,
  selectedSlots: [7],
  feeBreakdown: { base: 5000, input: 100, output: 1400, stateGrowth: 2500, requiredTotal: fee, burned: 2500 },
});

function harness(submitBehaviour: ('ok' | 'lost' | 'stale' | 'spent' | 'rejected')[], height = 1) {
  resetRefusals();
  const store = new Map<string, PendingTx>();
  const calls = { forge: 0, submit: [] as string[] };
  let n = 0;
  const api = {
    prepare: async () => ({ epochAnchorHex: '00'.repeat(32), slotHints: [1, 2], height, activeSlotCount: 0, logSlots: 24, relayFloor: 5000 }),
    submit: async (_hex: string, txid: string) => {
      calls.submit.push(txid);
      const b = submitBehaviour.shift();
      if (b === 'lost') throw new ApiError('offline', 'lost');
      if (b === 'stale') throw new ApiError('stale_anchor', 'new block', 422, true);
      if (b === 'spent') throw new ApiError('inputs_spent', 'spent', 422, false);
      if (b === 'rejected') throw new ApiError('rejected', 'The network rejected the transaction.', 422, false);
      return { txid };
    },
  } as unknown as Api;
  const common = {
    api,
    secretHex: 'x',
    keyIndex: 0,
    address: 'o1me',
    pending: [] as PendingTx[],
    record: (p: PendingTx) => void store.set(p.txid, p),
    discard: (txid: string) => void store.delete(txid),
    forge: async (): Promise<BuiltTx> => {
      calls.forge++;
      n++;
      return {
        txid: `tx${n}`,
        intentHex: `a3${n}`,
        fee: 9000,
        amount: 1_000_000,
        walletFee: 0,
        change: 5,
        inputCount: 1,
        outputCount: 2,
        inputSlots: [7],
        outputSlots: [1, 2],
        proveMs: 1,
      };
    },
  };
  const listed = { utxos: [{ slotIndex: 7, value: 2_000_000, creationId: '700' }] as Utxo[] };
  const build = async () => ({ utxos: listed.utxos, plan: plan(), outputs: 2 as const });
  return { store, calls, common, build, listed };
}

test('lost reply: keeps the saved tx, never builds a second one', async () => {
  const h = harness(['lost']);
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), SubmitUnknown);
  assert.equal(h.calls.forge, 1);
  assert.deepEqual([...h.store.values()].map((p) => [p.txid, p.state]), [['tx1', 'submitting']]);
  assert.ok(hasUnresolvedSend([...h.store.values()]));
});

test('new sends are blocked while one is unresolved', async () => {
  const h = harness(['ok']);
  h.common.pending = [{ txid: 'tx0', state: 'submitting' } as PendingTx];
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /still being checked/);
  assert.equal(h.calls.forge, 0);
});

test('clear refusal (new block) discards and rebuilds; only the accepted tx is kept', async () => {
  const h = harness(['stale', 'ok']);
  const res = await submitLoop(h.common, 'send', 'o1to', 9000, h.build);
  assert.equal(h.calls.forge, 2);
  assert.equal(res.pending.txid, 'tx2');
  assert.deepEqual([...h.store.values()].map((p) => [p.txid, p.state]), [['tx2', 'submitted']]);
});

test('permanent refusal is not retried', async () => {
  const h = harness(['spent']);
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /spent/);
  assert.equal(h.calls.forge, 1);
  assert.equal(h.store.size, 0);
});

test('fee changed after review stops before forging', async () => {
  const h = harness(['ok']);
  await assert.rejects(
    submitLoop(h.common, 'send', 'o1to', 8000, h.build),
    (e: Error) => e.name === 'Error' && /fee changed/.test(e.message),
  );
  assert.equal(h.calls.forge, 0);
});

test('reconcile: resend the identical intent, drop only on definite refusal', async () => {
  const saved = { txid: 'abc', state: 'submitting', intentHex: 'a3ff' } as PendingTx;
  const sent: string[] = [];
  const mk = (status: string, submit: () => Promise<unknown>) =>
    ({
      tx: async () => ({ txid: 'abc', status }),
      submit: async (hex: string) => {
        sent.push(hex);
        return submit();
      },
    }) as unknown as Api;

  // Confirmed: kept (marked) until the history lists it, so it never vanishes from Activity.
  const confirmed = await reconcileOne(mk('confirmed', async () => ({})), saved);
  assert.equal(confirmed?.state, 'submitted');
  assert.ok(confirmed?.confirmedAt);
  // Once marked, no more network calls and no re-sends.
  const noCalls = { tx: async () => assert.fail('no status check'), submit: async () => assert.fail('no re-send') } as unknown as Api;
  assert.equal(await reconcileOne(noCalls, confirmed!), confirmed);
  assert.equal((await reconcileOne(mk('pending', async () => ({})), saved))?.state, 'submitted');
  assert.equal((await reconcileOne(mk('unknown', async () => ({ txid: 'abc' })), saved))?.state, 'submitted');
  assert.deepEqual(sent, ['a3ff']);
  assert.equal(
    await reconcileOne(mk('unknown', async () => Promise.reject(new ApiError('inputs_spent', 'x', 422))), saved),
    null,
  );
  assert.equal(
    (await reconcileOne(mk('unknown', async () => Promise.reject(new ApiError('offline', 'x'))), saved))?.state,
    'submitting',
  );
  assert.equal(
    (await reconcileOne(mk('unknown', async () => Promise.reject(new ApiError('busy', 'x', 422))), saved))?.state,
    'submitting',
  );
});

test('dishonest server: a "refused" payment whose coins vanish blocks the next one', async () => {
  const h = harness(['rejected', 'ok']);
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /rejected/);
  // The server now hides coin 7, as if the "refused" payment had gone through.
  h.listed.utxos = [{ slotIndex: 9, value: 5_000_000 }] as unknown as Utxo[];
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), RefusedButSpent);
});

test('honest refusal: coins still listed and reused, so the retry is allowed', async () => {
  const h = harness(['rejected', 'ok']);
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /rejected/);
  const res = await submitLoop(h.common, 'send', 'o1to', 9000, h.build);
  assert.equal(res.pending.state, 'submitted');
  // Once a payment sharing those coins went out, the memory is cleared.
  checkRefusals('o1me', [], []);
});

test('refusal memory: a retry must share a coin with the refused payment', () => {
  resetRefusals();
  const h = harness(['rejected']);
  return assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /rejected/).then(() => {
    const utxos = [{ slotIndex: 7, creationId: '700' }, { slotIndex: 8, creationId: '800' }] as unknown as Utxo[];
    assert.throws(
      () => checkRefusals('o1me', utxos, [8]),
      (e: unknown) => e instanceof RefusedButSpent && !e.missing,
      'coins still there but unused: no override offered',
    );
    assert.throws(() => checkRefusals('o1me', [{ slotIndex: 8, creationId: '800' }] as unknown as Utxo[], [8]), (e: unknown) => e instanceof RefusedButSpent && e.missing);
    assert.doesNotThrow(() => checkRefusals('o1me', utxos, [7, 8]));
    assert.doesNotThrow(() => checkRefusals('o1other', [], [1]), 'other addresses unaffected');
    assert.throws(() => checkRefusals('o1me', [], [], Date.now() + 31 * 60_000), RefusedButSpent, 'still guarded after 30 min');
    assert.throws(() => checkRefusals('o1me', [], [], Date.now() + 11 * 3600_000), RefusedButSpent, 'still guarded after 11 hours');
    assert.doesNotThrow(() => checkRefusals('o1me', [], [], Date.now() + 13 * 3600_000), 'expires without a known height');
  });
});

test('refusal memory: every reason counts, survives a restart, lasts until the epoch is over', async () => {
  // A server can claim "coins already spent" while relaying the payment anyway.
  const h = harness(['spent']);
  let disk: Refusal[] = [];
  setRefusalStore({ load: () => disk, save: (r) => (disk = [...r]) });
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /spent/);
  assert.equal(disk.length, 1, 'saved to disk');
  assert.equal(disk[0]!.height, 1, 'with the height it was built at');

  // App restarted: memory reloads from disk and still blocks a payment that avoids coin 7.
  resetRefusals();
  setRefusalStore({ load: () => disk, save: (r) => (disk = [...r]) });
  assert.throws(() => checkRefusals('o1me', [{ slotIndex: 9 }] as unknown as Utxo[], [9]), RefusedButSpent);

  // At least 12 hours; longer while the next epoch (144 blocks) isn't over.
  const r = disk[0]!;
  assert.equal(refusalLive(r, r.at + 13 * 3600_000, 200), true, 'next epoch not over');
  assert.equal(refusalLive(r, r.at + 13 * 3600_000, 288), false, 'two epochs on');
  assert.equal(refusalLive(r, r.at + 11 * 3600_000, 10_000), true, 'a server height can never cut the 12 hours short');
  assert.equal(refusalLive(r, r.at + 13 * 3600_000), false, 'no height: 12 hours');

  // The user checked Activity and allows the payment.
  overrideRefusals('o1me');
  assert.deepEqual(disk, []);
  assert.doesNotThrow(() => checkRefusals('o1me', [{ slotIndex: 9 }] as unknown as Utxo[], [9]));
  resetRefusals();
});

test('fee sanity cap: never above the network worst case or a busy relay floor, plus a margin', () => {
  // 1 input, recipient + wallet fee + change at normal load.
  assert.equal(feeLooksWrong(9_700, 1, 3), false);
  // Full network load (pressure 8) for 1 input, 4 outputs: 5000 + 100 + 2800 + 3 * 20000.
  assert.equal(feeLooksWrong(67_900 + 20_000, 1, 4), false);
  // A busy relay floor is flat: allowed up to 0.1 NOID (+ margin) for any shape.
  assert.equal(feeLooksWrong(120_000, 3, 2), false);
  assert.equal(feeLooksWrong(120_001, 3, 2), true);
  // A big amount no longer allows a big fee (it used to allow 5%).
  assert.equal(feeLooksWrong(300_000, 1, 3), true);
  // Large consolidation.
  assert.equal(feeLooksWrong(5_000 + 100 * 64 + 700, 64, 1), false);
  assert.equal(feeLooksWrong(-1, 1, 1), true);
  assert.equal(feeLooksWrong(1.5, 1, 1), true);
});

test('a send with a wallet fee forges the fee output and records it', async () => {
  const h = harness(['ok']);
  let forged: Record<string, unknown> = {};
  const res = await submitLoop(
    {
      ...h.common,
      forge: async (a) => {
        forged = a;
        return { ...(await h.common.forge()), walletFee: 5_000, outputCount: 3 };
      },
    },
    'send',
    'o1them',
    9000,
    async () => ({ utxos: h.listed.utxos, plan: plan(9000, 5_000), outputs: 3 as const }),
  );
  assert.equal(forged.walletFee, 5_000);
  assert.equal(forged.walletFeeTo, WALLET_FEE_ADDRESS);
  assert.equal(res.pending.walletFee, 5_000);
});

test('refusal memory: the next plan is steered to start from a refused coin', () => {
  resetRefusals();
  let disk: Refusal[] = [{ address: 'o1me', slots: [7], at: Date.now(), height: 1 }];
  setRefusalStore({ load: () => disk, save: (r) => (disk = [...r]) });
  const utxos = [
    { slotIndex: 7, value: 500, creationId: '1' },
    { slotIndex: 8, value: 900, creationId: '2' },
    { slotIndex: 9, value: 500, creationId: '3' },
    { slotIndex: 10, value: 100, creationId: '4' },
  ] as Utxo[];
  assert.deepEqual(steerToRefused('o1me', utxos, Date.now(), 2), [8, 9], 'skip coins as large as the refused one');
  assert.equal(steerToRefused('o1other', utxos), null);
  assert.equal(steerToRefused('o1me', utxos.slice(1)), null, 'refused coin gone: nothing to steer, the check reports it');
  resetRefusals();
});

test('refusal memory: a new coin in the slot of a refused coin is not that coin', async () => {
  // Payment A spent coin 700 in slot 7. The server says "refused" but relays it.
  const h = harness(['rejected']);
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /rejected/);
  // A confirms, freeing slot 7, and the server pays a small coin into it (creation ID 999).
  const refilled = [
    { slotIndex: 7, value: 101_000_000, creationId: '999' },
    ...Array.from({ length: 5 }, (_, i) => ({ slotIndex: 100 + i, value: 100_000_000, creationId: String(500 + i) })),
  ] as Utxo[];
  assert.throws(
    () => checkRefusals('o1me', refilled, [7, 100, 101], Date.now(), 2),
    (e: unknown) => e instanceof RefusedButSpent && e.missing,
    'the refused coin is gone, whatever now sits in its slot',
  );
  // Nothing is steered towards the newcomer either.
  assert.equal(steerToRefused('o1me', refilled, Date.now(), 2), null);
  // A native transaction that names the refused slot with another creation ID doesn't share it.
  const stillThere = [{ slotIndex: 7, value: 2_000_000, creationId: '700' }] as Utxo[];
  assert.throws(() => checkRefusals('o1me', stillThere, [7], Date.now(), 2, undefined, ['999']), (e: unknown) => e instanceof RefusedButSpent && !e.missing);
  assert.doesNotThrow(() => checkRefusals('o1me', stillThere, [7], Date.now(), 2, undefined, ['700']));
  assert.doesNotThrow(() => checkRefusals('o1me', [{ slotIndex: 7, value: 2_000_000, creationId: '0700' }] as Utxo[], [7], Date.now(), 2, undefined, ['700']), 'same number, other spelling');
  // A payment spending another coin in that slot doesn't lift the memory; one spending coin 700 does.
  clearRefusals('o1me', { slots: [7], ids: ['999'] });
  assert.throws(() => checkRefusals('o1me', refilled, [100], Date.now(), 2), RefusedButSpent);
  clearRefusals('o1me', { slots: [7], ids: ['700'] });
  assert.doesNotThrow(() => checkRefusals('o1me', refilled, [100], Date.now(), 2));
  resetRefusals();
});

test('refusal memory: refusals saved by older versions (no creation IDs) still compare by slot', () => {
  resetRefusals();
  let disk: Refusal[] = [
    { address: 'o1me', slots: [7], at: Date.now(), height: 1 },
    // A malformed ID list is ignored, never trusted.
    { address: 'o1me', slots: [8], ids: ['1', '2'], at: Date.now(), height: 1 } as Refusal,
  ];
  setRefusalStore({ load: () => disk, save: (r) => (disk = [...r]) });
  const utxos = [
    { slotIndex: 7, value: 5, creationId: '70' },
    { slotIndex: 8, value: 5, creationId: '80' },
  ] as Utxo[];
  assert.doesNotThrow(() => checkRefusals('o1me', utxos, [7, 8]));
  assert.throws(() => checkRefusals('o1me', utxos.slice(1), [8]), (e: unknown) => e instanceof RefusedButSpent && e.missing);
  resetRefusals();
});

test('v2.1 upgrade race: a proof refused right at activation is built again once', async () => {
  const h = harness(['rejected', 'ok'], V2_1_ACTIVATION - 2);
  const res = await submitLoop(h.common, 'send', 'o1to', 9000, h.build);
  assert.equal(res.pending.state, 'submitted');
  assert.equal(h.calls.forge, 2);
  // Far from activation, a refusal is final as before.
  const far = harness(['rejected', 'ok'], 1);
  await assert.rejects(submitLoop(far.common, 'send', 'o1to', 9000, far.build), /rejected/);
  assert.equal(far.calls.forge, 1);
  resetRefusals();
});

test('a server saying "confirmed" never frees coins that are still listed', () => {
  const base: PendingTx = {
    txid: 'a'.repeat(64),
    kind: 'send',
    state: 'submitted',
    intentHex: 'a3',
    to: 'o1x',
    amount: 1,
    fee: 1,
    inputSlots: [7, 8],
    outputSlots: [9],
    createdAt: 0,
    confirmedAt: 1_000_000,
  };
  const t = base.confirmedAt!;
  const coins = (...c: [number, string][]) => new Map(c);
  // Coins gone and history lists it: drop.
  assert.equal(settleConfirmed(base, coins([1, '5']), true, t + 1), 'drop');
  // Coins gone, history lagging: keep for up to two minutes, then drop.
  assert.equal(settleConfirmed(base, coins(), false, t + 60_000), 'keep');
  assert.equal(settleConfirmed(base, coins(), false, t + 121_000), 'drop');
  // Coins still listed, even with a history row: keep (its coins stay locked).
  assert.equal(settleConfirmed(base, coins([8, '3']), true, t + 121_000), 'keep');
  // Still listed long after: becomes a refusal, so the next payment must reuse them.
  assert.equal(settleConfirmed(base, coins([8, '3']), true, t + CONFIRM_SETTLE_MS + 1), 'refuse');
  // With known coin ids, a new coin that reused slot 8 is not mistaken for the spent one.
  const withIds = { ...base, inputIds: ['2', '3'] };
  assert.equal(settleConfirmed(withIds, coins([8, '3']), true, t + 1), 'keep');
  assert.equal(settleConfirmed(withIds, coins([8, '99']), true, t + 1), 'drop');
  // A gift claim spends the gift's coins, never ours: only waits for history.
  assert.equal(settleConfirmed({ ...base, kind: 'claim' }, coins([8, '3']), true, t + 1), 'drop');
  // Not confirmed: nothing to settle.
  assert.equal(settleConfirmed({ ...base, confirmedAt: undefined }, coins(), true, t), 'keep');
});
