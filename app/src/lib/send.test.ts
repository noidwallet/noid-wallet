import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ApiError, type Api } from './api';
import {
  checkRefusals,
  liveRefusalsFor,
  noteRefused,
  repeatReasons,
  RepeatUnconfirmed,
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
  STALE_ANCHOR_TEXT,
  steerToRefused,
  submitLoop,
  SubmitUnknown,
  type Refusal,
} from './send';
import { journalConfirmed, PaidButUnlisted, resetJournal, reviewJournal } from './sentJournal';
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
  // The refusal is NOT forgotten because the retry was accepted ("accepted"
  // is the server's word). While the retry holds the coin and has not
  // settled, other addresses can be paid; the same address has to wait.
  assert.equal(liveRefusalsFor('o1me').length, 1);
  const other = [{ slotIndex: 9, value: 5, creationId: '9' }, ...h.listed.utxos] as Utxo[];
  const pending = [res.pending];
  assert.doesNotThrow(() => checkRefusals('o1me', other, [9], Date.now(), 1, undefined, undefined, 'o1alice', pending));
  assert.throws(
    () => checkRefusals('o1me', other, [9], Date.now(), 1, undefined, undefined, 'o1to', pending),
    (e: unknown) => e instanceof RefusedButSpent && !e.missing && /has not settled/.test(e.message),
  );
  // The retry confirmed (the server says) and its coin is gone: the journal
  // accounts for the refused coin, so nothing is blocked. A second payment to
  // the same address is then a matter for the review screen's tick.
  journalConfirmed('o1me', { ...res.pending, confirmedAt: Date.now() }, true);
  const after = [{ slotIndex: 9, value: 5, creationId: '9' }] as Utxo[];
  assert.doesNotThrow(() => checkRefusals('o1me', after, [9], Date.now(), 1, undefined, undefined, 'o1to', []));
  const reasons = repeatReasons('o1me', 'o1to', [], after, Date.now(), 1);
  assert.deepEqual(reasons.map((r) => r.kind).sort(), ['confirmed', 'refused']);
  assert.deepEqual(repeatReasons('o1me', 'o1alice', [], after, Date.now(), 1), []);
  resetJournal();
});

test('refusal memory: a retry must share a coin with the refused payment', () => {
  resetRefusals();
  const h = harness(['rejected']);
  return assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /rejected/).then(() => {
    const utxos = [{ slotIndex: 7, value: 2_000_000, creationId: '700' }, { slotIndex: 8, value: 1, creationId: '800' }] as unknown as Utxo[];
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

  // The user allows payments although the coins vanished: the refusal is kept,
  // other addresses can be paid, the refused payment's own address can't.
  const other = [{ slotIndex: 9 }] as unknown as Utxo[];
  assert.throws(
    () => checkRefusals('o1me', other, [9], Date.now(), undefined, undefined, undefined, 'o1to'),
    (e: unknown) => e instanceof RefusedButSpent && e.sameRecipient,
    'never a second payment to the same address, allowed or not',
  );
  overrideRefusals('o1me');
  assert.equal(disk.length, 1, 'kept, not forgotten');
  assert.equal(disk[0]!.overridden, true);
  assert.doesNotThrow(() => checkRefusals('o1me', other, [9], Date.now(), undefined, undefined, undefined, 'o1someoneelse'));
  assert.doesNotThrow(() => checkRefusals('o1me', other, [9]), 'a transaction that pays nobody (combining coins)');
  assert.throws(
    () => checkRefusals('o1me', other, [9], Date.now(), undefined, undefined, undefined, 'o1to'),
    (e: unknown) => e instanceof RefusedButSpent && e.sameRecipient,
  );
  // Its coin is listed again (the server changed its story): it guards as before.
  const back = [{ slotIndex: 7, value: 2_000_000, creationId: '700' }, { slotIndex: 9, value: 5, creationId: '9' }] as Utxo[];
  assert.throws(() => checkRefusals('o1me', back, [9], Date.now(), undefined, undefined, undefined, 'o1someoneelse'), (e: unknown) => e instanceof RefusedButSpent && !e.missing);
  assert.doesNotThrow(() => checkRefusals('o1me', back, [7], Date.now(), undefined, undefined, undefined, 'o1to'), 'reusing the coin is always safe');
  assert.doesNotThrow(() => checkRefusals('o1me', other, [9], Date.now() + 13 * 3600_000, undefined, undefined, undefined, 'o1to'), 'lapsed');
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
  // A saved payment holding another coin in that slot does not account for it; one holding coin 700 does.
  const holds = (id: string) => [{ txid: 'p', kind: 'send', state: 'submitted', intentHex: '', to: 'o1x', amount: 1, fee: 1, inputSlots: [7], inputIds: [id], outputSlots: [], createdAt: 1 }] as PendingTx[];
  assert.throws(() => checkRefusals('o1me', refilled, [100], Date.now(), 2, undefined, undefined, 'o1alice', holds('999')), (e: unknown) => e instanceof RefusedButSpent && e.missing);
  assert.doesNotThrow(() => checkRefusals('o1me', refilled, [100], Date.now(), 2, undefined, undefined, 'o1alice', holds('700')));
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

test('dishonest server: a refused coin listed with another value is not that coin', async () => {
  // The refused payment spent coin 700 worth 2 NOID. The server now lists it
  // as dust, so a retry built from the false list would be invalid on the
  // real chain yet "share" the coin: it must not count as the same coin.
  const h = harness(['rejected']);
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /rejected/);
  const lied = [{ slotIndex: 7, value: 1, creationId: '700' }, { slotIndex: 9, value: 5_000_000, creationId: '9' }] as Utxo[];
  assert.throws(() => checkRefusals('o1me', lied, [7, 9], Date.now(), 2), (e: unknown) => e instanceof RefusedButSpent && e.missing);
  assert.equal(steerToRefused('o1me', lied, Date.now(), 2), null);
  const honest = [{ slotIndex: 7, value: 2_000_000, creationId: '700' }, { slotIndex: 9, value: 5_000_000, creationId: '9' }] as Utxo[];
  assert.doesNotThrow(() => checkRefusals('o1me', honest, [7], Date.now(), 2));
  resetRefusals();
});

test('dishonest server: an accepted payment that later "dies" never made the phone forget the first refusal', async () => {
  // tx1 spends coin A (slot 7) and is "refused" (the server keeps it).
  const h = harness(['stale', 'ok']);
  const A = { slotIndex: 7, value: 2_000_000, creationId: '700' };
  const C = { slotIndex: 8, value: 3_000_000, creationId: '800' };
  h.listed.utxos = [A, C] as Utxo[];
  let n = 0;
  h.common.forge = async () => {
    n++;
    // The retry (tx2) spends A and C.
    return { txid: `tx${n}`, intentHex: `a3${n}`, fee: 9000, amount: 1_000_000, walletFee: 0, change: 5, inputCount: n, outputCount: 2, inputSlots: n === 1 ? [7] : [7, 8], outputSlots: [1, 2], proveMs: 1 };
  };
  const build = async () => ({ utxos: h.listed.utxos, plan: { ...plan(), selectedSlots: n === 0 ? [7] : [7, 8] }, outputs: 2 as const });
  const res = await submitLoop(h.common, 'send', 'o1to', 9000, build);
  assert.equal(res.pending.txid, 'tx2');
  assert.equal(liveRefusalsFor('o1me').length, 1, 'the refusal of tx1 stays guarded although tx2 was accepted');

  // The server never relayed tx2 and now calls it dead.
  const api = { tx: async () => ({ txid: 'tx2', status: 'unknown' }), submit: async () => Promise.reject(new ApiError('rejected', 'x', 422)) } as unknown as Api;
  assert.equal(await reconcileOne(api, res.pending, 'o1me'), null);
  assert.equal(liveRefusalsFor('o1me').length, 2, 'tx1 and tx2');

  // The next payment must share a coin with BOTH. Spending only C would leave
  // tx1 (coin A) and the new payment (coin C) free to confirm together.
  assert.throws(() => checkRefusals('o1me', [A, C] as Utxo[], [8], Date.now(), 2), (e: unknown) => e instanceof RefusedButSpent && !e.missing);
  assert.doesNotThrow(() => checkRefusals('o1me', [A, C] as Utxo[], [7], Date.now(), 2));
  // And the plan is steered to the coin they have in common (A), not the larger C.
  assert.deepEqual(steerToRefused('o1me', [A, C] as Utxo[], Date.now(), 2), [8]);
  resetRefusals();
});

test('dishonest server: paying someone else in between does not open a second payment to the first address', async () => {
  resetJournal();
  // tx1{A} to X: valid, "refused", kept by the server.
  const A = { slotIndex: 7, value: 2_000_000, creationId: '700' };
  const D = { slotIndex: 9, value: 4_000_000, creationId: '900' };
  const h = harness(['rejected', 'ok']);
  h.listed.utxos = [A, D] as Utxo[];
  await assert.rejects(submitLoop(h.common, 'send', 'o1x', 9000, h.build), /rejected/);
  // The user pays Y. It reuses A; the server "accepts" it but made sure it can never be mined.
  const toY = await submitLoop(h.common, 'send', 'o1y', 9000, h.build);
  const pending = [toY.pending];
  // Retry to X while that one holds A: a payment from D alone could confirm next to tx1.
  assert.throws(
    () => checkRefusals('o1me', [A, D] as Utxo[], [9], Date.now(), 1, undefined, undefined, 'o1x', pending),
    (e: unknown) => e instanceof RefusedButSpent && /has not settled/.test(e.message),
  );
  // The server fake-confirms the payment to Y and hides A.
  journalConfirmed('o1me', { ...toY.pending, confirmedAt: Date.now() }, true);
  assert.doesNotThrow(() => checkRefusals('o1me', [D] as Utxo[], [9], Date.now(), 1, undefined, undefined, 'o1x', []));
  // Not blocked (an honest wallet looks exactly the same), but never silent:
  // the refused payment to X is pointed out and the send needs the tick.
  assert.deepEqual(repeatReasons('o1me', 'o1x', [], [D] as Utxo[], Date.now(), 1).map((r) => r.kind), ['refused']);
  h.listed.utxos = [D] as Utxo[];
  const build = async () => ({ utxos: h.listed.utxos, plan: { ...plan(), selectedSlots: [9] }, outputs: 2 as const });
  h.common.forge = async () => ({ txid: 'tx9', intentHex: 'a39', fee: 9000, amount: 1_000_000, walletFee: 0, change: 5, inputCount: 1, outputCount: 2, inputSlots: [9], outputSlots: [1, 2], proveMs: 1 });
  await assert.rejects(submitLoop(h.common, 'send', 'o1x', 9000, build), RepeatUnconfirmed);
  assert.equal(h.store.has('tx9'), false, 'nothing saved or sent without the tick');
  const ok = await submitLoop({ ...h.common, acknowledgedRepeat: true }, 'send', 'o1x', 9000, build);
  assert.equal(ok.pending.state, 'submitted');
  resetJournal();
  resetRefusals();
});

test('honest: a refusal, then a retry whose reply is lost and which confirms, does not lock the address out', async () => {
  resetJournal();
  const h = harness(['rejected', 'lost']);
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /rejected/);
  const lost = await submitLoop(h.common, 'send', 'o1to', 9000, h.build).catch((e) => e);
  assert.ok(lost instanceof SubmitUnknown);
  const saved = h.store.get(lost.txid)!;
  // It reached the network after all and confirmed; its coin is spent.
  journalConfirmed('o1me', { ...saved, state: 'submitted', confirmedAt: Date.now() }, true);
  const rest = [{ slotIndex: 9, value: 5_000_000, creationId: '9' }] as Utxo[];
  assert.doesNotThrow(() => checkRefusals('o1me', rest, [9], Date.now(), 1, undefined, undefined, 'o1to', []));
  assert.ok(repeatReasons('o1me', 'o1to', [], rest, Date.now(), 1).length > 0, 'a second payment there needs the tick');
  resetJournal();
  resetRefusals();
});

test('a server-reported height can never keep a guard alive past a week', () => {
  const r: Refusal = { address: 'o1me', slots: [7], at: 0, height: Number.MAX_SAFE_INTEGER - 1000 };
  assert.equal(refusalLive(r, 6 * 24 * 3600_000, 5), true);
  assert.equal(refusalLive(r, 7 * 24 * 3600_000, 5), false);
});

test('a refusal is written down before the dead record is discarded', async () => {
  const h = harness(['rejected']);
  let disk: Refusal[] = [];
  setRefusalStore({ load: () => disk, save: (r) => (disk = [...r]) });
  h.common.discard = () => {
    throw new Error('disk full');
  };
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), /disk full/);
  assert.equal(disk.length, 1, 'the refusal survived the failed write');
  assert.equal(disk[0]!.to, 'o1to');
  resetRefusals();
});

test('saved refusals with malformed new fields load without them', () => {
  resetRefusals();
  setRefusalStore({
    load: () => [{ address: 'o1me', slots: [7], ids: ['1'], values: ['x'], to: 5, overridden: 'yes', at: Date.now() } as unknown as Refusal, { address: 'o1me' } as unknown as Refusal],
    save: () => {},
  });
  const live = liveRefusalsFor('o1me');
  assert.equal(live.length, 1);
  assert.equal(live[0]!.values, undefined);
  assert.equal(live[0]!.to, undefined);
  assert.equal(live[0]!.overridden, undefined);
  noteRefused('o1me', [9], 1, { ids: ['3'], values: [5], to: 'o1x' });
  assert.deepEqual(liveRefusalsFor('o1me')[1]!.values, [5]);
  resetRefusals();
});

test('dishonest server: after a fake "confirmed" is taken back, a second payment to that address is not signed', async () => {
  resetJournal();
  const h = harness(['ok', 'ok', 'ok']);
  // First payment to o1to: accepted, "confirmed", coin hidden, listed in history, record dropped.
  const first = await submitLoop(h.common, 'send', 'o1to', 9000, h.build);
  const confirmed = { ...first.pending, confirmedAt: Date.now(), confirmedHeight: 5 };
  journalConfirmed('o1me', confirmed, true);
  // The server removes the history row and shows another coin instead.
  h.listed.utxos = [{ slotIndex: 7, value: 2_000_000, creationId: '701' }] as Utxo[];
  reviewJournal('o1me', h.listed.utxos, { items: [], nextBefore: null });
  const forged = h.calls.forge;
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), PaidButUnlisted);
  assert.equal(h.store.size, 1, 'nothing new was saved or sent');
  // The same without the history trick: never silent either.
  reviewJournal('o1me', h.listed.utxos, { items: [{ txid: first.pending.txid, height: 5 }], nextBefore: null });
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), RepeatUnconfirmed);
  reviewJournal('o1me', h.listed.utxos, { items: [], nextBefore: null });
  assert.equal(h.calls.submit.length, 1);
  assert.equal(h.calls.forge, forged + 2);
  // Paying someone else is not a double payment.
  const other = await submitLoop(h.common, 'send', 'o1alice', 9000, h.build);
  assert.equal(other.pending.state, 'submitted');
  resetJournal();
});

test('a refusal saved by 1.3.1 (no payee) counts for any address in the reminder', () => {
  resetJournal();
  resetRefusals();
  setRefusalStore({ load: () => [{ address: 'o1me', slots: [7], ids: ['700'], at: Date.now(), height: 1 }], save: () => {} });
  // Its coin was spent by a payment of this phone that the server called confirmed.
  journalConfirmed('o1me', { txid: 'pp', kind: 'send', state: 'submitted', intentHex: '', to: 'o1y', amount: 1, fee: 1, inputSlots: [7], inputIds: ['700'], outputSlots: [], createdAt: Date.now(), confirmedAt: Date.now() }, true);
  const coins = [{ slotIndex: 9, value: 5, creationId: '9' }] as Utxo[];
  assert.doesNotThrow(() => checkRefusals('o1me', coins, [9], Date.now(), 1, undefined, undefined, 'o1anyone', []));
  assert.deepEqual(repeatReasons('o1me', 'o1anyone', [], coins, Date.now(), 1).map((r) => r.kind), ['refused']);
  resetJournal();
  resetRefusals();
});

test('honest: a refusal half spent by a confirmed payment does not force every later payment through its small coin', () => {
  resetJournal();
  resetRefusals();
  // The refused payment spent coins 7 (100) and 8 (1). A later payment reused 7 and confirmed.
  noteRefused('o1me', [7, 8], 1, { ids: ['70', '80'], values: [100, 1], to: 'o1x', amount: 50 });
  journalConfirmed('o1me', { txid: 'pp', kind: 'send', state: 'submitted', intentHex: '', to: 'o1x', amount: 50, fee: 1, inputSlots: [7], inputIds: ['70'], inputValues: [100], outputSlots: [], createdAt: Date.now(), confirmedAt: Date.now() }, true);
  const coins = [
    { slotIndex: 8, value: 1, creationId: '80' },
    { slotIndex: 9, value: 60, creationId: '90' },
    { slotIndex: 10, value: 500, creationId: '100' },
  ] as Utxo[];
  assert.equal(steerToRefused('o1me', coins, Date.now(), 1), null, 'nothing is steered to the leftover coin');
  assert.doesNotThrow(() => checkRefusals('o1me', coins, [9], Date.now(), 1, undefined, undefined, 'o1alice', []));
  assert.doesNotThrow(() => checkRefusals('o1me', coins, [9], Date.now(), 1, undefined, undefined, 'o1x', []));
  assert.ok(repeatReasons('o1me', 'o1x', [], coins, Date.now(), 1).some((r) => r.kind === 'refused'), 'the same address still gets the reminder');
  resetJournal();
  resetRefusals();
});

test('a gift card is never held up by the reminder (it goes to a new address each time)', async () => {
  resetJournal();
  resetRefusals();
  const h = harness(['ok']);
  // A refusal saved by 1.3.1 whose coin is gone counts for any address in the reminder...
  setRefusalStore({ load: () => [{ address: 'o1me', slots: [3], ids: ['30'], at: Date.now(), height: 1, overridden: true }], save: () => {} });
  await assert.rejects(submitLoop(h.common, 'send', 'o1to', 9000, h.build), RepeatUnconfirmed);
  // ...but not for funding a gift, whose screen has no reminder to tick.
  const gift = await submitLoop(h.common, 'gift', 'o1giftaddress', 9000, h.build);
  assert.equal(gift.pending.state, 'submitted');
  resetRefusals();
});

test('a collection, mint or burn saved by 1.3.1 (no action key) counts for any action of its kind', () => {
  resetJournal();
  resetRefusals();
  const old = [{ txid: 'm1', kind: 'mint', state: 'submitted', intentHex: '', to: null, amount: 0, fee: 1, inputSlots: [7], outputSlots: [], createdAt: Date.now(), item: 'Minted 1 NFT' }] as PendingTx[];
  assert.equal(repeatReasons('o1me', null, old, [], Date.now(), 1, 'mint:abc:def').length, 1);
  assert.equal(repeatReasons('o1me', null, old, [], Date.now(), 1, 'burn:abc').length, 0);
  journalConfirmed('o1me', { ...old[0]!, confirmedAt: Date.now() }, true);
  assert.equal(repeatReasons('o1me', null, [], [], Date.now(), 1, 'mint:abc:def').length, 1);
  assert.equal(repeatReasons('o1me', 'o1x', [], [], Date.now(), 1).length, 0);
  resetJournal();
});

test('epoch change: after two "new block" refusals in a row the phone waits for the next block, then sends', async () => {
  const h = harness(['stale', 'stale', 'ok'], 143);
  const waits: number[] = [];
  const stages: string[] = [];
  let polls = 0;
  // The chain moves on at the third look.
  (h.common.api as unknown as { status: () => Promise<{ height: number }> }).status = async () => ({ height: ++polls >= 3 ? 144 : 143 });
  const res = await submitLoop(
    { ...h.common, wait: async (ms: number) => void waits.push(ms), onStage: (s: string) => void stages.push(s) },
    'send',
    'o1to',
    9000,
    h.build,
  );
  assert.equal(h.calls.forge, 3, 'each try is built again from fresh data');
  assert.equal(res.pending.txid, 'tx3');
  assert.deepEqual([...h.store.values()].map((p) => [p.txid, p.state]), [['tx3', 'submitted']], 'the refused ones are gone');
  // A short pause after the first refusal; after the second, a look every 3 s until the height moves, then 2 s more.
  assert.deepEqual(waits, [400, 3000, 3000, 3000, 2000]);
  assert.ok(stages.includes('waiting'), 'and the screen says it is waiting for the next block');
});

test('epoch change: refused three times, nothing is kept and the message says what to do', async () => {
  const h = harness(['stale', 'stale', 'stale'], 143);
  const waits: number[] = [];
  // A server that never reports a new block (or cannot be reached) only costs time, and a bounded amount.
  (h.common.api as unknown as { status: () => Promise<{ height: number }> }).status = async () => {
    throw new Error('offline');
  };
  await assert.rejects(
    submitLoop({ ...h.common, wait: async (ms: number) => void waits.push(ms) }, 'send', 'o1to', 9000, h.build),
    (e: Error) => e instanceof ApiError && e.code === 'stale_anchor' && e.message === STALE_ANCHOR_TEXT && !e.ambiguous,
  );
  assert.equal(h.calls.forge, 3);
  assert.equal(h.store.size, 0, 'no record of a payment that was never sent');
  assert.equal(waits.reduce((a, b) => a + b, 0), 400 + 45_000 + 2000, 'at most 45 s of waiting, then one last try');
  assert.equal(liveRefusalsFor('o1me').length > 0, true, 'and each refusal is still remembered');
});

test('a single "new block" refusal is retried at once, as before', async () => {
  const h = harness(['stale', 'ok'], 143);
  const waits: number[] = [];
  await submitLoop({ ...h.common, wait: async (ms: number) => void waits.push(ms) }, 'send', 'o1to', 9000, h.build);
  assert.deepEqual(waits, [400]);
});
