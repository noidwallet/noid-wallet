import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkRefusals, liveRefusalsFor, noteRefusedTx, RefusedButSpent, resetRefusals, withdrawRefusal } from './send';
import {
  checkJournal,
  journalConfirmed,
  journalFailed,
  journalFor,
  journalToAsk,
  journalRows,
  journalSpent,
  NEVER_LISTED_MS,
  notListed,
  PaidButUnlisted,
  recentPaymentsTo,
  recentSame,
  REOPEN_AFTER_MS,
  resetJournal,
  reviewJournal,
  setJournalStore,
  VOUCH_EVERY_MS,
  type SentEntry,
} from './sentJournal';
import type { PendingTx } from './storage';

const ME = 'o1me';
const BOB = 'o1bob';
const T = 1_800_000_000_000;

const paid = (over: Partial<PendingTx> = {}): PendingTx => ({
  txid: 'aa',
  kind: 'send',
  state: 'submitted',
  intentHex: 'a3',
  to: BOB,
  amount: 100_000_000,
  fee: 9000,
  walletFee: 250_000,
  inputSlots: [7],
  inputIds: ['700'],
  inputValues: [150_000_000],
  outputSlots: [1, 2],
  createdAt: T,
  builtAtHeight: 1000,
  confirmedAt: T + 60_000,
  confirmedHeight: 1002,
  ...over,
});

const row = (txid: string, height: number) => ({ txid, height });

test('journal: a payment the server called confirmed is remembered, on disk, until it can no longer be mined', () => {
  resetJournal();
  let disk: SentEntry[] = [];
  setJournalStore({ load: () => disk, save: (j) => (disk = [...j]) });
  journalConfirmed(ME, paid(), true);
  assert.equal(disk.length, 1);
  assert.equal(disk[0]!.fate, 'confirmed');
  assert.equal(disk[0]!.wasListed, true);

  // App restarted.
  resetJournal();
  setJournalStore({ load: () => disk, save: (j) => (disk = [...j]) });
  assert.equal(recentPaymentsTo(ME, BOB, T + 3600_000).length, 1, 'the review screen can point out a second payment');
  assert.equal(recentPaymentsTo(ME, 'o1alice', T + 3600_000).length, 0);
  assert.equal(recentPaymentsTo('o1otherwallet', BOB, T + 3600_000).length, 0);

  // 12 hours on, with the chain two epochs further: it can't be mined any more.
  reviewJournal(ME, [], { items: [row('aa', 1002)], nextBefore: null }, T + 13 * 3600_000, 1000 + 2 * 144);
  assert.deepEqual(disk, []);
  // A claim pays this wallet from a gift: nothing to guard.
  journalConfirmed(ME, paid({ kind: 'claim', txid: 'cc' }), true);
  assert.deepEqual(journalFor(ME), []);
  resetJournal();
});

test('dishonest server: a fake "confirmed" whose history row is taken away is still shown, and blocks a second payment to that address', () => {
  resetJournal();
  // The server accepted tx aa without relaying it, called it confirmed, hid
  // its coin and listed it in history: the wallet dropped its saved record.
  journalConfirmed(ME, paid(), true);
  const fakeCoins = [{ slotIndex: 90, value: 250_000_000, creationId: '9000' }];
  assert.deepEqual(reviewJournal(ME, fakeCoins, { items: [row('aa', 1002)], nextBefore: null }, T + 120_000), []);
  assert.equal(notListed(journalRows(ME, T + 120_000)[0]!, T + 120_000), false);
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 120_000));

  // Now the server removes the row and shows the old balance with made-up coins.
  assert.deepEqual(reviewJournal(ME, fakeCoins, { items: [], nextBefore: null }, T + 300_000), []);
  const rows = journalRows(ME, T + 300_000);
  assert.equal(rows.length, 1, 'Activity still shows what the phone sent');
  assert.equal(notListed(rows[0]!, T + 300_000), true, 'and says the server does not list it');
  assert.throws(() => checkJournal(ME, BOB, T + 300_000), PaidButUnlisted, 'no second payment to Bob while the first can still arrive');
  assert.doesNotThrow(() => checkJournal(ME, 'o1alice', T + 300_000), 'other addresses can be paid');
  assert.doesNotThrow(() => checkJournal(ME, null, T + 300_000), 'combining coins pays nobody');

  // A failed history call says nothing either way.
  reviewJournal(ME, fakeCoins, null, T + 400_000);
  assert.throws(() => checkJournal(ME, BOB, T + 400_000), PaidButUnlisted);
  // The row is back (it was a reorg, and the payment confirmed again): unblocked.
  reviewJournal(ME, fakeCoins, { items: [row('aa', 1005)], nextBefore: null }, T + 500_000);
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 500_000));
  // After it can no longer be mined, nothing is blocked.
  reviewJournal(ME, fakeCoins, { items: [], nextBefore: null }, T + 600_000);
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 13 * 3600_000));
  resetJournal();
});

test('journal: a busy wallet whose payment is further down the list is not told it is missing', () => {
  resetJournal();
  journalConfirmed(ME, paid(), true);
  // 30 newer rows and more pages behind them: the payment is simply further down.
  const newer = { items: Array.from({ length: 30 }, (_, i) => row(`n${i}`, 2000 + i)), nextBefore: '2000:n0' };
  assert.deepEqual(journalToAsk(ME, newer, T + 300_000), ['aa'], 'the server is asked about it directly');
  reviewJournal(ME, [], newer, T + 300_000, undefined, undefined, new Map([['aa', true]]));
  assert.equal(notListed(journalRows(ME, T + 300_000)[0]!, T + 300_000), false);
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 300_000));
  assert.deepEqual(journalToAsk(ME, newer, T + 300_000 + 60_000), [], 'not again for a few minutes');
  assert.deepEqual(journalToAsk(ME, newer, T + 300_000 + VOUCH_EVERY_MS), ['aa']);
  // Hundreds of newer rows later it is still fine, at one question every few minutes.
  reviewJournal(ME, [], newer, T + 3600_000, undefined, undefined, new Map([['aa', true]]));
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 3600_000));
  // The server's own answer turning against it counts at once.
  reviewJournal(ME, [], newer, T + 3700_000, undefined, undefined, new Map([['aa', false]]));
  assert.throws(() => checkJournal(ME, BOB, T + 3700_000), PaidButUnlisted);
  // A page that reaches below its block and leaves it out does too.
  resetJournal();
  journalConfirmed(ME, paid(), true);
  reviewJournal(ME, [], { items: [...newer.items, row('old', 900)], nextBefore: '900:old' }, T + 300_000);
  assert.throws(() => checkJournal(ME, BOB, T + 300_000), PaidButUnlisted);
  assert.deepEqual(journalToAsk(ME, { items: [row('aa', 1002)], nextBefore: 'x' }, T + 300_000), [], 'listed: nothing to ask');
  resetJournal();
});

test('dishonest server: never listing a confirmed payment, hiding behind a cursor, or failing every history call does not keep the block off', () => {
  // Never listed, with a complete history.
  resetJournal();
  journalConfirmed(ME, paid(), false);
  reviewJournal(ME, [], { items: [], nextBefore: null }, T + 3 * 60_000);
  assert.equal(journalRows(ME, T + 3 * 60_000).length, 1, 'in Activity straight away');
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 3 * 60_000), 'the server index may just be behind');
  assert.throws(() => checkJournal(ME, BOB, T + 60_000 + NEVER_LISTED_MS + 1), PaidButUnlisted);

  // "There is more" forever, and no answer about the payment itself.
  resetJournal();
  journalConfirmed(ME, paid(), false);
  const cursor = { items: [row('n1', 3000)], nextBefore: 'x' };
  reviewJournal(ME, [], cursor, T + 20 * 60_000);
  assert.throws(() => checkJournal(ME, BOB, T + 20 * 60_000), PaidButUnlisted);
  assert.equal(notListed(journalRows(ME, T + 20 * 60_000)[0]!, T + 20 * 60_000), true);

  // Every history call fails.
  resetJournal();
  journalConfirmed(ME, paid(), false);
  assert.deepEqual(journalToAsk(ME, null, T + 5 * 60_000), ['aa']);
  reviewJournal(ME, [], null, T + 5 * 60_000);
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 5 * 60_000));
  assert.throws(() => checkJournal(ME, BOB, T + 20 * 60_000), PaidButUnlisted);
  // If the server at least still vouches for it, that is the documented limit (tick only).
  reviewJournal(ME, [], null, T + 21 * 60_000, undefined, undefined, new Map([['aa', true]]));
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 21 * 60_000));
  assert.equal(recentPaymentsTo(ME, BOB, T + 21 * 60_000).length, 1);
  resetJournal();
});

test('dishonest server: a "confirmed" payment whose coin stays listed again becomes a refusal', () => {
  resetJournal();
  resetRefusals();
  journalConfirmed(ME, paid(), true);
  assert.equal(journalSpent(ME, 7, '700', T + 300_000), true, 'until then it accounts for its coin');
  assert.equal(journalSpent(ME, 7, '701', T + 300_000), false);
  // Same slot, another coin: slots are reused, this is not its coin.
  reviewJournal(ME, [{ slotIndex: 7, value: 150_000_000, creationId: '701' }], null, T + 300_000);
  // Same coin with another value is not the coin it spent either.
  reviewJournal(ME, [{ slotIndex: 7, value: 1, creationId: '700' }], null, T + 300_000);
  assert.equal(journalFor(ME)[0]!.backSince, undefined);
  // The very coin is back. One sighting is not enough (a replaced block looks like that)...
  const coins = [{ slotIndex: 7, value: 150_000_000, creationId: '0700' }, { slotIndex: 8, value: 120_000_000, creationId: '800' }];
  const order: string[] = [];
  const note = (e: SentEntry) => {
    order.push(journalSpent(ME, 7, '700', T + 300_000) ? 'still guarded' : 'already let go');
    noteRefusedTx(ME, e);
  };
  assert.deepEqual(reviewJournal(ME, coins, null, T + 300_000, undefined, note), []);
  assert.deepEqual(reviewJournal(ME, coins, null, T + 300_000 + REOPEN_AFTER_MS - 1, undefined, note), []);
  // ...but when it stays, the payment was not confirmed. The refusal is noted
  // before the journal lets go of it.
  const reopened = reviewJournal(ME, coins, null, T + 300_000 + REOPEN_AFTER_MS, undefined, note);
  assert.equal(reopened.length, 1);
  assert.deepEqual(order, ['still guarded']);
  assert.deepEqual(reviewJournal(ME, coins, null, T + 300_000 + REOPEN_AFTER_MS + 15_000, undefined, note), [], 'reported once');
  assert.equal(liveRefusalsFor(ME).length, 1);
  assert.equal(liveRefusalsFor(ME)[0]!.to, BOB);
  assert.equal(liveRefusalsFor(ME)[0]!.txid, 'aa');
  // The next payment must reuse its coin; another coin alone could confirm next to it.
  assert.throws(() => checkRefusals(ME, coins, [8], Date.now()), (e: unknown) => e instanceof RefusedButSpent && !e.missing);
  assert.equal(journalRows(ME, T + 900_000)[0]!.reopened, true, 'Activity says it is no longer confirmed');
  assert.equal(recentPaymentsTo(ME, BOB, T + 900_000).length, 0, 'guarded by coin reuse now, not by the reminder');
  assert.equal(journalSpent(ME, 7, '700', T + 900_000), false);
  resetJournal();
  resetRefusals();
});

test('honest: a block replaced by another one does not leave a refusal behind', () => {
  resetJournal();
  resetRefusals();
  journalConfirmed(ME, paid(), true);
  const coin = [{ slotIndex: 7, value: 150_000_000, creationId: '700' }];
  // The block was orphaned: for one refresh the coin is unspent again.
  assert.deepEqual(reviewJournal(ME, coin, { items: [], nextBefore: null }, T + 300_000, undefined, (e) => noteRefusedTx(ME, e)), []);
  // Mined again in the competing block: coin gone, listed again.
  reviewJournal(ME, [], { items: [row('aa', 1003)], nextBefore: null }, T + 330_000, undefined, (e) => noteRefusedTx(ME, e));
  assert.equal(liveRefusalsFor(ME).length, 0);
  assert.equal(journalFor(ME)[0]!.backSince, undefined);
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 330_000));

  // A longer one: the coin stayed listed for over five minutes, so it became a
  // refusal. When the payment is mined after all, the refusal is withdrawn.
  reviewJournal(ME, coin, { items: [], nextBefore: null }, T + 400_000, undefined, (e) => noteRefusedTx(ME, e));
  reviewJournal(ME, coin, { items: [], nextBefore: null }, T + 400_000 + REOPEN_AFTER_MS, undefined, (e) => noteRefusedTx(ME, e));
  assert.equal(liveRefusalsFor(ME).length, 1);
  let disk: SentEntry[] = [];
  setJournalStore({ load: () => journalFor(ME), save: (j) => (disk = [...j]) });
  let savedFirst = false;
  reviewJournal(ME, [], { items: [row('aa', 1009)], nextBefore: null }, T + 900_000, undefined, undefined, undefined, (e) => {
    // The journal guards it again on disk before the refusal goes.
    savedFirst = disk.some((d) => d.txid === e.txid && !d.reopened);
    withdrawRefusal(ME, e.txid);
  });
  assert.equal(savedFirst, true);
  assert.equal(liveRefusalsFor(ME).length, 0);
  assert.equal(journalFor(ME)[0]!.reopened, undefined);
  assert.equal(recentPaymentsTo(ME, BOB, T + 900_000).length, 1, 'an ordinary confirmed payment again');
  resetJournal();
  resetRefusals();
});

test('collections, mints and burns: the same action again is caught like a second payment to an address', () => {
  resetJournal();
  const mint = paid({ kind: 'mint', to: null, amount: 0, action: 'mint:c0ffee', item: 'Minted 1 NFT', txid: 'mm' });
  journalConfirmed(ME, mint, true);
  assert.equal(recentSame(ME, null, 'mint:c0ffee', T + 300_000).length, 1);
  assert.equal(recentSame(ME, null, 'mint:other', T + 300_000).length, 0);
  assert.equal(recentSame(ME, null, undefined, T + 300_000).length, 0);
  // The server hides it from history again.
  reviewJournal(ME, [], { items: [], nextBefore: null }, T + 300_000);
  assert.throws(() => checkJournal(ME, null, T + 300_000, undefined, 'mint:c0ffee'), (e: unknown) => e instanceof PaidButUnlisted && /same transaction/.test(e.message));
  assert.doesNotThrow(() => checkJournal(ME, null, T + 300_000, undefined, 'mint:other'));
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 300_000));
  resetJournal();
});

test('journal: a payment that failed after being shown as sent stays visible as failed', () => {
  resetJournal();
  journalFailed(ME, paid({ confirmedAt: undefined, confirmedHeight: undefined }), T + 60_000);
  const rows = journalRows(ME, T + 120_000);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.fate, 'failed');
  assert.equal(recentPaymentsTo(ME, BOB, T + 120_000).length, 0);
  assert.doesNotThrow(() => checkJournal(ME, BOB, T + 120_000));
  resetJournal();
});

test('journal: a damaged file loads as empty', () => {
  resetJournal();
  setJournalStore({ load: () => [{ txid: 5 }, null, 'x'] as unknown[], save: () => {} });
  assert.deepEqual(journalFor(ME), []);
  setJournalStore({
    load: () => {
      throw new Error('unreadable');
    },
    save: () => {},
  });
  assert.deepEqual(journalFor(ME), []);
  resetJournal();
});
