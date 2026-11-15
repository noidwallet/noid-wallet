//! Coin proofs built and serialized by Parano1d's own code, checked by the
//! phone's code (core/src/slot_proof.rs).
//!
//! `upstream_proof` follows `noid_rpc/src/server/slot_proof.rs::build_view`
//! at the pinned commit step by step (resident segments only: the node loads
//! evicted ones from disk first, which changes nothing in the result), and
//! serializes with upstream's own `SlotProofInfo`/`SlotInfo` types. So these
//! tests cover the exact JSON a node sends, not a hand-written copy of it.
//!
//! Run with `cargo test --release`.

use noid_chain::block_header::block_id as up_block_id;
use noid_chain::consensus::{genesis_header, params};
use noid_chain::exact_state_hash::slot_leaf_hash;
use noid_chain::fri_state::SlotValue;
use noid_chain::sparse_merkle::reconstruct_root;
use noid_chain::state::ChainState;
use noid_chain::BlockHeader;
use noid_mobile_core::headers::{block_id as phone_block_id, Header};
use noid_mobile_core::slot_proof::{self as phone, VerifyError};
use noid_poseidon2b::primitives::Address;
use noid_rpc::types::{SlotInfo, SlotProofInfo, SLOT_PROOF_MAX_INDICES, SLOT_PROOF_MAX_SEGMENTS};
use noid_tx::native_assets::NATIVE_CREATION_TAG;
use serde_json::Value;

/// `build_view`, as the node runs it for slots already in memory.
fn upstream_proof(state: &ChainState, header: &BlockHeader, indices: &[u32]) -> SlotProofInfo {
    assert!(!indices.is_empty() && indices.len() <= SLOT_PROOF_MAX_INDICES);
    assert!(indices.windows(2).all(|p| p[0] < p[1]));
    let depth = header.log_slots;
    assert_eq!(state.state.log_slots(), depth as usize);
    assert_eq!(state.cached_state_root(), header.state_root);
    let seg = state.state.effective_log_segment_size();
    let segments: std::collections::BTreeSet<_> = indices.iter().map(|i| i >> seg).collect();
    assert!(segments.len() <= SLOT_PROOF_MAX_SEGMENTS, "request spans too many segments");
    let values: Vec<SlotValue> = indices.iter().map(|&i| state.state.slot(i)).collect();
    let leaves: Vec<_> = values.iter().copied().map(slot_leaf_hash).collect();
    let siblings = state.exact_frontier_siblings(indices, depth).unwrap();
    assert_eq!(reconstruct_root(indices, &leaves, &siblings, depth).unwrap(), header.state_root);
    let slots = indices
        .iter()
        .zip(values)
        .map(|(&slot_index, slot)| {
            let empty = slot == SlotValue::EMPTY;
            let mut owner = [0u8; 32];
            owner[..16].copy_from_slice(&slot.owner_hi.0.to_le_bytes());
            owner[16..].copy_from_slice(&slot.owner_lo.0.to_le_bytes());
            SlotInfo {
                slot_index,
                value: slot.amount(),
                creation_id: slot.creation_id(),
                owner: if empty { String::new() } else { Address(owner).to_bech32() },
                empty,
            }
        })
        .collect();
    SlotProofInfo {
        height: header.height,
        block_hash: hex::encode(up_block_id(header)),
        state_root: hex::encode(header.state_root),
        log_slots: depth,
        slots,
        siblings: siblings.iter().map(hex::encode).collect(),
    }
}

/// A State and the header committing to it, at the v2.1 activation height.
fn chain(log_slots: u32, slots: &[(u32, SlotValue)], alloc_counter: u64) -> (ChainState, BlockHeader) {
    let activation = params::V2_1_ACTIVATION_HEIGHT.expect("v2.1 activation");
    let state = ChainState::from_sparse_utxos_at(log_slots as usize, slots, alloc_counter, activation).unwrap();
    let mut header = genesis_header();
    header.height = activation;
    header.log_slots = log_slots;
    header.alloc_counter = alloc_counter;
    header.active_slot_count = slots.len() as u64;
    header.state_root = state.cached_state_root();
    (state, header)
}

/// The phone's view of the same header: parsed from the 212 wire bytes.
fn phone_header(header: &BlockHeader) -> (Header, [u8; 32]) {
    let mut wire = Vec::new();
    header.encode(&mut wire);
    let h = Header::from_bytes(&wire).expect("the phone parses the node's header bytes");
    let id = phone_block_id(&h);
    assert_eq!(id, up_block_id(header), "the phone computes the node's block id");
    (h, id)
}

/// The node's JSON as the wallet server forwards it: creation ids as decimal
/// strings so they stay exact in JavaScript (backend/src/rpc.ts).
fn as_forwarded(proof: &SlotProofInfo) -> Value {
    let mut v = serde_json::to_value(proof).unwrap();
    for s in v["slots"].as_array_mut().unwrap() {
        let id = s["creation_id"].as_u64().unwrap();
        s["creation_id"] = Value::String(id.to_string());
    }
    v
}

fn verify(json: &Value, header: &Header, id: &[u8; 32], wanted: &[u32]) -> Result<Vec<phone::ProvenSlot>, VerifyError> {
    match serde_json::from_value::<phone::SlotProof>(json.clone()) {
        Ok(p) => phone::verify(&p, header, id, wanted),
        Err(e) => Err(VerifyError::BadSlot(format!("unreadable: {e}"))),
    }
}

fn owner(n: u8) -> Address {
    Address(std::array::from_fn(|i| n.wrapping_add(i as u8)))
}

#[test]
fn upstream_fixture_live_empty_and_native_slots() {
    // Upstream's own test State (slot_proof.rs `fixture`): a coin, a native record.
    let slots = [
        (2, SlotValue::with_owner_fields(41, 1, owner(1).as_fields())),
        (9, SlotValue::with_owner_fields(0, NATIVE_CREATION_TAG | 2, Address([7; 32]).as_fields())),
    ];
    let (state, header) = chain(4, &slots, 2);
    let (h, id) = phone_header(&header);
    let wanted = [2, 3, 9];
    let proof = upstream_proof(&state, &header, &wanted);

    for json in [serde_json::to_value(&proof).unwrap(), as_forwarded(&proof)] {
        let proven = verify(&json, &h, &id, &wanted).expect("a node-built proof verifies on the phone");
        assert_eq!(proven[0].value, 41);
        assert_eq!(proven[0].creation_id, "1");
        assert_eq!(proven[0].owner, owner(1).to_bech32());
        assert!(proven[1].empty && proven[1].owner.is_empty());
        assert!(!proven[2].empty);
        assert_eq!(proven[2].value, 0);
        assert_eq!(proven[2].creation_id, (NATIVE_CREATION_TAG | 2).to_string());
    }
}

#[test]
fn mainnet_shaped_state_across_segments() {
    // Mainnet depth (2^24 slots, 2^16-slot segments): coins in many segments,
    // native records among them, creation ids up to the allocator count.
    let mut slots = Vec::new();
    let mut next_id = 1u64;
    for k in 0..300u32 {
        let index = (k * 55_921 + 7) % (1 << 24);
        // Coins and native records share the allocator's sequence.
        let value = if k % 7 == 0 {
            SlotValue::with_owner_fields(0, NATIVE_CREATION_TAG | next_id, owner(200).as_fields())
        } else {
            SlotValue::with_owner_fields(1_000 + u64::from(k) * 9_973, next_id, owner((k % 5) as u8).as_fields())
        };
        next_id += 1;
        slots.push((index, value));
    }
    slots.sort_by_key(|s| s.0);
    slots.dedup_by_key(|s| s.0);
    let (state, header) = chain(24, &slots, next_id - 1);
    assert_eq!(state.state.effective_log_segment_size(), 16, "mainnet segment size");
    let (h, id) = phone_header(&header);

    // Requests the way the wallet server cuts them: at most 128 indices and
    // 8 segments each, live slots mixed with empty ones.
    let mut all: Vec<u32> = slots.iter().map(|s| s.0).collect();
    all.extend([1, 65_536, 65_537, 8_000_000, (1 << 24) - 1]);
    all.sort_unstable();
    all.dedup();
    let mut pieces: Vec<Vec<u32>> = vec![];
    let mut cur: Vec<u32> = vec![];
    let mut segs = std::collections::BTreeSet::new();
    for &i in &all {
        let s = i >> 16;
        if cur.len() == SLOT_PROOF_MAX_INDICES || (!segs.contains(&s) && segs.len() == SLOT_PROOF_MAX_SEGMENTS) {
            pieces.push(std::mem::take(&mut cur));
            segs.clear();
        }
        segs.insert(s);
        cur.push(i);
    }
    pieces.push(cur);
    assert!(pieces.len() > 5, "the test spans many pieces");

    let mut checked = 0;
    for wanted in &pieces {
        let proof = upstream_proof(&state, &header, wanted);
        let proven = verify(&as_forwarded(&proof), &h, &id, wanted).expect("every piece verifies");
        for (p, &i) in proven.iter().zip(wanted.iter()) {
            assert_eq!(p.slot_index, i);
            let expect = slots.iter().find(|s| s.0 == i).map(|s| s.1).unwrap_or(SlotValue::EMPTY);
            assert_eq!(p.value, expect.amount());
            assert_eq!(p.creation_id, expect.creation_id().to_string());
            assert_eq!(p.empty, expect == SlotValue::EMPTY);
            checked += 1;
        }
    }
    assert_eq!(checked, all.len());
}

#[test]
fn every_kind_of_change_is_refused() {
    let slots = [
        (2, SlotValue::with_owner_fields(41, 1, owner(1).as_fields())),
        (5, SlotValue::with_owner_fields(1_250_000, 2, owner(3).as_fields())),
        (9, SlotValue::with_owner_fields(0, NATIVE_CREATION_TAG | 2, Address([7; 32]).as_fields())),
    ];
    let (state, header) = chain(4, &slots, 3);
    let (h, id) = phone_header(&header);
    let wanted = [2, 3, 5, 9];
    let good = as_forwarded(&upstream_proof(&state, &header, &wanted));
    assert!(verify(&good, &h, &id, &wanted).is_ok());

    let changes: Vec<(&str, Box<dyn Fn(&mut Value)>)> = vec![
        ("coin amount", Box::new(|v| v["slots"][2]["value"] = 1_250_001.into())),
        ("creation id", Box::new(|v| v["slots"][2]["creation_id"] = "3".into())),
        ("owner", Box::new(|v| v["slots"][2]["owner"] = owner(4).to_bech32().into())),
        ("slot index", Box::new(|v| v["slots"][0]["slot_index"] = 1.into())),
        ("empty slot claimed full", Box::new(|v| {
            v["slots"][1]["empty"] = false.into();
            v["slots"][1]["value"] = 5.into();
            v["slots"][1]["owner"] = owner(1).to_bech32().into();
        })),
        ("coin claimed empty", Box::new(|v| {
            v["slots"][2]["empty"] = true.into();
            v["slots"][2]["value"] = 0.into();
            v["slots"][2]["creation_id"] = "0".into();
            v["slots"][2]["owner"] = "".into();
        })),
        ("empty flag only", Box::new(|v| v["slots"][2]["empty"] = true.into())),
        ("sibling bit", Box::new(|v| {
            let mut s = hex::decode(v["siblings"][0].as_str().unwrap()).unwrap();
            s[0] ^= 1;
            v["siblings"][0] = hex::encode(s).into();
        })),
        ("extra sibling", Box::new(|v| v["siblings"].as_array_mut().unwrap().push(hex::encode([0u8; 32]).into()))),
        ("missing sibling", Box::new(|v| { v["siblings"].as_array_mut().unwrap().pop(); })),
        ("dropped slot", Box::new(|v| { v["slots"].as_array_mut().unwrap().remove(1); })),
        ("other State root", Box::new(|v| v["state_root"] = hex::encode([1u8; 32]).into())),
        ("other block", Box::new(|v| v["block_hash"] = hex::encode([2u8; 32]).into())),
        ("other height", Box::new(|v| v["height"] = (v["height"].as_u64().unwrap() + 1).into())),
        ("other depth", Box::new(|v| v["log_slots"] = 5.into())),
        ("creation id not a number", Box::new(|v| v["slots"][0]["creation_id"] = "1x".into())),
    ];
    for (what, change) in changes {
        let mut bad = good.clone();
        change(&mut bad);
        assert!(verify(&bad, &h, &id, &wanted).is_err(), "a changed {what} must be refused");
    }

    // A proof for other slots than the phone asked for.
    let other = as_forwarded(&upstream_proof(&state, &header, &[2, 3, 5]));
    assert_eq!(verify(&other, &h, &id, &wanted), Err(VerifyError::OtherSlots));
    // A genuine proof checked against a different header the phone holds.
    let mut moved = header.clone();
    moved.timestamp += 1;
    let (h2, id2) = phone_header(&moved);
    assert_eq!(verify(&good, &h2, &id2, &wanted), Err(VerifyError::OtherBlock));
}

/// A mined coin (creation id `2^63 | height`, past JavaScript's exact range),
/// a regular coin, a native record and an empty slot. Writes the node's exact
/// JSON-RPC answer to `PROOF_FIXTURE_OUT` when set, for the wallet server's
/// test (backend/test/proofs.test.ts), which checks that the server forwards
/// it exactly as `as_forwarded` does.
#[test]
fn mined_coin_ids_stay_exact_and_fixture_for_the_wallet_server() {
    let activation = params::V2_1_ACTIVATION_HEIGHT.unwrap();
    let mined = (1u64 << 63) | (activation - 3);
    let slots = [
        (1, SlotValue::with_owner_fields(250_000_000, mined, owner(1).as_fields())),
        (6, SlotValue::with_owner_fields(7_400, 2, owner(1).as_fields())),
        (12, SlotValue::with_owner_fields(0, NATIVE_CREATION_TAG | 1, Address([9; 32]).as_fields())),
    ];
    let (state, header) = chain(4, &slots, 2);
    let (h, id) = phone_header(&header);
    let wanted = [1, 6, 9, 12];
    let proof = upstream_proof(&state, &header, &wanted);
    let proven = verify(&as_forwarded(&proof), &h, &id, &wanted).unwrap();
    assert_eq!(proven[0].creation_id, mined.to_string());
    assert_eq!(proven[0].value, 250_000_000);
    assert!(mined > (1u64 << 53), "past JavaScript's exact integers");

    if let Ok(path) = std::env::var("PROOF_FIXTURE_OUT") {
        // The node answers JSON-RPC through jsonrpsee: compact serde_json.
        let answer = serde_json::to_string(&serde_json::json!({"jsonrpc": "2.0", "id": 1, "result": proof})).unwrap();
        assert!(answer.contains(&format!("\"creation_id\":{mined}")), "a bare JSON number on the wire");
        let mut wire = Vec::new();
        header.encode(&mut wire);
        let fixture = serde_json::json!({
            "about": "Parano1d getSlotProof answer built by upstream code (tools/slot-proof-check), and the same proof as the wallet server must forward it.",
            "upstream_rev": "e6d324ff70fa7d1da9965ba4221ad72c4aebc2e3",
            "node_answer": answer,
            "forwarded": as_forwarded(&proof),
            "header_hex": hex::encode(wire),
            "wanted": wanted,
        });
        std::fs::write(path, serde_json::to_string_pretty(&fixture).unwrap() + "\n").unwrap();
    }
}
