// Coin proofs: checking that the coins the server lists are really in the
// chain's State (Parano1d getSlotProof; core/src/slot_proof.rs does the
// hashing). Kept free of native and React imports so it can be tested in
// Node; lib/coinProofsStore.ts wires it to the core, the chain check and
// screens.
//
// What a proof shows: the slot holds exactly this coin (amount, creation id,
// owner) in the State of one block the phone checked itself. What it can't
// show: that the server listed all of the address's coins.
import type { SlotProofResult, Utxo } from './core';

/** Where and when a coin was proven. */
export interface ProofPoint {
  height: number;
  blockId: string;
  /** When it was proven (ms). Proofs are re-asked for after REPROVE_MS. */
  at: number;
}

/** A coin proven in the State of one block. */
export interface ProofRecord extends ProofPoint {
  creationId: string;
  value: number;
  /**
   * The previous proof of the same coin, kept while the newest one's block
   * isn't deep enough to count yet, so a re-proof doesn't make the coin dip
   * from proven to waiting.
   */
  prev?: ProofPoint;
}

/** The chain check's verdict on a block: true (checked), false (a different block there), null (not yet). */
export type BlockVerdict = (height: number, blockId: string) => boolean | null;

/**
 * A proof shows the coin existed in one block: it stops counting after
 * PROOF_TTL_MS, so a coin spent since can't keep showing as proven. It is
 * asked for again a little earlier (REPROVE_MS), so a working server never
 * leaves a gap.
 */
export const REPROVE_MS = 20 * 60_000;
export const PROOF_TTL_MS = 30 * 60_000;

/** Slot index → what was proven there. */
export type Records = Map<number, ProofRecord>;

export interface ProveDeps {
  /** Proofs for the first slots asked about; `rest`: the ones left for a later request. */
  slotProofs: (indices: number[]) => Promise<{ proofs: unknown[]; rest?: number[] }>;
  /** Check one proof against the phone's own header (throws when it doesn't check out). */
  verify: (proof: unknown, indices: number[]) => Promise<SlotProofResult>;
  /** Bring the phone's chain check up to the server's tip, and at least to `height`. */
  syncChain: (height: number) => Promise<void>;
  /** The chain check's verdict on a block (keeps the previous proof while a new one waits). */
  checked: BlockVerdict;
  /** Told how the round went, once, whenever it asked the server (lib/coinProofsStore counts it). */
  report?: (r: RoundReport) => void;
  /** The server's coin list again, to tell a lie from a coin spent meanwhile. */
  utxos: () => Promise<Utxo[]>;
}

/**
 * Coins a proof contradicted that then vanished from the server's list:
 * slot → creation id and strikes. One listed again is proven again at once.
 * If that proof contradicts it again and it is still listed after a fresh
 * list, it is a lie. If it vanished again, that is a strike: a reorg can
 * briefly bring back a spent coin once, but a second strike is a lie (a
 * server can't dodge the check by hiding a coin only while it is checked).
 * A proof that shows the coin after all clears it.
 */
export type Suspects = Map<number, { creationId: string; strikes: number }>;

/** Most slots asked about per round (the server's limit); the rest wait for the next. */
export const MAX_PER_ROUND = 256;

/**
 * How the wallet server cuts a request (backend/src/proofs.ts): at most
 * SERVER_MAX_PIECES node calls, each at most 128 slots and 8 State segments
 * of 2^16 slots (Parano1d's SLOT_PROOF_MAX_INDICES / _MAX_SEGMENTS and
 * mainnet's segment size). Slots it defers to `rest` only count as deferred
 * when every piece was full by these rules; otherwise they are no verdict.
 */
export const SERVER_MAX_PIECES = 4;
const NODE_MAX_INDICES = 128;
const NODE_MAX_SEGMENTS = 8;
const SEGMENT_LOG = 16;

/** Was deferring the slots after `pieces` really needed? */
function restJustified(pieces: number[][], indices: number[]): boolean {
  if (pieces.length !== SERVER_MAX_PIECES) return false;
  let at = 0;
  for (const p of pieces) {
    at += p.length;
    const next = indices[at];
    if (p.length === NODE_MAX_INDICES || next === undefined) continue;
    const segs = new Set(p.map((i) => i >>> SEGMENT_LOG));
    if (!(segs.size === NODE_MAX_SEGMENTS && !segs.has(next >>> SEGMENT_LOG))) return false;
  }
  return true;
}

/** How one round of asking went. */
export interface RoundReport {
  /** Slots the answer covered (all asked when the request failed; the server may defer some to `rest`). */
  covered: number[];
  /** Covered slots that got no verdict (old proof, competing block, unknown block, failed request). */
  noVerdict: number[];
  /** Coins a proof contradicted that then vanished from the list. */
  vanished: number[];
  /** The request or a check failed. */
  failed: boolean;
}

/** A coin the server listed that the chain's State says is different or gone. */
export class CoinMismatch extends Error {
  constructor(readonly coins: Utxo[]) {
    super('The server listed coins the chain does not have.');
  }
}

/** The server answered with proofs that don't cover exactly what was asked. */
export class ProofShapeError extends Error {}

function same(r: ProofRecord | undefined, u: Utxo): boolean {
  return !!r && r.creationId === u.creationId && r.value === u.value;
}

/** The coins still to prove: listed now, with no matching record or an old one. Sorted by slot. */
export function toProve(utxos: Utxo[], known: Records, now: number): number[] {
  return utxos
    .filter((u) => {
      const r = known.get(u.slotIndex);
      return !same(r, u) || now - r!.at > REPROVE_MS;
    })
    .map((u) => u.slotIndex)
    .sort((a, b) => a - b)
    .slice(0, MAX_PER_ROUND);
}

/** The slot indices one proof covers, in order. */
function pieceIndices(p: unknown): number[] {
  const slots = (p as { slots?: unknown }).slots;
  if (!Array.isArray(slots)) throw new ProofShapeError('A proof has no slots.');
  return slots.map((s) => {
    const i = (s as { slot_index?: unknown }).slot_index;
    if (typeof i !== 'number' || !Number.isInteger(i) || i < 0) throw new ProofShapeError('A proof slot has no index.');
    return i;
  });
}

/**
 * Prove the listed coins that aren't proven yet. Returns the updated records
 * (only coins still listed). Throws CoinMismatch when the server keeps
 * listing a coin the State contradicts, ProofShapeError for an answer that
 * doesn't match the question, and the core's error for a proof that doesn't
 * check out.
 */
export async function proveCoins(
  deps: ProveDeps,
  address: string,
  utxos: Utxo[],
  known: Records,
  suspects: Suspects = new Map(),
  now = Date.now(),
): Promise<Records> {
  // Suspects listed again: prove them now, whatever is on record.
  const isSuspect = (u: Utxo) => suspects.get(u.slotIndex)?.creationId === u.creationId;
  const forced = new Set(utxos.filter(isSuspect).map((u) => u.slotIndex));
  const listed = new Map(utxos.map((u) => [u.slotIndex, u]));
  const records: Records = new Map(
    [...known].filter(([slot, r]) => {
      const u = listed.get(slot);
      return !!u && same(r, u) && !forced.has(slot);
    }),
  );
  const asked = toProve(utxos, records, now);
  // Suspects first, so the per-round cap never leaves them out.
  const indices = [...asked.filter((i) => forced.has(i)), ...asked.filter((i) => !forced.has(i))].sort((a, b) => a - b);
  if (indices.length === 0) return records;

  const report: RoundReport = { covered: indices, noVerdict: indices, vanished: [], failed: true };
  try {
    const out = await askAndCheck(deps, address, utxos, listed, records, indices, forced, suspects, report, now);
    report.failed = false;
    return out;
  } finally {
    deps.report?.(report);
  }
}

async function askAndCheck(
  deps: ProveDeps,
  address: string,
  utxos: Utxo[],
  listed: Map<number, Utxo>,
  records: Records,
  indices: number[],
  forced: Set<number>,
  suspects: Suspects,
  report: RoundReport,
  now: number,
): Promise<Records> {
  const isSuspect = (u: Utxo) => suspects.get(u.slotIndex)?.creationId === u.creationId;
  const { proofs, rest } = await deps.slotProofs(indices);
  // The pieces cover the first slots asked about, in order; `rest` the others.
  const pieces = proofs.map(pieceIndices);
  const flat = pieces.flat();
  const left = indices.slice(flat.length);
  if (flat.length === 0 || flat.length > indices.length || flat.some((v, k) => v !== indices[k])) throw new ProofShapeError('The proofs are not for the coins asked about.');
  if (left.length > 0 ? !rest || rest.length !== left.length || rest.some((v, k) => v !== left[k]) : rest !== undefined && rest.length > 0) {
    throw new ProofShapeError('The proofs are not for the coins asked about.');
  }
  report.covered = flat;
  const noVerdict = new Set(flat);
  // Deferred without need: counted as asked and unanswered, so a server
  // can't park a made-up coin in `rest` round after round.
  if (left.length > 0 && !restJustified(pieces, indices)) {
    report.covered = [...flat, ...left];
    for (const i of left) noVerdict.add(i);
  }

  const mismatched: Utxo[] = [];
  for (let k = 0; k < proofs.length; k++) {
    let res = await deps.verify(proofs[k], pieces[k]!);
    if (res.status === 'unknown_block') {
      // Usually a block the phone hasn't checked yet: catch up once.
      await deps.syncChain(res.height);
      res = await deps.verify(proofs[k], pieces[k]!);
    }
    // Still not a block the phone holds, an old block, or a competing one
    // at the tip: no verdict this round.
    if (res.status !== 'proven') continue;
    for (const s of res.slots) {
      noVerdict.delete(s.slotIndex);
      const u = listed.get(s.slotIndex)!;
      if (s.empty || s.owner !== address || s.creationId !== u.creationId || s.value !== u.value) {
        mismatched.push(u);
        continue;
      }
      if (isSuspect(u)) suspects.delete(s.slotIndex);
      const old = records.get(s.slotIndex);
      const rec: ProofRecord = { creationId: s.creationId, value: s.value, height: res.height, blockId: res.blockId, at: now };
      if (!res.checked && old) {
        // Keep the latest older proof that still counts, while this one waits.
        const prev = deps.checked(old.height, old.blockId) === true ? { height: old.height, blockId: old.blockId, at: old.at } : old.prev;
        if (prev) rec.prev = prev;
      }
      records.set(s.slotIndex, rec);
    }
  }
  for (const u of mismatched) records.delete(u.slotIndex);
  if (mismatched.length > 0) {
    // A coin spent between the list and the proof is fine: ask for the list
    // again. Coins the server still lists unchanged are a lie.
    const fresh = new Map((await deps.utxos()).map((u) => [u.slotIndex, u]));
    const stillListed = (u: Utxo) => {
      const f = fresh.get(u.slotIndex);
      return !!f && f.creationId === u.creationId && f.value === u.value;
    };
    // A suspect contradicted again after a strike is a lie even if it
    // vanished once more.
    const lies = mismatched.filter((u) => stillListed(u) || (forced.has(u.slotIndex) && (suspects.get(u.slotIndex)?.strikes ?? 0) >= 1));
    if (lies.length > 0) throw new CoinMismatch(lies);
    // Gone now (spent, or hidden): remember them, in case they come back.
    for (const u of mismatched) {
      const strikes = forced.has(u.slotIndex) ? (suspects.get(u.slotIndex)?.strikes ?? 0) + 1 : 0;
      suspects.set(u.slotIndex, { creationId: u.creationId, strikes });
      report.vanished.push(u.slotIndex);
    }
  }
  report.noVerdict = [...noVerdict];
  return records;
}

export interface CoinSummary {
  coins: number;
  /** Proven in a block that counts as checked on this phone. */
  proven: number;
  provenValue: number;
  /** Proven in a block that doesn't count as checked yet (too new). */
  waiting: number;
  /** Not proven (yet). */
  unproven: number;
  /** Lowest and highest block the proven coins were proven in. */
  blocks: [number, number] | null;
}

/**
 * Where the listed coins stand. `checked(height, blockId)` is the chain
 * check's verdict on a block: true (that block, counted as checked), false
 * (a different block there), null (not counted yet, or not remembered).
 */
/** Where one listed coin stands, and the proof that counts for it. */
export function coinState(u: Utxo, records: Records, checked: BlockVerdict, now = Date.now()): { state: 'proven' | 'waiting' | 'unproven'; point?: ProofPoint } {
  const r = records.get(u.slotIndex);
  if (!r || !same(r, u)) return { state: 'unproven' };
  // An old proof only says the coin existed back then: it no longer counts
  // (a re-proof the server refuses must not leave it counting).
  const verdict = (p: ProofPoint | undefined) => (p && now - p.at <= PROOF_TTL_MS ? checked(p.height, p.blockId) : undefined);
  const main = verdict(r);
  // The newest proof counts; while its block waits, the previous one does.
  if (main === true) return { state: 'proven', point: r };
  if (verdict(r.prev) === true) return { state: 'proven', point: r.prev };
  return { state: main === null ? 'waiting' : 'unproven' };
}

export function summarize(utxos: Utxo[], records: Records, checked: BlockVerdict, now = Date.now()): CoinSummary {
  const out: CoinSummary = { coins: utxos.length, proven: 0, provenValue: 0, waiting: 0, unproven: 0, blocks: null };
  for (const u of utxos) {
    const { state, point } = coinState(u, records, checked, now);
    if (state === 'proven') {
      out.proven++;
      out.provenValue += u.value;
      out.blocks = out.blocks ? [Math.min(out.blocks[0], point!.height), Math.max(out.blocks[1], point!.height)] : [point!.height, point!.height];
    } else if (state === 'waiting') out.waiting++;
    else out.unproven++;
  }
  return out;
}

/** Rounds a coin may stay unproven while asked about before the phone says so. */
export const STUCK_ROUNDS = 3;
/** A coin missing from the list this many rounds is forgotten. */
export const FORGET_ROUNDS = 10;

/** Per coin (slot:creation id): rounds asked about and still unproven, and the last round it was listed. */
export type UnprovenLog = Map<string, { rounds: number; lastListed: number }>;

/**
 * Count one finished round (with or without an answer). A coin counts only
 * in rounds that asked about it: a big wallet proven a few hundred coins per
 * round isn't stuck. Other coins' progress doesn't reset it, and neither does
 * a short absence from the list. True when some coin has been asked about
 * STUCK_ROUNDS times without being proven.
 */
export function noteRound(log: UnprovenLog, round: number, utxos: Utxo[], records: Records, checked: BlockVerdict, asked: ReadonlySet<number>, now = Date.now()): boolean {
  for (const u of utxos) {
    const key = `${u.slotIndex}:${u.creationId}`;
    // Waiting coins are on their way (their block isn't deep enough yet).
    if (coinState(u, records, checked, now).state !== 'unproven') {
      log.delete(key);
      continue;
    }
    const e = log.get(key) ?? { rounds: 0, lastListed: round };
    e.lastListed = round;
    if (asked.has(u.slotIndex)) e.rounds++;
    log.set(key, e);
  }
  for (const [key, e] of log) if (round - e.lastListed > FORGET_ROUNDS) log.delete(key);
  return [...log.values()].some((e) => e.rounds >= STUCK_ROUNDS);
}

/** Records whose block the chain check now places elsewhere: prove those again. */
export function dropReplaced(records: Records, checked: BlockVerdict): Records {
  const out: Records = new Map();
  for (const [slot, r] of records) {
    if (checked(r.height, r.blockId) === false) continue;
    const { prev, ...rest } = r;
    out.set(slot, prev && checked(prev.height, prev.blockId) !== false ? r : rest);
  }
  return out;
}
