import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ApiError, type Api, type PublishItem } from './api';
import { HANDOVER_WINDOW_MS, makeQueue, type PublishEntry } from './publishQueue';

const TX = 'a4'.repeat(32);
const H1 = 'ab'.repeat(32);
const H2 = 'cd'.repeat(32);
const PNG = `${'ee'.repeat(32)}.png`;

function setup(opts: { fail?: (ApiError | Error)[] } = {}) {
  let saved: unknown[] = [];
  let now = 1_000_000;
  const files = new Map<string, Uint8Array>([[PNG, new Uint8Array([0x89, 0x50, 0x4e, 0x47])]]);
  const sent: PublishItem[] = [];
  const q = makeQueue({
    load: () => JSON.parse(JSON.stringify(saved)),
    save: (x) => (saved = JSON.parse(JSON.stringify(x))),
    readPng: async (n) => files.get(n) ?? null,
    removePng: (n) => void files.delete(n),
    now: () => now,
  });
  const api = {
    publish: async (item: PublishItem) => {
      const f = opts.fail?.shift();
      if (f) throw f;
      sent.push(item);
      return { txid: item.txid, state: 'waiting', height: null, items: [] };
    },
  } as unknown as Api;
  return { q, api, sent, files, advance: (ms: number) => (now += ms), saved: () => saved as PublishEntry[] };
}

test('queue: hands over each item once, with its picture as hex, then drops the picture', async () => {
  const s = setup();
  s.q.add([
    { txid: TX, intentHex: '4e4f49444e543231', kind: 'nft', metadataHash: H1, manifestHex: '7b7d0a', png: PNG },
    { txid: TX, intentHex: '4e4f49444e543231', kind: 'nft', metadataHash: H1, manifestHex: '7b7d0a', png: PNG },
  ]);
  assert.equal(s.q.entries().length, 1);
  await s.q.flush(s.api);
  assert.deepEqual(s.sent, [{ txid: TX, intentHex: '4e4f49444e543231', kind: 'nft', metadataHash: H1, manifestHex: '7b7d0a', imageHex: '89504e47' }]);
  assert.equal(s.files.has(PNG), false);
  await s.q.flush(s.api);
  assert.equal(s.sent.length, 1);
});

test('queue: retries after a network failure, drops what the server refuses for good', async () => {
  const s = setup({ fail: [new ApiError('offline', 'x'), new ApiError('bad_request', 'x', 400)] });
  s.q.add([
    { txid: TX, intentHex: '00', kind: 'collection', metadataHash: H1, manifestHex: '7b7d0a', png: null },
    { txid: TX, intentHex: '00', kind: 'collection', metadataHash: H2, manifestHex: '7b7d0a', png: null },
  ]);
  await s.q.flush(s.api); // H1 offline (kept), H2 refused (marked, never retried)
  assert.deepEqual(s.q.entries().map((e) => [e.metadataHash, e.handedOver, !!e.lost]), [[H1, false, false], [H2, false, true]]);
  await s.q.flush(s.api);
  assert.deepEqual(s.sent.map((i) => i.metadataHash), [H1]);
});

test('queue: gives up after the handover window and removes the picture', async () => {
  const s = setup({ fail: [new ApiError('offline', 'x')] });
  s.q.add([{ txid: TX, intentHex: '00', kind: 'nft', metadataHash: H1, manifestHex: '7b7d0a', png: PNG }]);
  await s.q.flush(s.api);
  s.advance(HANDOVER_WINDOW_MS + 1);
  await s.q.flush(s.api);
  assert.equal(s.q.entries().length, 0);
  assert.equal(s.files.has(PNG), false);
  assert.equal(s.sent.length, 0);
});

test('queue: a picture shared by two entries is removed once neither needs it', async () => {
  const s = setup({ fail: [new ApiError('offline', 'x'), new ApiError('offline', 'x')] });
  s.q.add([
    { txid: TX, intentHex: '00', kind: 'nft', metadataHash: H1, manifestHex: '7b7d0a', png: PNG },
    { txid: 'b5'.repeat(32), intentHex: '00', kind: 'nft', metadataHash: H1, manifestHex: '7b7d0a', png: PNG },
  ]);
  await s.q.flush(s.api);
  assert.equal(s.files.has(PNG), true);
  s.advance(HANDOVER_WINDOW_MS + 1);
  await s.q.flush(s.api);
  assert.equal(s.files.has(PNG), false);
});

test('queue: a missing picture marks the entry lost instead of retrying forever', async () => {
  const s = setup();
  s.files.clear();
  s.q.add([{ txid: TX, intentHex: '00', kind: 'nft', metadataHash: H1, manifestHex: '7b7d0a', png: PNG }]);
  await s.q.flush(s.api);
  assert.equal(s.sent.length, 0);
  assert.equal(s.q.entries()[0]?.lost, true);
});

test('queue: ignores malformed saved entries', () => {
  const s = setup();
  s.q.add([{ txid: 'nope', intentHex: '00', kind: 'nft', metadataHash: H1, manifestHex: '', png: null }]);
  assert.equal(s.q.entries().length, 0);
});
