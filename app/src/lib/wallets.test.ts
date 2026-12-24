import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAIN_ID,
  MAX_NAME,
  MAX_WALLETS,
  WALLET_COLORS,
  WalletListError,
  activeWallet,
  addWallet,
  chooseRegistry,
  cleanName,
  emptyRegistry,
  fileFor,
  fromLegacy,
  fromLegacyRecord,
  markSecretBackedUp,
  newId,
  nextColor,
  nextKeyIndex,
  nextName,
  parseRegistry,
  removeWallet,
  renameWallet,
  suffixOf,
  switchTo,
  type Registry,
  type WalletEntry,
  type WalletMeta,
} from './wallets';

const legacy: WalletMeta = { keyId: 'key-a', address: 'o1aaa', keyIndex: 0, origin: 'generated', backedUp: true, createdAt: 1 };

function entry(over: Partial<WalletEntry>): WalletEntry {
  return {
    id: 'w2',
    secretId: 'w2',
    keyId: 'key-b',
    address: 'o1bbb',
    keyIndex: 0,
    origin: 'imported',
    backedUp: true,
    createdAt: 2,
    name: 'Wallet 2',
    color: WALLET_COLORS[1],
    ...over,
  };
}

test('an older NOID wallet becomes the first wallet, in place', () => {
  const r = fromLegacy(legacy);
  assert.equal(r.active, MAIN_ID);
  assert.deepEqual(r.wallets.map((w) => [w.id, w.secretId, w.address, w.name]), [[MAIN_ID, MAIN_ID, 'o1aaa', 'Wallet 1']]);
  // Its secret and files keep the names they always had: nothing is moved.
  assert.equal(suffixOf(MAIN_ID), '');
  assert.equal(fileFor('pending-v2.json', MAIN_ID), 'pending-v2.json');
  assert.deepEqual(parseRegistry(JSON.parse(JSON.stringify(r))), r, 'and it survives a save and a load unchanged');
});

test('every other wallet gets files and a secret of its own', () => {
  assert.equal(fileFor('pending-v2.json', 'k3f9a2c1'), 'pending-v2.k3f9a2c1.json');
  assert.equal(fileFor('snapshot-v1.json', 'k3f9a2c1'), 'snapshot-v1.k3f9a2c1.json');
  assert.equal(suffixOf('k3f9a2c1'), '.k3f9a2c1');
  assert.notEqual(fileFor('pending-v2.json', 'aaaaaaaa'), fileFor('pending-v2.json', 'bbbbbbbb'));
  // An id can never climb out of the app's folder or collide with a ".tmp" copy.
  for (const bad of ['../x', 'a/b', 'a.b', '', 'A', 'x'.repeat(17), 'tmp.json']) {
    assert.throws(() => fileFor('pending-v2.json', bad), /bad wallet id/, bad);
  }
});

test('new ids are 8 safe characters and never "main"', () => {
  const id = newId(new Uint8Array([0, 1, 2, 3, 35, 36, 71, 255]));
  assert.match(id, /^[a-z0-9]{8}$/);
  assert.throws(() => newId(new Uint8Array(3)));
  for (let i = 0; i < 200; i++) {
    const bytes = new Uint8Array(8).map(() => Math.floor(Math.random() * 256));
    const x = newId(bytes);
    assert.match(x, /^[a-z0-9]{8}$/);
    assert.notEqual(x, MAIN_ID);
  }
});

test('adding a wallet shows it, and refuses doubles and a full phone', () => {
  let r = fromLegacy(legacy);
  r = addWallet(r, entry({}));
  assert.equal(r.active, 'w2');
  assert.equal(r.wallets.length, 2);
  assert.throws(() => addWallet(r, entry({ id: 'w3', secretId: 'w3', keyId: 'key-c' })), WalletListError, 'the same address twice');
  assert.throws(() => addWallet(r, entry({ address: 'o1ccc' })), WalletListError, 'the same id twice');
  // The same place for two different secrets would let one overwrite the other.
  assert.throws(() => addWallet(r, entry({ id: 'w3', secretId: 'w2', keyId: 'key-zzz', address: 'o1ccc' })), WalletListError);
  for (let i = 3; i <= MAX_WALLETS; i++) r = addWallet(r, entry({ id: `w${i}`, secretId: `w${i}`, keyId: `key-${i}`, address: `o1w${i}` }));
  assert.equal(r.wallets.length, MAX_WALLETS);
  assert.throws(() => addWallet(r, entry({ id: 'w9', secretId: 'w9', keyId: 'key-9', address: 'o1w9' })), /can hold 5 wallets/);
});

test('wallets from one secret share it: next address number, one backup', () => {
  let r = fromLegacy({ ...legacy, backedUp: false, keyIndex: 3 });
  assert.equal(nextKeyIndex(r.wallets, MAIN_ID), 4, 'after the highest number in use, not from 0');
  assert.equal(nextKeyIndex(r.wallets, 'other'), 0);
  r = addWallet(r, entry({ id: 'w2', secretId: MAIN_ID, keyId: 'key-a', address: 'o1aab', keyIndex: 4, backedUp: false }));
  r = addWallet(r, entry({ id: 'w3', secretId: 'w3', keyId: 'key-c', address: 'o1ccc', backedUp: false }));
  const backed = markSecretBackedUp(r, MAIN_ID);
  assert.deepEqual(backed.wallets.map((w) => w.backedUp), [true, true, false], 'the other secret is still not backed up');
});

test('removing a wallet keeps a secret another wallet still needs', () => {
  let r = fromLegacy(legacy);
  r = addWallet(r, entry({ id: 'w2', secretId: MAIN_ID, keyId: 'key-a', address: 'o1aab', keyIndex: 1 }));
  r = addWallet(r, entry({ id: 'w3', secretId: 'w3', keyId: 'key-c', address: 'o1ccc' }));

  const a = removeWallet(r, MAIN_ID)!;
  assert.equal(a.secretOrphaned, false, 'w2 is made from the same secret');
  assert.deepEqual(a.registry.wallets.map((w) => w.id), ['w2', 'w3']);
  assert.equal(a.registry.active, 'w3', 'the wallet on screen stays on screen');

  const b = removeWallet(r, 'w3')!;
  assert.equal(b.secretOrphaned, true);
  assert.equal(b.registry.active, MAIN_ID, 'the removed one was on screen: the first wallet takes over');

  const c = removeWallet(a.registry, 'w2')!;
  assert.equal(c.secretOrphaned, true, 'now nothing uses the first secret any more');

  const last = removeWallet(removeWallet(c.registry, 'w3')!.registry, 'nope');
  assert.equal(last, null);
  assert.equal(removeWallet(c.registry, 'w3')!.registry.active, '');
});

test('switching and renaming', () => {
  let r = addWallet(fromLegacy(legacy), entry({}));
  assert.equal(switchTo(r, MAIN_ID).active, MAIN_ID);
  assert.equal(switchTo(r, 'missing'), r, 'an unknown wallet changes nothing');
  assert.equal(activeWallet(switchTo(r, MAIN_ID))!.address, 'o1aaa');
  assert.equal(activeWallet(emptyRegistry()), null);

  r = renameWallet(r, 'w2', '  Fees   wallet \n', WALLET_COLORS[3]);
  assert.equal(r.wallets[1]!.name, 'Fees wallet');
  assert.equal(r.wallets[1]!.color, WALLET_COLORS[3]);
  assert.equal(renameWallet(r, 'w2', '   ').wallets[1]!.name, 'Fees wallet', 'an empty name keeps the old one');
  assert.equal(renameWallet(r, 'w2', 'x', 'red').wallets[1]!.color, WALLET_COLORS[3], 'only the app’s own colours');
  assert.equal(r.wallets[0]!.name, 'Wallet 1', 'other wallets are untouched');
});

test('names are one short plain line', () => {
  assert.equal(cleanName('a'.repeat(60), 'x').length, MAX_NAME);
  assert.equal(cleanName('Pay\u202Egnp.exe', 'x'), 'Paygnp.exe', 'no text-reordering marks');
  assert.equal(cleanName('\u200b\u200b', 'Wallet 3'), 'Wallet 3');
  assert.equal(cleanName('Savings 💰', 'x'), 'Savings 💰');
  assert.equal(Array.from(cleanName('💰'.repeat(40), 'x')).length, MAX_NAME, 'cut by whole characters, never through one');
});

test('new wallets get a free name and colour', () => {
  let r = fromLegacy(legacy);
  assert.equal(nextName(r.wallets), 'Wallet 2');
  assert.equal(nextColor(r.wallets), WALLET_COLORS[1]);
  r = renameWallet(r, MAIN_ID, 'wallet 2');
  assert.equal(nextName(r.wallets), 'Wallet 3', 'never a name already in use');
});

test('a damaged list is refused whole, never half-trusted', () => {
  const good: Registry = addWallet(fromLegacy(legacy), entry({}));
  const copy = () => JSON.parse(JSON.stringify(good)) as Registry;
  assert.deepEqual(parseRegistry(copy()), good);
  assert.equal(parseRegistry(null), null);
  assert.equal(parseRegistry('{}'), null);
  assert.equal(parseRegistry({ v: 2, active: 'main', wallets: [] }), null);

  const cases: [string, (r: Registry) => void][] = [
    ['two wallets with one id', (r) => void (r.wallets[1]!.id = MAIN_ID)],
    ['two wallets with one address', (r) => void (r.wallets[1]!.address = 'o1aaa')],
    ['one secret place, two different secrets', (r) => void (r.wallets[1]!.secretId = MAIN_ID)],
    ['an id that is a path', (r) => void (r.wallets[1]!.id = '../main')],
    ['a negative address number', (r) => void (r.wallets[1]!.keyIndex = -1)],
    ['an address number that is not a whole number', (r) => void (r.wallets[1]!.keyIndex = 1.5)],
    ['an unknown origin', (r) => void ((r.wallets[1] as { origin: string }).origin = 'cloud')],
    ['a missing address', (r) => void ((r.wallets[1] as { address: unknown }).address = undefined)],
    ['too many wallets', (r) => void (r.wallets = Array.from({ length: MAX_WALLETS + 1 }, (_, i) => entry({ id: `x${i}`, secretId: `x${i}`, keyId: `k${i}`, address: `o1x${i}` })))],
  ];
  for (const [what, damage] of cases) {
    const r = copy();
    damage(r);
    assert.equal(parseRegistry(r), null, what);
  }

  // Harmless damage is repaired instead: the wallets themselves are intact.
  const r = copy();
  r.active = 'gone';
  r.wallets[1]!.name = '';
  r.wallets[1]!.color = 'javascript:alert(1)';
  const fixed = parseRegistry(r)!;
  assert.equal(fixed.active, MAIN_ID);
  assert.equal(fixed.wallets[1]!.name, 'Wallet 2');
  assert.equal(fixed.wallets[1]!.color, WALLET_COLORS[1]);
  // Nothing extra a damaged copy carries is kept.
  (r.wallets[0] as unknown as Record<string, unknown>).secretHex = 'ff';
  assert.equal('secretHex' in parseRegistry(r)!.wallets[0]!, false);
  assert.deepEqual(parseRegistry({ v: 1, active: 'x', wallets: [] }), emptyRegistry());
});

test('a record from an early NOID with fields missing still opens as the wallet', () => {
  const r = fromLegacyRecord({ keyId: 'key-a', address: 'o1aaa' }, 77)!;
  assert.deepEqual(r.wallets[0], { ...fromLegacy({ ...legacy, origin: 'imported', backedUp: false, createdAt: 77 }).wallets[0] });
  assert.equal(r.active, MAIN_ID);
  // What it does say is kept.
  assert.equal(fromLegacyRecord({ ...legacy, keyIndex: 4 }, 0)!.wallets[0]!.keyIndex, 4);
  assert.equal(fromLegacyRecord(legacy, 0)!.wallets[0]!.backedUp, true);
  assert.equal(fromLegacyRecord({ ...legacy, backedUp: 'yes' }, 0)!.wallets[0]!.backedUp, false, 'only a real yes counts as backed up');
  assert.equal(fromLegacyRecord({ ...legacy, keyIndex: -3 }, 0)!.wallets[0]!.keyIndex, 0);
  // Without an address or a wallet id there is nothing to list.
  for (const bad of [null, 'x', {}, { keyId: 'k' }, { address: 'o1aaa' }, { keyId: '', address: 'o1aaa' }]) assert.equal(fromLegacyRecord(bad, 0), null);
});

test('opening the app: the list, else its copy, else the older single wallet', () => {
  const list = addWallet(fromLegacy(legacy), entry({}));
  const saved = () => JSON.parse(JSON.stringify(list)) as unknown;
  // A real record as NOID 1.3.2 saved it (the wallet id has the middle dots the core prints).
  const old = { keyId: 'ab12·cd34·ef56·7890', address: 'o155fsn6m5au9ardteuw0qc77agzzp6a99c8j5k60qumdwus5ajwesf9magf', keyIndex: 0, origin: 'generated', backedUp: true, createdAt: 1_790_000_000_000 };

  assert.deepEqual(chooseRegistry(saved(), saved(), old, 5), { registry: list, rebuilt: false });
  assert.deepEqual(chooseRegistry('{broken', saved(), old, 5), { registry: list, rebuilt: false }, 'a damaged list falls back to its copy, never to one wallet');
  assert.deepEqual(chooseRegistry(null, saved(), null, 5).registry, list);
  // A list with nothing in it never hides wallets the copy still has.
  assert.deepEqual(chooseRegistry({ v: 1, active: '', wallets: [] }, saved(), old, 5).registry, list);

  // Coming from 1.3.2: no list yet. The one wallet opens as it was, and the list is saved.
  const up = chooseRegistry(null, null, old, 5);
  assert.equal(up.rebuilt, true);
  assert.deepEqual(up.registry.wallets.map((w) => [w.id, w.secretId, w.address, w.keyId, w.backedUp, w.origin, w.createdAt]), [
    [MAIN_ID, MAIN_ID, old.address, old.keyId, true, 'generated', old.createdAt],
  ]);
  assert.equal(up.registry.active, MAIN_ID);

  // A new phone: nothing saved, nothing listed.
  assert.deepEqual(chooseRegistry(null, null, null, 5), { registry: emptyRegistry(), rebuilt: false });
});
