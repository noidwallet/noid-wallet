// What a token or NFT send carried ("1 NEMO", "Cool Cats #3"), remembered by
// txid on this phone. The server's history lists such a send as a contract
// call with the NOID it cost; this lets Activity say what was sent.
import { storage } from './storage';

const MAX = 300;
/**
 * Marks a whole Activity label (collections, mints, burns) rather than the
 * item a send carried. Names never contain control characters (the core
 * refuses them), so this can't be confused with an item.
 */
const WHOLE = '\u0001';
let cache: Record<string, string> | null = null;

function load(): Record<string, string> {
  if (!cache) {
    try {
      cache = storage.loadSentItems();
    } catch {
      cache = {};
    }
  }
  return cache;
}

export function sentItem(txid: string): string | null {
  const v = load()[txid];
  return typeof v === 'string' && !v.startsWith(WHOLE) ? v : null;
}

/** Activity label for a transaction this phone made: "Sent 1 NEMO", "Created collection X". */
export function sentLabel(txid: string): string | null {
  const v = load()[txid];
  if (typeof v !== 'string') return null;
  return v.startsWith(WHOLE) ? v.slice(1) : `Sent ${v}`;
}

export function rememberSentItem(txid: string, item: string, opts: { whole?: boolean } = {}) {
  const m = { ...load(), [txid]: (opts.whole ? WHOLE : '') + item.slice(0, 80) };
  const keys = Object.keys(m);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX))) delete m[k];
  cache = m;
  try {
    storage.saveSentItems(m);
  } catch {
    // Memory still has it for this session.
  }
}

/** "Created collection Night Garden", "Minted Night Garden #4", "Burned 100 NEMO". */
export function actionLabel(kind: 'collection' | 'mint' | 'burn', item: string): string {
  return kind === 'collection' ? `Created collection ${item}` : kind === 'mint' ? `Minted ${item}` : `Burned ${item}`;
}

/** The wallet was removed: its labels go with it (the file is wiped too). */
export function clearSentItems() {
  cache = {};
}
