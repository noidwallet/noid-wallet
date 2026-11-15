// Coin proofs for the open wallet: run after each refresh once the chain
// check has caught up, kept in memory, read by screens with useCoinProofs().
// The logic lives in lib/coinProofs.ts.
import { useSyncExternalStore } from 'react';

import type { Api } from './api';
import { blockChecked, chainState, syncChain } from './chain';
import { CoinMismatch, dropReplaced, noteRound, ProofShapeError, proveCoins, STUCK_ROUNDS, toProve, type Records, type RoundReport, type Suspects, type UnprovenLog } from './coinProofs';
import { core, CoreError, type Utxo } from './core';

export interface CoinProofStatus {
  /** off: the server can't prove coins (yet). */
  kind: 'off' | 'checking' | 'ready' | 'problem';
  address: string | null;
  records: Records;
  problem: { code: 'mismatch' | 'invalid' | 'bad_response'; message: string } | null;
  lastAt: number | null;
  /**
   * A listed coin was asked about STUCK_ROUNDS times without being proven
   * (lib/coinProofs noteRound): the balance includes coins the phone could
   * not verify. A softer notice than a problem (it may be a slow or busy
   * server).
   */
  stuck: boolean;
}

let status: CoinProofStatus = { kind: 'off', address: null, records: new Map(), problem: null, lastAt: null, stuck: false };
/** For the current address only (see noteRound). */
let unproven: UnprovenLog = new Map();
let round = 0;
/**
 * Rounds in a row with trouble: a covered coin got no verdict, the request
 * failed, or a contradicted coin vanished. Only a clean round resets it, so
 * a server can't dodge the notice by giving a made-up coin a new slot or
 * creation id every round (which the per-coin count can't follow).
 */
let troubled = 0;
const listeners = new Set<() => void>();
let inFlight: { address: string; p: Promise<void> } | null = null;
/** For the current address only (see Suspects). */
let suspects: Suspects = new Map();

function set(next: Partial<CoinProofStatus>) {
  status = { ...status, ...next };
  for (const l of listeners) l();
}

const TEXT = {
  mismatch:
    'Your wallet server listed coins that the chain’s own records contradict. Do not trust the balance this server shows, and do not send based on it.',
  invalid: 'A coin proof from your wallet server did not check out. Do not trust the balance this server shows until this clears.',
  bad_response: 'Your wallet server sent proofs for other coins than the ones asked about. Do not trust its balance until this clears.',
};

/** The server stopped offering proofs (or never did), or the wallet changed (null: no wallet). */
export function coinProofsOff(address: string | null) {
  if (status.address !== address) suspects = new Map();
  unproven = new Map();
  troubled = 0;
  if (status.kind !== 'off' || status.address !== address) set({ kind: 'off', address, records: new Map(), problem: null, lastAt: null, stuck: false });
}

/**
 * Prove the listed coins of `address` that aren't proven yet. Call after the
 * chain check's sync for the same refresh. One round at a time.
 */
export function refreshCoinProofs(api: Api, address: string, utxos: Utxo[], serverTip: number): Promise<void> {
  if (inFlight?.address === address) return inFlight.p;
  // Another wallet's round may still be running: it writes nothing once it ends (see run).
  const p = run(api, address, utxos, serverTip).finally(() => {
    if (inFlight?.p === p) inFlight = null;
  });
  inFlight = { address, p };
  return p;
}

async function run(api: Api, address: string, utxos: Utxo[], serverTip: number) {
  if (status.address !== address) {
    suspects = new Map();
    unproven = new Map();
    troubled = 0;
    status = { ...status, records: new Map(), problem: null, lastAt: null, kind: 'off', stuck: false };
  }
  const mine = suspects;
  let report: RoundReport | null = null;
  const known: Records = status.address === address ? dropReplaced(status.records, blockChecked) : new Map();
  // Nothing new to prove: no request, no "Checking…" flicker.
  const quiet = toProve(utxos, known, Date.now()).length === 0 && status.address === address && status.kind !== 'off';
  set(quiet ? { address } : { kind: 'checking', address, records: known });
  try {
    const records = await proveCoins(
      {
        slotProofs: (indices) => api.slotProofs(indices),
        verify: async (proof, indices) => {
          const s = chainState();
          if (!s) return { status: 'unknown_block', height: 0, phoneTip: 0 };
          try {
            return await core.verifySlotProof(s, proof, indices);
          } catch (e) {
            // The core's verdict on the proof itself (made up, or not even
            // readable). Anything else (the phone's own stored chain, say)
            // is not the server's fault: no verdict.
            if (e instanceof CoreError && e.code.startsWith('proof_')) throw new ProofRefused(e.message);
            throw e;
          }
        },
        syncChain: (height) => syncChain(api, Math.max(serverTip, height)),
        checked: blockChecked,
        report: (r) => {
          report = r;
        },
        utxos: async () => (await api.utxos(address)).utxos,
      },
      address,
      utxos,
      known,
      mine,
    );
    // The wallet changed meanwhile: these records are not its records.
    if (status.address !== address) return;
    set({ kind: 'ready', records, problem: null, lastAt: Date.now(), stuck: countRound(utxos, records, report) });
  } catch (e) {
    if (status.address !== address) return;
    const code = e instanceof CoinMismatch ? 'mismatch' : e instanceof ProofShapeError ? 'bad_response' : e instanceof ProofRefused ? 'invalid' : null;
    if (code) set({ kind: 'problem', problem: { code, message: TEXT[code] }, lastAt: Date.now() });
    // A dropped request or a busy server: not a verdict. Keep what was proven,
    // but a server that never manages to prove coins gets noticed.
    else set({ kind: status.records.size > 0 || status.lastAt ? 'ready' : 'off', stuck: countRound(utxos, status.records, report) });
  }
}

/** The core refused a proof. */
class ProofRefused extends Error {}

/**
 * Count a finished round: per coin (lib/coinProofs noteRound, only the coins
 * the answer covered) and for the wallet (`troubled`). A quiet round that
 * asked nothing changes neither.
 */
function countRound(utxos: Utxo[], records: Records, report: RoundReport | null): boolean {
  const covered = new Set(report?.covered ?? []);
  const perCoin = noteRound(unproven, ++round, utxos, records, blockChecked, covered);
  if (report) troubled = report.failed || report.noVerdict.length > 0 || report.vanished.length > 0 ? troubled + 1 : 0;
  return perCoin || troubled >= STUCK_ROUNDS;
}


export function useCoinProofs(): CoinProofStatus {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => status,
  );
}
