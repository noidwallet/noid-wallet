// Details of a new collection or NFT still to hand to the wallet server.
//
// On chain a collection or NFT holds only the hash of its details. The server
// publishes the details to the public media service once the transaction has
// confirmed, using a receipt it builds from the block (backend/src/publish.ts).
// It can only build that receipt while the node still serves the block (about
// 42 blocks), so the phone hands the details over right after building the
// transaction, and retries here if that fails, for up to 40 minutes.
import { ApiError, type Api, type PublishItem } from './api';

export interface PublishEntry {
  txid: string;
  intentHex: string;
  kind: 'collection' | 'nft';
  metadataHash: string;
  manifestHex: string;
  /** File name of the prepared PNG in the queue's folder, if any. */
  png: string | null;
  createdAt: number;
  /** The server has it. */
  handedOver: boolean;
}

export interface QueueIo {
  load(): unknown[];
  save(q: PublishEntry[]): void;
  readPng(name: string): Promise<Uint8Array | null>;
  removePng(name: string): void;
  now(): number;
}

/** After this, the server could no longer build the receipt anyway. */
export const HANDOVER_WINDOW_MS = 40 * 60 * 1000;
/** Handed-over entries are kept this long so the phone can show their status. */
const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 64;

const HEX64 = /^[0-9a-f]{64}$/;

function valid(e: unknown): e is PublishEntry {
  const x = e as PublishEntry;
  return (
    !!x &&
    typeof x === 'object' &&
    HEX64.test(x.txid) &&
    typeof x.intentHex === 'string' &&
    (x.kind === 'collection' || x.kind === 'nft') &&
    HEX64.test(x.metadataHash) &&
    typeof x.manifestHex === 'string' &&
    (x.png === null || (typeof x.png === 'string' && /^[0-9a-f]{64}\.png$/.test(x.png))) &&
    typeof x.createdAt === 'number' &&
    typeof x.handedOver === 'boolean'
  );
}

function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function makeQueue(io: QueueIo) {
  let running: Promise<void> | null = null;
  const read = () => io.load().filter(valid);

  function prune(q: PublishEntry[]): PublishEntry[] {
    const t = io.now();
    const keep: PublishEntry[] = [];
    for (const e of q) {
      const expired = e.handedOver ? t - e.createdAt > KEEP_MS : t - e.createdAt > HANDOVER_WINDOW_MS;
      if (expired) {
        if (e.png && !q.some((o) => o !== e && o.png === e.png && !o.handedOver)) io.removePng(e.png);
        continue;
      }
      keep.push(e);
    }
    return keep.slice(-MAX_ENTRIES);
  }

  return {
    entries: (): PublishEntry[] => read(),

    add(items: Omit<PublishEntry, 'createdAt' | 'handedOver'>[]) {
      const q = read();
      for (const it of items) {
        if (q.some((e) => e.txid === it.txid && e.metadataHash === it.metadataHash)) continue;
        q.push({ ...it, createdAt: io.now(), handedOver: false });
      }
      io.save(prune(q));
    },

    /** Hand over what the server doesn't have yet. One run at a time. */
    flush(api: Api): Promise<void> {
      if (running) return running;
      running = (async () => {
        let q = prune(read());
        for (const e of q.filter((x) => !x.handedOver)) {
          const item: PublishItem = { txid: e.txid, intentHex: e.intentHex, kind: e.kind, metadataHash: e.metadataHash, manifestHex: e.manifestHex };
          if (e.png) {
            const bytes = await io.readPng(e.png);
            if (!bytes) {
              q = q.filter((x) => x !== e);
              continue;
            }
            item.imageHex = toHex(bytes);
          }
          try {
            await api.publish(item);
            e.handedOver = true;
            if (e.png && !q.some((o) => o !== e && o.png === e.png && !o.handedOver)) io.removePng(e.png);
            e.png = null;
          } catch (err) {
            // The server refused these details for good (bad request or a
            // finished transaction): nothing to retry.
            if (err instanceof ApiError && (err.status === 400 || err.status === 409)) q = q.filter((x) => x !== e);
            // Otherwise keep it for the next try.
          }
        }
        io.save(prune(q));
      })().finally(() => {
        running = null;
      });
      return running;
    },
  };
}
