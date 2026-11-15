import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CoinMismatch, dropReplaced, MAX_PER_ROUND, noteRound, PROOF_TTL_MS, ProofShapeError, proveCoins, REPROVE_MS, STUCK_ROUNDS, summarize, toProve, type ProveDeps, type Records, type RoundReport, type Suspects, type UnprovenLog } from './coinProofs';
import type { Utxo } from './core';

const ME = 'o1wrznmh6td3mgg9mu0a3kkxxn2lnfu827uykrnpaa90mex8su9zcs5sjxrk';
const coins: Utxo[] = [
  { slotIndex: 9, value: 500, creationId: '9223372036854775809' },
  { slotIndex: 4, value: 1_000, creationId: '42' },
];

/** A fake node + core: proofs echo the asked slots, at block 300 (`b300`). */
function deps(over: Partial<ProveDeps> = {}) {
  const asked: number[][] = [];
  let syncs = 0;
  const syncedTo: number[] = [];
  const d: ProveDeps = {
    slotProofs: async (indices) => {
      asked.push(indices);
      return { proofs: [{ slots: indices.map((i) => ({ slot_index: i })) }] };
    },
    verify: async (proof, indices) => ({
      status: 'proven',
      height: 300,
      blockId: 'b300',
      checked: false,
      slots: indices.map((i) => {
        const u = coins.find((c) => c.slotIndex === i)!;
        return { slotIndex: i, value: u.value, creationId: u.creationId, owner: ME, empty: false };
      }),
    }),
    syncChain: async (height) => {
      syncs++;
      syncedTo.push(height);
    },
    checked: () => true,
    utxos: async () => coins,
    ...over,
  };
  return { d, asked, syncs: () => syncs, syncedTo };
}

test('prove: asks for unproven coins in slot order, records what the proofs show', async () => {
  const { d, asked } = deps();
  const r = await proveCoins(d, ME, coins, new Map(), new Map(), 1_000);
  assert.deepEqual(asked, [[4, 9]]);
  assert.deepEqual(r.get(9), { creationId: '9223372036854775809', value: 500, height: 300, blockId: 'b300', at: 1_000 });
  // Proven already: nothing asked again. A coin that changed (new creation id) is asked again.
  const again = deps();
  await proveCoins(again.d, ME, coins, r, new Map(), 1_000 + REPROVE_MS);
  assert.deepEqual(again.asked, []);
  // Old proofs are asked again (a coin spent since must not stay proven).
  const later = deps();
  await proveCoins(later.d, ME, coins, r, new Map(), 1_001 + REPROVE_MS);
  assert.deepEqual(later.asked, [[4, 9]]);
  const moved = [{ ...coins[0]!, creationId: '7' }, coins[1]!];
  const third = deps({ verify: async (_p, idx) => ({ status: 'proven', height: 301, blockId: 'b301', checked: false, slots: idx.map((i) => ({ slotIndex: i, value: 500, creationId: '7', owner: ME, empty: false })) }) });
  const r2 = await proveCoins(third.d, ME, moved, r, new Map(), 1_000);
  assert.deepEqual(third.asked, [[9]]);
  assert.equal(r2.get(9)!.creationId, '7');
  // Coins no longer listed are forgotten.
  const r3 = await proveCoins(deps().d, ME, [coins[1]!], r, new Map(), 1_000);
  assert.deepEqual([...r3.keys()], [4]);
});

test('prove: a coin the State contradicts, still listed, is a lie; one spent meanwhile is not', async () => {
  const lying = deps({
    verify: async (_p, idx) => ({ status: 'proven', height: 300, blockId: 'b300', checked: true, slots: idx.map((i) => ({ slotIndex: i, value: i === 9 ? 5 : 1_000, creationId: i === 9 ? '9223372036854775809' : '42', owner: ME, empty: false })) }),
  });
  await assert.rejects(proveCoins(lying.d, ME, coins, new Map()), (e) => e instanceof CoinMismatch && e.coins.length === 1 && e.coins[0]!.slotIndex === 9);
  // Someone else's coin, or an empty slot: also refused.
  for (const slot of [{ owner: 'o1s32s5m9ughjv2ktvxm8m7y0gmu0swys5t0ufkdnyhv02nudc23cqg7y34s', empty: false }, { owner: '', empty: true }]) {
    const other = deps({ verify: async (_p, idx) => ({ status: 'proven', height: 300, blockId: 'b300', checked: true, slots: idx.map((i) => ({ slotIndex: i, value: coins.find((c) => c.slotIndex === i)!.value, creationId: coins.find((c) => c.slotIndex === i)!.creationId, ...slot })) }) });
    await assert.rejects(proveCoins(other.d, ME, coins, new Map()), CoinMismatch);
  }
  // Spent between the list and the proof: the fresh list no longer has it. Fine, and nothing recorded for it.
  const spent = deps({
    verify: async (_p, idx) => ({ status: 'proven', height: 300, blockId: 'b300', checked: true, slots: idx.map((i) => (i === 9 ? { slotIndex: 9, value: 0, creationId: '0', owner: '', empty: true } : { slotIndex: 4, value: 1_000, creationId: '42', owner: ME, empty: false })) }),
    utxos: async () => [coins[1]!],
  });
  const r = await proveCoins(spent.d, ME, coins, new Map());
  assert.deepEqual([...r.keys()], [4]);
});

test('prove: a re-proof that contradicts an old record drops it, even if the coin was spent meanwhile', async () => {
  const old: Records = new Map([[9, { creationId: '9223372036854775809', value: 500, height: 290, blockId: 'b290', at: 0 }]]);
  const spent = deps({
    verify: async (_p, idx) => ({ status: 'proven', height: 300, blockId: 'b300', checked: true, slots: idx.map((i) => (i === 9 ? { slotIndex: 9, value: 0, creationId: '0', owner: '', empty: true } : { slotIndex: 4, value: 1_000, creationId: '42', owner: ME, empty: false })) }),
    utxos: async () => [coins[1]!],
  });
  const r = await proveCoins(spent.d, ME, coins, old, new Map(), REPROVE_MS + 1);
  assert.equal(r.has(9), false);
});

test('prove: an unknown block means catch up once, then no verdict; answers must match the question', async () => {
  let calls = 0;
  const behind = deps({
    verify: async () => {
      calls++;
      return { status: 'unknown_block', height: 310, phoneTip: 305 };
    },
  });
  const r = await proveCoins(behind.d, ME, coins, new Map());
  assert.equal(calls, 2);
  assert.equal(behind.syncs(), 1);
  assert.deepEqual(behind.syncedTo, [310], 'catches up to the proof, not just the earlier tip');
  assert.equal(r.size, 0, 'no verdict, nothing recorded');
  for (const proofs of [[{ slots: [{ slot_index: 4 }] }], [{ slots: [{ slot_index: 9 }, { slot_index: 4 }] }], [{ slots: [{ slot_index: 4 }, { slot_index: 9 }, { slot_index: 11 }] }], [{ nope: 1 }]]) {
    const bad = deps({ slotProofs: async () => ({ proofs }) });
    await assert.rejects(proveCoins(bad.d, ME, coins, new Map()), ProofShapeError, JSON.stringify(proofs));
  }
  // A proof that fails in the core fails the round.
  const broken = deps({ verify: async () => Promise.reject(Object.assign(new Error('x'), { code: 'proof_invalid' })) });
  await assert.rejects(proveCoins(broken.d, ME, coins, new Map()), /x/);
});

test('summary: proven only in blocks the phone counts as checked; replaced blocks are proven again', () => {
  const records: Records = new Map([
    [4, { creationId: '42', value: 1_000, height: 300, blockId: 'b300', at: 0 }],
    [9, { creationId: '9223372036854775809', value: 500, height: 310, blockId: 'b310', at: 0 }],
  ]);
  const checked = (h: number, id: string) => (h <= 302 ? id === 'b300' || id === `b${h}` : null);
  assert.deepEqual(summarize(coins, records, checked, 0), { coins: 2, proven: 1, provenValue: 1_000, waiting: 1, unproven: 0, blocks: [300, 300] });
  const replaced = (h: number) => (h === 300 ? false : null);
  assert.deepEqual(summarize(coins, records, replaced, 0), { coins: 2, proven: 0, provenValue: 0, waiting: 1, unproven: 1, blocks: null });
  assert.deepEqual([...dropReplaced(records, replaced).keys()], [9]);
  // A record for a different coin in the same slot doesn't count.
  assert.equal(summarize([{ ...coins[1]!, creationId: '43' }], records, () => true, 0).proven, 0);
  // Big wallets: at most MAX_PER_ROUND per round.
  const many = Array.from({ length: 300 }, (_, i) => ({ slotIndex: 1_000 - i, value: 1, creationId: String(i) }));
  const first = toProve(many, new Map(), 0);
  assert.equal(first.length, MAX_PER_ROUND);
  assert.ok(first.every((v, k) => k === 0 || v > first[k - 1]!));
});

test('expiry: an old proof stops counting even if the re-proof never comes', () => {
  const records: Records = new Map([[4, { creationId: '42', value: 1_000, height: 300, blockId: 'b300', at: 0 }]]);
  assert.equal(summarize([coins[1]!], records, () => true, PROOF_TTL_MS).proven, 1);
  assert.equal(summarize([coins[1]!], records, () => true, PROOF_TTL_MS + 1).proven, 0);
  assert.ok(REPROVE_MS < PROOF_TTL_MS, 'asked again before it stops counting');
});

/** A node whose State has slot 9 empty (the server's coin there is made up). */
const emptyNine = (idx: number[]) => ({
  status: 'proven' as const,
  height: 300,
  blockId: 'b300',
  checked: true,
  slots: idx.map((i) => (i === 9 ? { slotIndex: 9, value: 0, creationId: '0', owner: '', empty: true } : { slotIndex: 4, value: 1_000, creationId: '42', owner: ME, empty: false })),
});

test('suspects: a coin hidden while checked keeps coming back contradicted: a lie', async () => {
  const suspects: Suspects = new Map();
  const hiding = () => deps({ verify: async (_p, idx) => emptyNine(idx), utxos: async () => [coins[1]!] /* hidden from the fresh list */ });
  await proveCoins(hiding().d, ME, coins, new Map(), suspects, 0);
  assert.deepEqual(suspects.get(9), { creationId: '9223372036854775809', strikes: 0 });
  // Listed again: proven again at once (even with a record on file), still
  // contradicted, hidden again: one strike (a reorg could do this once).
  const records: Records = new Map([[9, { creationId: '9223372036854775809', value: 500, height: 299, blockId: 'b299', at: 1 }]]);
  const second = hiding();
  await proveCoins(second.d, ME, coins, records, suspects, 1);
  assert.ok(second.asked[0]!.includes(9), 'the suspect was asked about');
  assert.equal(suspects.get(9)?.strikes, 1);
  // Back a third time and still contradicted: no more benefit of the doubt.
  await assert.rejects(proveCoins(hiding().d, ME, coins, new Map(), suspects, 2), CoinMismatch);
});

test('suspects: listed again, contradicted, and still listed on the fresh list: a lie at once', async () => {
  const suspects: Suspects = new Map([[9, { creationId: '9223372036854775809', strikes: 0 }]]);
  const d = deps({ verify: async (_p, idx) => emptyNine(idx) }); // fresh list still has it
  await assert.rejects(proveCoins(d.d, ME, coins, new Map(), suspects, 0), CoinMismatch);
});

test('suspects: a coin a reorg brought back is proven and cleared, not an alarm', async () => {
  const suspects: Suspects = new Map([[9, { creationId: '9223372036854775809', strikes: 1 }]]);
  const back = deps(); // the State holds it again
  const r = await proveCoins(back.d, ME, coins, new Map(), suspects, 0);
  assert.equal(r.get(9)?.creationId, '9223372036854775809');
  assert.equal(suspects.size, 0);
});

test('no verdict for an old proof or a competing block at the tip', async () => {
  for (const status of ['stale', 'other_block'] as const) {
    let calls = 0;
    const d = deps({
      verify: async () => {
        calls++;
        return { status, height: 290, phoneTip: 300 };
      },
    });
    const r = await proveCoins(d.d, ME, coins, new Map(), new Map(), 0);
    assert.equal(r.size, 0, status);
    assert.equal(calls, 1, `${status}: no catch-up retry`);
  }
});

test('re-proof: the previous proof keeps counting while the new block waits', async () => {
  const old: Records = new Map([[4, { creationId: '42', value: 1_000, height: 290, blockId: 'b290', at: 0 }]]);
  const checked = (h: number) => (h <= 292 ? true : null);
  const d = deps({ checked }); // new proofs land at 300, not yet checked
  const later = REPROVE_MS + 1;
  const r = await proveCoins(d.d, ME, [coins[1]!], old, new Map(), later);
  assert.equal(r.get(4)?.height, 300);
  assert.deepEqual(r.get(4)?.prev, { height: 290, blockId: 'b290', at: 0 });
  // No dip: still proven, in block 290, until 300 counts.
  assert.deepEqual(summarize([coins[1]!], r, checked, later).proven, 1);
  assert.deepEqual(summarize([coins[1]!], r, checked, later).blocks, [290, 290]);
  // Once 300 counts, it is the one shown.
  assert.deepEqual(summarize([coins[1]!], r, () => true, later).blocks, [300, 300]);
  // The previous proof still expires on time.
  assert.equal(summarize([coins[1]!], r, checked, PROOF_TTL_MS + 1).proven, 0);
  // If the old block was replaced, the fallback goes and only the new proof remains.
  const replaced = (h: number) => (h === 290 ? false : null);
  assert.equal(dropReplaced(r, replaced).get(4)?.prev, undefined);
  assert.equal(dropReplaced(r, replaced).get(4)?.height, 300);
});

test('partial answers: the server proves the first slots and names the rest', async () => {
  const part = deps({ slotProofs: async (indices) => ({ proofs: [{ slots: [{ slot_index: indices[0] }] }], rest: indices.slice(1) }) });
  const r = await proveCoins(part.d, ME, coins, new Map(), new Map(), 0);
  assert.deepEqual([...r.keys()], [4]);
  const wrongRest = deps({ slotProofs: async (indices) => ({ proofs: [{ slots: [{ slot_index: indices[0] }] }], rest: [77] }) });
  await assert.rejects(proveCoins(wrongRest.d, ME, coins, new Map(), new Map(), 0), ProofShapeError);
  const noRest = deps({ slotProofs: async (indices) => ({ proofs: [{ slots: [{ slot_index: indices[0] }] }] }) });
  await assert.rejects(proveCoins(noRest.d, ME, coins, new Map(), new Map(), 0), ProofShapeError);
});

test('stuck notice: per coin, only in rounds that asked about it, and hard to game', () => {
  const fakeA = { slotIndex: 50, value: 9, creationId: '50' };
  const fakeB = { slotIndex: 51, value: 9, creationId: '51' };
  const real = coins[1]!;
  const proven: Records = new Map([[4, { creationId: '42', value: 1_000, height: 300, blockId: 'b300', at: 0 }]]);
  const yes = () => true;
  const all = new Set([4, 50, 51]);

  // A coin the server never gets proven: noticed after STUCK_ROUNDS rounds.
  let log: UnprovenLog = new Map();
  const r1 = [1, 2, 3].map((n) => noteRound(log, n, [real, fakeA], proven, yes, all, 0));
  assert.deepEqual(r1, [false, false, true]);
  assert.equal(STUCK_ROUNDS, 3);

  // Alternating one and two made-up coins doesn't reset it.
  log = new Map();
  const lists = [[real, fakeA], [real, fakeA, fakeB], [real, fakeA]];
  assert.deepEqual(lists.map((l, n) => noteRound(log, n + 1, l, proven, yes, all, 0)), [false, false, true]);

  // Hiding the made-up coin every third round doesn't reset it either.
  log = new Map();
  const hidden = [[real, fakeA], [real, fakeA], [real], [real, fakeA]];
  assert.deepEqual(hidden.map((l, n) => noteRound(log, n + 1, l, proven, yes, all, 0)), [false, false, false, true]);

  // A big wallet: coins not asked about yet (per-round cap) don't count.
  log = new Map();
  const askedA = new Set([4]);
  assert.deepEqual([1, 2, 3, 4].map((n) => noteRound(log, n, [real, fakeA], proven, yes, askedA, 0)), [false, false, false, false]);

  // Waiting coins (block not deep enough yet) are on their way, not stuck.
  log = new Map();
  const waitingRec: Records = new Map([[50, { creationId: '50', value: 9, height: 310, blockId: 'b310', at: 0 }]]);
  assert.deepEqual([1, 2, 3, 4].map((n) => noteRound(log, n, [fakeA], waitingRec, () => null, all, 0)), [false, false, false, false]);

  // Proven at last: the notice clears; gone for good: forgotten.
  log = new Map();
  [1, 2, 3].forEach((n) => noteRound(log, n, [fakeA], new Map(), yes, all, 0));
  const nowProven: Records = new Map([[50, { creationId: '50', value: 9, height: 300, blockId: 'b300', at: 0 }]]);
  assert.equal(noteRound(log, 4, [fakeA], nowProven, yes, all, 0), false);
  log = new Map();
  [1, 2, 3].forEach((n) => noteRound(log, n, [fakeA], new Map(), yes, all, 0));
  assert.equal(noteRound(log, 3 + 11, [real], proven, yes, all, 0), false, 'forgotten after FORGET_ROUNDS absent');
});

test('round report: what the answer covered, what got no verdict, what vanished, what failed', async () => {
  const seen: RoundReport[] = [];
  const report = (r: RoundReport) => seen.push(r);

  // The server proves one slot and defers the other without need (one small
  // piece, not four full ones): the deferred coin counts as unanswered.
  const part = deps({ report, slotProofs: async (idx) => ({ proofs: [{ slots: [{ slot_index: idx[0] }] }], rest: idx.slice(1) }) });
  await proveCoins(part.d, ME, coins, new Map(), new Map(), 0);
  assert.deepEqual(seen.pop(), { covered: [4, 9], noVerdict: [9], vanished: [], failed: false });

  // A big wallet, cut exactly as the server does: four full pieces (here by
  // segments: 8 per piece), the rest deferred for real, so not counted.
  const spread = Array.from({ length: 40 }, (_, k) => ({ slotIndex: k * 65_536 + 1, value: 1, creationId: String(k + 1) }));
  const fair = deps({
    report,
    slotProofs: async (idx) => ({ proofs: [0, 1, 2, 3].map((p) => ({ slots: idx.slice(p * 8, p * 8 + 8).map((i) => ({ slot_index: i })) })), rest: idx.slice(32) }),
    verify: async (_p, idx) => ({ status: 'proven', height: 300, blockId: 'b300', checked: true, slots: idx.map((i) => ({ slotIndex: i, value: 1, creationId: String((i - 1) / 65_536 + 1), owner: ME, empty: false })) }),
  });
  await proveCoins(fair.d, ME, spread, new Map(), new Map(), 0);
  const fairReport = seen.pop()!;
  assert.equal(fairReport.covered.length, 32);
  assert.deepEqual(fairReport.noVerdict, []);
  // The same wallet with a fourth piece one slot short: deferring wasn't needed.
  const short = deps({
    report,
    slotProofs: async (idx) => ({ proofs: [0, 1, 2, 3].map((p) => ({ slots: idx.slice(p * 8, p * 8 + (p === 3 ? 7 : 8)).map((i) => ({ slot_index: i })) })), rest: idx.slice(31) }),
    verify: fair.d.verify,
  });
  await proveCoins(short.d, ME, spread, new Map(), new Map(), 0);
  assert.equal(seen.pop()!.noVerdict.length, 40 - 31);

  // An old proof: covered, no verdict.
  const stale = deps({ report, verify: async () => ({ status: 'stale', height: 290, phoneTip: 300 }) });
  await proveCoins(stale.d, ME, coins, new Map(), new Map(), 0);
  assert.deepEqual(seen.pop(), { covered: [4, 9], noVerdict: [4, 9], vanished: [], failed: false });

  // A failed request: everything asked counts, as failed.
  const down = deps({ report, slotProofs: async () => Promise.reject(new Error('offline')) });
  await assert.rejects(proveCoins(down.d, ME, coins, new Map(), new Map(), 0), /offline/);
  assert.deepEqual(seen.pop(), { covered: [4, 9], noVerdict: [4, 9], vanished: [], failed: true });

  // A contradicted coin that vanished from the fresh list.
  const hide = deps({ report, verify: async (_p, idx) => emptyNine(idx), utxos: async () => [coins[1]!] });
  await proveCoins(hide.d, ME, coins, new Map(), new Map(), 0);
  assert.deepEqual(seen.pop(), { covered: [4, 9], noVerdict: [], vanished: [9], failed: false });

  // Nothing to ask: no report at all (a quiet round counts for nothing).
  const all: Records = new Map(coins.map((u) => [u.slotIndex, { creationId: u.creationId, value: u.value, height: 300, blockId: 'b300', at: 0 }]));
  await proveCoins(deps({ report }).d, ME, coins, all, new Map(), 1);
  assert.equal(seen.length, 0);
});
