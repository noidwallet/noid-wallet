// How long a transaction this phone signed can still be mined.
//
// At least 12 hours, and longer while the chain height says so: a
// transaction is valid until the end of the epoch after the one it was built
// in (an epoch is 144 blocks). Heights come from the wallet server, so they
// can only extend the 12 hours, never shorten them.

//
// The height it was built at is the server's word as well. A server naming an
// absurdly high one must not make a guard last forever, so the heights stop
// counting after a week: by then the chain would have had to average under
// two blocks an hour for the transaction to still be valid.

export const MIN_LIFE_MS = 12 * 3600_000;
export const MAX_LIFE_MS = 7 * 24 * 3600_000;
const EPOCH_BLOCKS = 144;

export function canStillBeMined(signedAt: number, builtAtHeight: number | undefined, now: number, height?: number): boolean {
  if (now - signedAt < MIN_LIFE_MS) return true;
  if (now - signedAt >= MAX_LIFE_MS) return false;
  if (builtAtHeight === undefined || height === undefined) return false;
  return height < (Math.floor(builtAtHeight / EPOCH_BLOCKS) + 2) * EPOCH_BLOCKS;
}
