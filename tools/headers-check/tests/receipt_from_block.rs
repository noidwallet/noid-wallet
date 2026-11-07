//! Can our server build a publishable receipt for a phone's native action?
//!
//! The node serves full blocks (getBlock) for about 42 blocks, but without the
//! native openings, and no RPC serves openings. The phone's own intent carries
//! them, which is why the official web wallet posts {txid, intent_hex} to get
//! a receipt. `receipt_from_intent` mirrors noid_chain's
//! native_receipt_for_group, taking pages from the canonical block and
//! openings from the phone's intent, then checks the result with noid_chain's
//! own native_receipt_details, verify_merkle_inclusion and
//! verify_against_header.
//!
//! BLOCK_DIR=<dir with block.json header.json parent.json receipt-tx.txt [intent.hex]> \
//!   cargo test --release --test receipt_from_block -- --ignored --nocapture

use noid_chain::block::native_assets::{
    try_compute_logical_txids_at, validate_scheduled_block_page_stream, ScheduledSpendKind,
};
use noid_chain::consensus::receipt::native_receipt_details;
use noid_chain::consensus::receipt::summary_from_pages;
use noid_chain::consensus::{verify_against_header, verify_merkle_inclusion, ParanoidReceipt};
use noid_chain::{block_id, tx_tree, Block, BlockHeader};
use noid_tx::native_assets::wire::NativeIntent;
use noid_tx::TxPage;

const NATIVE_RECEIPT_MAGIC: &[u8; 4] = b"NAR1";
const RECEIPT_CONSTRUCTION_MARKER: u8 = 0x02;

fn result_hex(path: &str) -> Vec<u8> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    hex::decode(v["result"].as_str().expect("a retained block / header")).unwrap()
}

/// Where the action sits in the block and its Merkle path (no openings needed).
fn locate(block: &Block, txid: &[u8; 32]) -> Result<(usize, usize, usize, usize, Vec<[u8; 32]>), String> {
    let stream = validate_scheduled_block_page_stream(&block.transactions, block.header.height)
        .map_err(|e| e.to_string())?;
    let hashes: Vec<[u8; 32]> = try_compute_logical_txids_at(&block.transactions, block.header.height)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|h| h.0)
        .collect();
    for (i, group) in stream.groups().enumerate() {
        if group.logical_txid().0 == *txid {
            if !matches!(group.kind, ScheduledSpendKind::Native(_)) {
                return Err("not a native action".into());
            }
            return Ok((stream.user_start_index() + i, group.body_start, group.page_count, hashes.len(), hashes));
        }
    }
    Err("txid not in this block".into())
}

/// The server-side builder: canonical pages from the block, openings from the phone.
fn receipt_from_intent(
    block: &Block,
    parent: &BlockHeader,
    txid: &[u8; 32],
    phone_intent: &NativeIntent,
) -> Result<ParanoidReceipt, String> {
    let (index, start, count, tx_count, hashes) = locate(block, txid)?;
    let pages: Vec<TxPage> = block.transactions[start..start + count]
        .iter()
        .map(|tx| TxPage { body: tx.body.clone() })
        .collect();
    let intent = NativeIntent::from_pages_with_openings(pages, |root| phone_intent.opening(root))
        .map_err(|e| e.to_string())?;
    let mut encoded = NATIVE_RECEIPT_MAGIC.to_vec();
    encoded.extend_from_slice(&block.header.to_bytes());
    encoded.extend_from_slice(&parent.to_bytes());
    encoded.extend_from_slice(&intent.to_bytes().map_err(|e| e.to_string())?);
    Ok(ParanoidReceipt {
        construction_marker: RECEIPT_CONSTRUCTION_MARKER,
        paged_spend: encoded,
        tx_index: index as u16,
        tx_count: tx_count as u16,
        merkle_path: tx_tree::path_from_hashes(&hashes, index),
        claimed_root: block.header.tx_root,
        claimed_height: block.header.height,
        summary: summary_from_pages(&intent.pages, block.header.height, block.header.timestamp),
    })
}

#[test]
#[ignore]
fn receipt_for_a_phone_action_from_public_block_data() {
    let dir = std::env::var("BLOCK_DIR").expect("BLOCK_DIR");
    let block = Block::from_bytes(&result_hex(&format!("{dir}/block.json"))).expect("plain block");
    let header = BlockHeader::from_bytes(&result_hex(&format!("{dir}/header.json"))).unwrap();
    let parent = BlockHeader::from_bytes(&result_hex(&format!("{dir}/parent.json"))).unwrap();
    let line = std::fs::read_to_string(format!("{dir}/receipt-tx.txt")).unwrap();
    let txid: [u8; 32] = hex::decode(line.split_whitespace().next().unwrap()).unwrap().try_into().unwrap();

    assert_eq!(block_id(&block.header), block_id(&header), "body is the canonical block");
    assert_eq!(block.header.prev_block_hash, block_id(&parent), "parent links");

    // Half 1: the block alone proves where the action is.
    let (index, _, pages, tx_count, hashes) = locate(&block, &txid).expect("action in block");
    assert_eq!(tx_tree::root_from_hashes(&hashes), header.tx_root, "logical txids rebuild the header's tx root");
    println!("block side OK: action {index} of {tx_count}, {pages} page(s), height {}", header.height);

    // Half 2: needs the phone's intent (its openings). Run with intent.hex present.
    let intent_path = format!("{dir}/intent.hex");
    let Ok(intent_hex) = std::fs::read_to_string(&intent_path) else {
        let empty = NativeIntent { pages: vec![], input_openings: vec![], output_openings: vec![], dependencies: vec![], authorization_bytes: vec![] };
        match receipt_from_intent(&block, &parent, &txid, &empty) {
            Ok(_) => println!("this action needed no openings"),
            Err(e) => println!("without the sender's intent: {e} (expected: openings only come from the phone)"),
        }
        return;
    };
    let phone = NativeIntent::from_bytes(&hex::decode(intent_hex.trim()).unwrap()).expect("intent");
    let receipt = receipt_from_intent(&block, &parent, &txid, &phone).expect("receipt");
    assert!(native_receipt_details(&receipt).is_some(), "noid_chain accepts it as a native receipt");
    assert!(verify_merkle_inclusion(&receipt));
    assert!(verify_against_header(&receipt, &header));
    let bytes = receipt.to_bytes();
    println!("receipt OK: {} bytes", bytes.len());
    std::fs::write(format!("{dir}/receipt.hex"), hex::encode(&bytes)).unwrap();
}
