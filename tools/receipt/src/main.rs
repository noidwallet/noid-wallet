//! noid-receipt: build the public receipt for a NOID wallet native action.
//!
//! The node keeps full blocks for about 42 blocks (`getBlock`), without the
//! native openings, and no RPC serves openings or receipts to clients. The
//! phone's own intent carries the openings, so (like the official web
//! wallet's receipt endpoint) the receipt is built from:
//! - the canonical pages and Merkle path, from the block;
//! - the openings, from the phone's intent (its pages must be the block's).
//!
//! This mirrors noid_chain's `native_receipt_for_group` and checks the result
//! with noid_chain's own `native_receipt_details`, `verify_merkle_inclusion`
//! and `verify_against_header`. The media service checks it again with its
//! node (`paranoid_verifyReceipt`) before publishing anything.
//!
//! stdin:  {"block_hex", "header_hex", "parent_hex", "txid", "intent_hex"}
//! stdout: {"receipt_hex", "height", "bound": [{"kind", "metadata_hash", ...}]}
//!         or {"error": "..."} with exit code 1.
//!
//! Check mode, for queueing a phone's details before the block exists:
//! stdin:  {"mode": "check", "txid", "intent_hex"}
//! stdout: {"bound": [...]} when the intent is well formed, its logical
//!         transaction ID is `txid`, and it creates the bound items.

use std::io::Read;

use noid_chain::block::native_assets::{try_compute_logical_txids_at, validate_scheduled_block_page_stream, ScheduledSpendKind};
use noid_chain::consensus::receipt::{native_receipt_details, summary_from_pages};
use noid_chain::consensus::wire_limits::MAX_RPC_RECEIPT_BYTES;
use noid_chain::consensus::{verify_against_header, verify_merkle_inclusion, ParanoidReceipt};
use noid_chain::{block_id, tx_tree, Block, BlockHeader};
use noid_tx::native_assets::transition::NativeOperation;
use noid_tx::native_assets::wire::NativeIntent;
use noid_tx::native_assets::NativeOpening;
use noid_tx::TxPage;
use serde::Deserialize;
use serde_json::{json, Value};

const NATIVE_RECEIPT_MAGIC: &[u8; 4] = b"NAR1";
const RECEIPT_CONSTRUCTION_MARKER: u8 = 0x02;
const MAX_INPUT_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckInput {
    mode: String,
    txid: String,
    intent_hex: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    block_hex: String,
    header_hex: String,
    parent_hex: String,
    txid: String,
    intent_hex: String,
}

fn hexbytes(s: &str, what: &str) -> Result<Vec<u8>, String> {
    hex::decode(s).map_err(|_| format!("{what}: not hex"))
}

fn build(input: &Input) -> Result<Value, String> {
    let block = Block::from_bytes(&hexbytes(&input.block_hex, "block")?).map_err(|e| format!("block: {e:?}"))?;
    let header = BlockHeader::from_bytes(&hexbytes(&input.header_hex, "header")?).map_err(|e| format!("header: {e:?}"))?;
    let parent = BlockHeader::from_bytes(&hexbytes(&input.parent_hex, "parent")?).map_err(|e| format!("parent: {e:?}"))?;
    let txid: [u8; 32] = hexbytes(&input.txid, "txid")?.try_into().map_err(|_| "txid: length".to_string())?;
    let phone = NativeIntent::from_bytes(&hexbytes(&input.intent_hex, "intent")?).map_err(|e| format!("intent: {e}"))?;

    if block_id(&block.header) != block_id(&header) {
        return Err("the block body is not the header's".into());
    }
    if header.prev_block_hash != block_id(&parent) || parent.height.checked_add(1) != Some(header.height) {
        return Err("the parent does not link".into());
    }

    let stream = validate_scheduled_block_page_stream(&block.transactions, block.header.height).map_err(|e| e.to_string())?;
    let hashes: Vec<[u8; 32]> = try_compute_logical_txids_at(&block.transactions, block.header.height)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|h| h.0)
        .collect();
    let (index, group) = stream
        .groups()
        .enumerate()
        .find(|(_, g)| g.logical_txid().0 == txid)
        .ok_or("the transaction is not in this block")?;
    if !matches!(group.kind, ScheduledSpendKind::Native(_)) {
        return Err("not a native action".into());
    }
    let pages: Vec<TxPage> = block.transactions[group.body_start..group.body_start + group.page_count]
        .iter()
        .map(|tx| TxPage { body: tx.body.clone() })
        .collect();
    // The phone's pages must be exactly the confirmed ones (its proof is not
    // part of a receipt).
    if phone.pages != pages {
        return Err("the intent's pages differ from the confirmed transaction".into());
    }
    let intent = NativeIntent::from_pages_with_openings(pages, |root| phone.opening(root)).map_err(|e| e.to_string())?;
    let logical_index = stream.user_start_index() + index;
    let mut encoded = NATIVE_RECEIPT_MAGIC.to_vec();
    encoded.extend_from_slice(&block.header.to_bytes());
    encoded.extend_from_slice(&parent.to_bytes());
    encoded.extend_from_slice(&intent.to_bytes().map_err(|e| e.to_string())?);
    let receipt = ParanoidReceipt {
        construction_marker: RECEIPT_CONSTRUCTION_MARKER,
        paged_spend: encoded,
        tx_index: u16::try_from(logical_index).map_err(|_| "position")?,
        tx_count: u16::try_from(hashes.len()).map_err(|_| "count")?,
        merkle_path: tx_tree::path_from_hashes(&hashes, logical_index),
        claimed_root: block.header.tx_root,
        claimed_height: block.header.height,
        summary: summary_from_pages(&intent.pages, block.header.height, block.header.timestamp),
    };
    if receipt.to_bytes().len() > MAX_RPC_RECEIPT_BYTES {
        return Err("the receipt is larger than nodes accept".into());
    }
    let details = native_receipt_details(&receipt).ok_or("noid_chain rejected the receipt")?;
    if !verify_merkle_inclusion(&receipt) || !verify_against_header(&receipt, &header) {
        return Err("the receipt does not verify against the header".into());
    }
    let bound = bound_items(details.operation, details.outputs.iter().map(|c| c.opening));
    Ok(json!({
        "receipt_hex": hex::encode(receipt.to_bytes()),
        "height": block.header.height,
        "authority": details.authority.to_bech32(),
        "bound": bound,
    }))
}

/// The collections and NFTs an action creates: what may be published for it.
fn bound_items(operation: NativeOperation, outputs: impl Iterator<Item = Option<NativeOpening>>) -> Vec<Value> {
    let mut bound = Vec::new();
    for opening in outputs {
        match (operation, opening) {
            (NativeOperation::CreateCollection { .. }, Some(NativeOpening::NftCollection(c))) if c.issued_items == 0 => {
                bound.push(json!({"kind": "collection", "metadata_hash": hex::encode(c.metadata), "collection_id": hex::encode(c.collection.0), "creator": c.creator.to_bech32()}));
            }
            (NativeOperation::MintNft, Some(NativeOpening::NftItem(n))) => {
                bound.push(json!({"kind": "nft", "metadata_hash": hex::encode(n.metadata), "collection_id": hex::encode(n.collection.0), "serial": n.serial.to_string(), "owner": n.owner.to_bech32()}));
            }
            _ => {}
        }
    }
    bound
}

/// Check mode: the phone's intent is well formed, is the transaction `txid`
/// and creates the listed items. Its proof is not checked here (the node
/// did that on submission); only a confirmed transaction is ever published.
fn check(input: &CheckInput) -> Result<Value, String> {
    if input.mode != "check" {
        return Err("unknown mode".into());
    }
    let txid: [u8; 32] = hexbytes(&input.txid, "txid")?.try_into().map_err(|_| "txid: length".to_string())?;
    let intent = NativeIntent::from_bytes(&hexbytes(&input.intent_hex, "intent")?).map_err(|e| format!("intent: {e}"))?;
    let facts = intent.validate_structure().map_err(|e| format!("intent: {e}"))?;
    if facts.logical_txid.0 != txid {
        return Err("the intent is a different transaction".into());
    }
    let bound = bound_items(facts.operation, intent.output_openings.iter().copied());
    Ok(json!({ "authority": facts.authority.to_bech32(), "bound": bound }))
}

fn main() {
    let mut text = String::new();
    let result = std::io::stdin()
        .take(MAX_INPUT_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|e| e.to_string())
        .and_then(|n| if n as u64 > MAX_INPUT_BYTES { Err("input too large".into()) } else { Ok(()) })
        .and_then(|_| {
            if serde_json::from_str::<Value>(&text).ok().and_then(|v| v.get("mode").cloned()).is_some() {
                serde_json::from_str::<CheckInput>(&text).map_err(|e| format!("input: {e}")).and_then(|i| check(&i))
            } else {
                serde_json::from_str::<Input>(&text).map_err(|e| format!("input: {e}")).and_then(|input| build(&input))
            }
        });
    match result {
        Ok(v) => println!("{v}"),
        Err(e) => {
            println!("{}", json!({ "error": e }));
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result_hex(dir: &str, name: &str) -> String {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(format!("{dir}/{name}")).unwrap()).unwrap();
        v["result"].as_str().unwrap().to_string()
    }

    /// Check mode on real planner plans (PLAN_FILE=collection or mint plan).
    #[test]
    #[ignore]
    fn check_mode_on_a_real_plan() {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(std::env::var("PLAN_FILE").unwrap()).unwrap()).unwrap();
        let intent_hex = v["result"]["unsigned_intent_hex"].as_str().unwrap().to_string();
        let intent = NativeIntent::from_bytes(&hex::decode(&intent_hex).unwrap()).unwrap();
        let txid = hex::encode(intent.validate_structure().unwrap().logical_txid.0);
        let out = check(&CheckInput { mode: "check".into(), txid: txid.clone(), intent_hex: intent_hex.clone() }).unwrap();
        println!("{out}");
        assert!(!out["bound"].as_array().unwrap().is_empty());
        let wrong = check(&CheckInput { mode: "check".into(), txid: "00".repeat(32), intent_hex });
        assert!(wrong.is_err());
    }

    /// Real block from mainnet (BLOCK_DIR with block.json, header.json,
    /// parent.json, receipt-tx.txt and the sender's intent.hex).
    #[test]
    #[ignore]
    fn real_block() {
        let dir = std::env::var("BLOCK_DIR").unwrap();
        let line = std::fs::read_to_string(format!("{dir}/receipt-tx.txt")).unwrap();
        let input = Input {
            block_hex: result_hex(&dir, "block.json"),
            header_hex: result_hex(&dir, "header.json"),
            parent_hex: result_hex(&dir, "parent.json"),
            txid: line.split_whitespace().next().unwrap().into(),
            intent_hex: std::fs::read_to_string(format!("{dir}/intent.hex")).unwrap_or_default().trim().into(),
        };
        println!("{:?}", build(&input));
    }
}
