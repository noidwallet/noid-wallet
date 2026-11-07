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
  /** Its picture went missing on the phone: it can't be handed over. */
  lost?: boolean;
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
    typeof x.handedOver === 'boolean' &&
    (x.lost === undefined || typeof x.lost === 'boolean')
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
    const live = q.filter((e) => !(e.handedOver || e.lost ? t - e.createdAt > KEEP_MS : t - e.createdAt > HANDOVER_WINDOW_MS));
    const keep = live.slice(-MAX_ENTRIES);
    // Pictures no kept entry still needs to hand over.
    const needed = new Set(keep.filter((e) => !e.handedOver && !e.lost && e.png).map((e) => e.png));
    for (const e of q) if (e.png && !needed.has(e.png)) io.removePng(e.png);
    return keep.map((e) => (e.png && !needed.has(e.png) ? { ...e, png: null } : e));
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
        for (const e of q.filter((x) => !x.handedOver && !x.lost)) {
          const item: PublishItem = { txid: e.txid, intentHex: e.intentHex, kind: e.kind, metadataHash: e.metadataHash, manifestHex: e.manifestHex };
          if (e.png) {
            const bytes = await io.readPng(e.png);
            if (!bytes) {
              e.lost = true;
              continue;
            }
            item.imageHex = toHex(bytes);
          }
          try {
            await api.publish(item);
            e.handedOver = true;
          } catch (err) {
            // The server refused these details for good (bad request or a
            // finished transaction): nothing to retry. Anything else (offline,
            // busy, the network hasn't seen the transaction yet) is retried.
            if (err instanceof ApiError && (err.status === 400 || err.status === 409)) e.lost = true;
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
