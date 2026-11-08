//! NFT collections, minting and token burns (NOID 1.3).
//!
//! Same model as token sends (native_send.rs): the wallet server asks its
//! node's stateless planner (`paranoid_prepareNativeIntent`) for an unsigned
//! plan from this phone's address, and nothing in it is trusted. This module
//! decodes it with the official `noid_tx` code, runs `NativeIntent::checked`,
//! checks every input and output against what the user asked for, adds the
//! NOID wallet fee as one plain output (consensus accepts it; checked on real
//! mainnet plans), runs the official check again and only then proves.
//!
//! Actions:
//! - create a collection: one new collection record created by this address
//!   with the requested size and metadata, paid with this address's NOID;
//! - mint NFTs into a collection this address created: the collection record
//!   advances by exactly the minted count, and each new NFT goes to this
//!   address, unlocked, with the requested metadata and the next serial;
//! - burn tokens: the official redemption (`RedeemToken`), which destroys the
//!   requested units of this address's token and pays their NOID backing back
//!   from the token's reserve.

use noid_poseidon2b::primitives::{derive_address, Address};
use noid_tx::native_assets::transition::NativeOperation;
use noid_tx::native_assets::NativeOpening;
use noid_tx::MAX_PAGED_SPEND_OUTPUTS;
use serde::{Deserialize, Serialize};

use crate::keys::{parse_address, MasterSecret};
use crate::native_send::{add_wallet_fee, bad, decode_plan, hex32, parse_u64, prove_and_encode, Decoded, NativePlan, NoidInput};
use crate::Error;

/// NOID wallet fees in μNOID. Must match app/src/lib/walletFee.ts.
pub const COLLECTION_WALLET_FEE: u64 = 50_000; // 0.05 NOID
pub const MINT_WALLET_FEE_PER_NFT: u64 = 10_000; // 0.01 NOID per NFT
pub const BURN_WALLET_FEE: u64 = 5_000; // 0.005 NOID

/// The planner allows the collection record plus NFTs within the output
/// limit minus two (collection and change); one more output is our fee.
pub const MAX_MINT_BATCH: usize = MAX_PAGED_SPEND_OUTPUTS - 3;

/// Largest collection size a user can choose (the protocol allows any u64).
pub const MAX_COLLECTION_ITEMS: u64 = 1_000_000_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    #[serde(rename_all = "camelCase")]
    CreateCollection { maximum_items: String, metadata_hash: String },
    #[serde(rename_all = "camelCase")]
    MintNfts { collection_id: String, metadata_hashes: Vec<String> },
    #[serde(rename_all = "camelCase")]
    BurnToken { asset_id: String, units: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeActionRequest {
    pub plan: NativePlan,
    pub action: Action,
    pub slot_hints: Vec<u32>,
    pub relay_floor: u64,
}

/// The review: every figure computed on the phone from the decoded plan.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct NativeActionReview {
    pub kind: &'static str,
    pub collection_id: Option<String>,
    pub maximum_items: Option<String>,
    pub first_serial: Option<String>,
    pub last_serial: Option<String>,
    pub metadata_hashes: Vec<String>,
    pub asset_id: Option<String>,
    pub units: Option<String>,
    /// NOID backing paid back by a burn, μNOID.
    pub redemption: u64,
    /// Network fee, μNOID (including the extra output for the wallet fee).
    pub network_fee: u64,
    pub wallet_fee: u64,
    /// NOID leaving this address: network fee plus wallet fee (a burn's
    /// redemption comes back on top of what is left).
    pub noid_debit: u64,
    pub input_count: usize,
    pub output_count: usize,
    pub parent_height: u64,
    pub parent_id: String,
    pub txid: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltNativeAction {
    pub review: NativeActionReview,
    pub intent_hex: String,
    pub txid: String,
    pub noid_inputs: Vec<NoidInput>,
    pub record_input_slots: Vec<u32>,
    /// The same records with their creation IDs: a slot can be reused, a
    /// creation ID never (the refused-transaction guard compares both).
    pub record_inputs: Vec<NoidInput>,
    pub output_slots: Vec<u32>,
    pub prove_ms: u64,
}

struct Prepared {
    intent: noid_tx::native_assets::wire::NativeIntent,
    chain: [u8; 32],
    height: u64,
    review: NativeActionReview,
}

fn digest(s: &str, what: &str) -> Result<[u8; 32], Error> {
    if s.len() != 64 || !s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return Err(Error::msg(format!("{what} must be 64 lowercase hex characters.")));
    }
    hex32(s, what)
}

fn prepare(owner: Address, req: &NativeActionRequest) -> Result<Prepared, Error> {
    let Decoded { mut intent, facts, chain, height, parent } = decode_plan(owner, &req.plan)?;
    let op = facts.pages.operation;
    let mut review = NativeActionReview::default();

    // Plain NOID: spent only from this address, and only change comes back
    // here. No plain output goes anywhere else (the fee output is ours, added
    // below).
    let mut change: Vec<usize> = Vec::new();
    for (i, claim) in facts.outputs.iter().enumerate() {
        if claim.opening.is_none() {
            if claim.output.owner != owner {
                return Err(bad("NOID goes to another address"));
            }
            change.push(i);
        }
    }
    if change.len() > 1 {
        return Err(bad("more outputs than this action needs"));
    }
    for claim in &facts.inputs {
        if claim.opening.is_none() && claim.root != owner {
            return Err(bad("it spends NOID that isn't yours"));
        }
    }
    let records_in: Vec<&NativeOpening> = facts.inputs.iter().filter_map(|c| c.opening.as_ref()).collect();
    let records_out: Vec<&NativeOpening> = facts.outputs.iter().filter_map(|c| c.opening.as_ref()).collect();

    let wallet_fee = match &req.action {
        Action::CreateCollection { maximum_items, metadata_hash } => {
            let max = parse_u64(maximum_items, "The collection size")?;
            if max == 0 || max > MAX_COLLECTION_ITEMS {
                return Err(Error::msg("Choose a collection size from 1 to 1,000,000,000."));
            }
            let metadata = digest(metadata_hash, "The metadata hash")?;
            if !matches!(op, NativeOperation::CreateCollection { .. }) {
                return Err(bad("it is a different operation"));
            }
            if !records_in.is_empty() {
                return Err(bad("it spends something you didn't choose"));
            }
            let [NativeOpening::NftCollection(c)] = records_out.as_slice() else {
                return Err(bad("an output you didn't ask for"));
            };
            if c.creator != owner || c.maximum_items != max || c.issued_items != 0 || c.metadata != metadata {
                return Err(bad("the collection differs from your request"));
            }
            review.kind = "create_collection";
            review.collection_id = Some(hex::encode(c.collection.0));
            review.maximum_items = Some(max.to_string());
            review.metadata_hashes = vec![metadata_hash.clone()];
            COLLECTION_WALLET_FEE
        }

        Action::MintNfts { collection_id, metadata_hashes } => {
            let n = metadata_hashes.len();
            if n == 0 || n > MAX_MINT_BATCH {
                return Err(Error::msg(format!("Mint from 1 to {MAX_MINT_BATCH} NFTs at a time.")));
            }
            let wanted = digest(collection_id, "The collection ID")?;
            let metadata = metadata_hashes
                .iter()
                .map(|h| digest(h, "The metadata hash"))
                .collect::<Result<Vec<_>, _>>()?;
            if op != NativeOperation::MintNft {
                return Err(bad("it is a different operation"));
            }
            let [NativeOpening::NftCollection(before)] = records_in.as_slice() else {
                return Err(bad("it spends something you didn't choose"));
            };
            if before.collection.0 != wanted || before.creator != owner {
                return Err(bad("it is not your collection"));
            }
            let first = before.issued_items.checked_add(1).ok_or_else(|| bad("serial"))?;
            let issued = before.issued_items.checked_add(n as u64).ok_or_else(|| bad("serial"))?;
            if issued > before.maximum_items {
                return Err(Error::coded("collection_full", "This collection has no room for that many NFTs."));
            }
            let mut collection_out = 0usize;
            let mut minted = vec![false; n];
            for record in &records_out {
                match record {
                    NativeOpening::NftCollection(after) => {
                        let mut expected = *before;
                        expected.issued_items = issued;
                        if *after != expected {
                            return Err(bad("the collection record changes in a way you didn't ask for"));
                        }
                        collection_out += 1;
                    }
                    NativeOpening::NftItem(item) => {
                        let k = item.serial.checked_sub(first).map(|k| k as usize).filter(|&k| k < n);
                        let Some(k) = k else {
                            return Err(bad("an NFT with an unexpected serial"));
                        };
                        if item.collection.0 != wanted
                            || item.owner != owner
                            || item.unlock_height != 0
                            || item.metadata != metadata[k]
                            || minted[k]
                        {
                            return Err(bad("an NFT differs from your request"));
                        }
                        minted[k] = true;
                    }
                    _ => return Err(bad("an output you didn't ask for")),
                }
            }
            if collection_out != 1 || minted.iter().any(|m| !m) || facts.transition.nft_items != n {
                return Err(bad("the minted NFTs differ from your request"));
            }
            review.kind = "mint_nfts";
            review.collection_id = Some(collection_id.clone());
            review.first_serial = Some(first.to_string());
            review.last_serial = Some(issued.to_string());
            review.metadata_hashes = metadata_hashes.clone();
            MINT_WALLET_FEE_PER_NFT * n as u64
        }

        Action::BurnToken { asset_id, units } => {
            let asset = digest(asset_id, "The token ID")?;
            let units = parse_u64(units, "The amount")?;
            if units == 0 {
                return Err(Error::msg("Enter an amount greater than zero."));
            }
            match op {
                NativeOperation::RedeemToken { asset: a } if a.0 == asset => {}
                _ => return Err(bad("it is a different operation")),
            }
            let mut reserve_in = None;
            let mut balance_in = 0u64;
            for record in &records_in {
                match record {
                    NativeOpening::TokenReserve(r) if r.asset.0 == asset && reserve_in.is_none() => reserve_in = Some(*r),
                    NativeOpening::TokenBalance(b) if b.asset.0 == asset && b.owner == owner && b.unlock_height <= height => {
                        balance_in = balance_in.checked_add(b.units).ok_or_else(|| bad("amount"))?;
                    }
                    _ => return Err(bad("it spends something you didn't choose")),
                }
            }
            let mut reserve_out = None;
            let mut balance_out = 0u64;
            let mut change_records = 0usize;
            for record in &records_out {
                match record {
                    NativeOpening::TokenReserve(r) if r.asset.0 == asset && reserve_out.is_none() => reserve_out = Some(*r),
                    NativeOpening::TokenBalance(b) if b.asset.0 == asset && b.owner == owner && b.unlock_height == 0 => {
                        balance_out = b.units;
                        change_records += 1;
                    }
                    _ => return Err(bad("an output you didn't ask for")),
                }
            }
            let (Some(rin), Some(rout)) = (reserve_in, reserve_out) else {
                return Err(bad("the token's reserve is missing"));
            };
            if change_records > 1 || balance_in.checked_sub(balance_out) != Some(units) || facts.transition.redeemed_units != units {
                return Err(bad("the burned amount differs"));
            }
            let redemption = facts.transition.redemption_micronoid;
            if rin.reserve_micronoid.checked_sub(rout.reserve_micronoid) != Some(redemption)
                || rin.outstanding_units.checked_sub(rout.outstanding_units) != Some(units)
                || rout.asset != rin.asset
                || rout.initial_supply != rin.initial_supply
                || rout.definition_root != rin.definition_root
            {
                return Err(bad("the token's reserve changes in a way you didn't ask for"));
            }
            review.kind = "burn_token";
            review.asset_id = Some(asset_id.clone());
            review.units = Some(units.to_string());
            review.redemption = redemption;
            BURN_WALLET_FEE
        }
    };

    let after = add_wallet_fee(&mut intent, &facts, &parent, chain, height, &change, wallet_fee, &req.slot_hints, req.relay_floor)?;
    review.network_fee = after.pages.fee;
    review.wallet_fee = wallet_fee;
    review.noid_debit = after.pages.fee + wallet_fee;
    review.input_count = after.inputs.len();
    review.output_count = after.outputs.len();
    review.parent_height = parent.height;
    review.parent_id = hex::encode(crate::headers::block_id(&parent));
    review.txid = hex::encode(after.pages.logical_txid.0);
    Ok(Prepared { intent, chain, height, review })
}

/// Check a plan for `owner` and work out the review, without the secret.
pub fn check_native_action(owner: &str, req: &NativeActionRequest) -> Result<NativeActionReview, Error> {
    Ok(prepare(parse_address(owner)?, req)?.review)
}

/// Check, add the wallet fee, prove and encode. The secret never leaves here.
pub fn build_native_action(secret: &MasterSecret, key_index: u32, req: &NativeActionRequest) -> Result<BuiltNativeAction, Error> {
    let spend = secret.derive_spend_secret(key_index);
    let owner = derive_address(&spend);
    let Prepared { mut intent, chain, height, review } = prepare(owner, req)?;
    let (bytes, facts, prove_ms) = prove_and_encode(spend, &mut intent, chain, height, &review.txid)?;
    Ok(BuiltNativeAction {
        txid: review.txid.clone(),
        intent_hex: hex::encode(bytes),
        noid_inputs: facts
            .inputs
            .iter()
            .filter(|c| c.opening.is_none())
            .map(|c| NoidInput { slot_index: c.input.slot_index, creation_id: c.input.creation_id.to_string() })
            .collect(),
        record_input_slots: facts.inputs.iter().filter(|c| c.opening.is_some()).map(|c| c.input.slot_index).collect(),
        record_inputs: facts
            .inputs
            .iter()
            .filter(|c| c.opening.is_some())
            .map(|c| NoidInput { slot_index: c.input.slot_index, creation_id: c.input.creation_id.to_string() })
            .collect(),
        output_slots: facts.outputs.iter().map(|c| c.output.slot_index).collect(),
        review,
        prove_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fees::fee_breakdown;
    use crate::headers::Header;
    use noid_tx::native_assets::transition::{NativeContext, NativeInputClaim, NativeOutputClaim};
    use noid_tx::native_assets::wire::NativeIntent;
    use noid_tx::native_assets::{CollectionId, GenesisAnchor, NftCollection, NftItem};
    use noid_tx::{TxInput, TxOutput};

    const SECRET: &str = "1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a7988";
    const OTHER: &str = "o1s32s5m9ughjv2ktvxm8m7y0gmu0swys5t0ufkdnyhv02nudc23cqg7y34s";
    const HEIGHT: u64 = 280_001;
    const ASC: u64 = 100_000;
    const LS: u32 = 24;
    const ANCHOR: [u8; 32] = [7; 32];
    const META: [u8; 32] = [0xab; 32];

    fn chain() -> [u8; 32] {
        hex32(crate::native_send::NATIVE_CHAIN_ID_HEX, "chain").unwrap()
    }
    fn me() -> Address {
        MasterSecret::from_hex(SECRET).unwrap().derive_address(0)
    }
    fn other() -> Address {
        parse_address(OTHER).unwrap()
    }
    fn parent() -> Header {
        Header {
            prev_block_hash: [1; 32],
            state_root: [2; 32],
            tx_root: [3; 32],
            timestamp: 1_793_800_000,
            height: HEIGHT - 1,
            miner_address: [4; 32],
            nonce: 5,
            difficulty_target: [0xff; 32],
            log_slots: LS,
            active_slot_count: ASC,
            alloc_counter: 6,
        }
    }
    fn noid_in(slot: u32, amount: u64, owner: Address) -> NativeInputClaim {
        NativeInputClaim { input: TxInput { slot_index: slot, amount, creation_id: 42 }, root: owner, opening: None }
    }
    fn native_in(slot: u32, opening: NativeOpening) -> NativeInputClaim {
        NativeInputClaim { input: TxInput { slot_index: slot, amount: 0, creation_id: (1 << 62) | 43 }, root: opening.root(), opening: Some(opening) }
    }
    fn noid_out(slot: u32, amount: u64, owner: Address) -> NativeOutputClaim {
        NativeOutputClaim { output: TxOutput { slot_index: slot, amount, owner }, opening: None }
    }
    fn native_out(slot: u32, opening: NativeOpening) -> NativeOutputClaim {
        NativeOutputClaim { output: TxOutput { slot_index: slot, amount: 0, owner: opening.root() }, opening: Some(opening) }
    }
    fn intent(op: NativeOperation, inputs: Vec<NativeInputClaim>, outputs: Vec<NativeOutputClaim>, fee: u64) -> NativeIntent {
        let ctx = NativeContext { chain: chain(), height: HEIGHT, authority: me(), fee };
        NativeIntent::from_claims(&ctx, ANCHOR, op, inputs, outputs).expect("valid test intent")
    }
    fn fee(n_in: u64, n_out: u64) -> u64 {
        fee_breakdown(n_in, n_out, ASC, LS).required_total
    }
    fn request(intent: &NativeIntent, action: Action) -> NativeActionRequest {
        NativeActionRequest {
            plan: NativePlan {
                schema_version: 1,
                owner: me().to_bech32(),
                candidate_height: HEIGHT,
                parent_header_hex: hex::encode(parent().to_bytes()),
                chain_id: crate::native_send::NATIVE_CHAIN_ID_HEX.into(),
                epoch_anchor: hex::encode(ANCHOR),
                owner_authorization_version: 4,
                intent_kind: "operation".into(),
                unsigned_intent_hex: hex::encode(intent.to_bytes().unwrap()),
            },
            action,
            slot_hints: vec![500, 501],
            relay_floor: 0,
        }
    }
    fn refused(intent: &NativeIntent, action: Action) -> String {
        check_native_action(&me().to_bech32(), &request(intent, action)).unwrap_err().to_string()
    }

    fn collection(creator: Address, max: u64, meta: [u8; 32]) -> NftCollection {
        let anchor = GenesisAnchor { chain: chain(), owner: creator, input: TxInput { slot_index: 1, amount: 1_000_000, creation_id: 42 } };
        NftCollection::from_genesis(&anchor, max, meta).unwrap()
    }
    fn create_intent(coll: NftCollection, change_to: Address) -> NativeIntent {
        let f = fee(1, 2);
        intent(
            NativeOperation::CreateCollection { funding_input: 0 },
            vec![noid_in(1, 1_000_000, me())],
            vec![native_out(10, NativeOpening::NftCollection(coll)), noid_out(11, 1_000_000 - f, change_to)],
            f,
        )
    }
    fn create(max: u64) -> Action {
        Action::CreateCollection { maximum_items: max.to_string(), metadata_hash: hex::encode(META) }
    }

    #[test]
    fn a_collection_gets_the_fee_and_a_valid_proof() {
        let i = create_intent(collection(me(), 10, META), me());
        let req = request(&i, create(10));
        let review = check_native_action(&me().to_bech32(), &req).unwrap();
        assert_eq!(review.kind, "create_collection");
        assert_eq!(review.wallet_fee, COLLECTION_WALLET_FEE);
        assert_eq!(review.output_count, 3);
        assert_eq!(review.collection_id, Some(hex::encode(collection(me(), 10, META).collection.0)));
        let built = build_native_action(&MasterSecret::from_hex(SECRET).unwrap(), 0, &req).unwrap();
        assert_eq!(built.txid, review.txid);
        let back = NativeIntent::from_bytes(&hex::decode(&built.intent_hex).unwrap()).unwrap();
        let facts = back.checked(chain(), HEIGHT).unwrap();
        let fee_to = parse_address(crate::tx::WALLET_FEE_ADDRESS).unwrap();
        assert!(facts.outputs.iter().any(|o| o.output.owner == fee_to && o.output.amount == COLLECTION_WALLET_FEE));
        // Records spent are reported with the creation IDs the proof binds.
        let spent: Vec<(u32, String)> =
            facts.inputs.iter().filter(|c| c.opening.is_some()).map(|c| (c.input.slot_index, c.input.creation_id.to_string())).collect();
        assert_eq!(built.record_inputs.iter().map(|r| (r.slot_index, r.creation_id.clone())).collect::<Vec<_>>(), spent);
        assert_eq!(built.record_input_slots, spent.iter().map(|s| s.0).collect::<Vec<_>>());
    }

    #[test]
    fn a_collection_that_differs_is_refused() {
        assert!(refused(&create_intent(collection(me(), 10, META), me()), create(11)).contains("differs"));
        assert!(refused(&create_intent(collection(me(), 10, [1; 32]), me()), create(10)).contains("differs"));
        assert!(refused(&create_intent(collection(me(), 10, META), other()), create(10)).contains("another address"));
        assert!(check_native_action(&me().to_bech32(), &request(&create_intent(collection(me(), 10, META), me()), create(0))).is_err());
    }

    fn mint_intent(before: NftCollection, items: Vec<NftItem>, after_issued: u64) -> NativeIntent {
        let mut after = before;
        after.issued_items = after_issued;
        let n_out = 2 + items.len() as u64;
        let f = fee(2, n_out);
        let mut outputs = vec![native_out(20, NativeOpening::NftCollection(after))];
        for (k, item) in items.into_iter().enumerate() {
            outputs.push(native_out(21 + k as u32, NativeOpening::NftItem(item)));
        }
        outputs.push(noid_out(40, 1_000_000 - f, me()));
        intent(NativeOperation::MintNft, vec![noid_in(1, 1_000_000, me()), native_in(2, NativeOpening::NftCollection(before))], outputs, f)
    }
    fn item(coll: CollectionId, owner: Address, serial: u64, meta: [u8; 32]) -> NftItem {
        NftItem { collection: coll, owner, serial, metadata: meta, unlock_height: 0 }
    }
    fn mint(coll: &NftCollection, metas: &[[u8; 32]]) -> Action {
        Action::MintNfts { collection_id: hex::encode(coll.collection.0), metadata_hashes: metas.iter().map(hex::encode).collect() }
    }

    #[test]
    fn minting_gets_the_fee_per_nft() {
        let mut c = collection(me(), 10, META);
        c.issued_items = 3;
        let i = mint_intent(c, vec![item(c.collection, me(), 4, [1; 32]), item(c.collection, me(), 5, [2; 32])], 5);
        let review = check_native_action(&me().to_bech32(), &request(&i, mint(&c, &[[1; 32], [2; 32]]))).unwrap();
        assert_eq!(review.wallet_fee, 2 * MINT_WALLET_FEE_PER_NFT);
        assert_eq!((review.first_serial.as_deref(), review.last_serial.as_deref()), (Some("4"), Some("5")));
        let built = build_native_action(&MasterSecret::from_hex(SECRET).unwrap(), 0, &request(&i, mint(&c, &[[1; 32], [2; 32]]))).unwrap();
        // The collection record it spends, with the creation ID the proof binds.
        let facts = NativeIntent::from_bytes(&hex::decode(&built.intent_hex).unwrap()).unwrap().checked(chain(), HEIGHT).unwrap();
        let spent: Vec<(u32, String)> =
            facts.inputs.iter().filter(|c| c.opening.is_some()).map(|c| (c.input.slot_index, c.input.creation_id.to_string())).collect();
        assert_eq!(spent.len(), 1);
        assert_eq!(built.record_inputs.iter().map(|r| (r.slot_index, r.creation_id.clone())).collect::<Vec<_>>(), spent);
    }

    #[test]
    fn mints_that_differ_are_refused() {
        let mut c = collection(me(), 10, META);
        c.issued_items = 3;
        let one = |it: NftItem| mint_intent(c, vec![it], 4);
        // NFT to someone else, wrong metadata, wrong collection in the request.
        assert!(refused(&one(item(c.collection, other(), 4, [1; 32])), mint(&c, &[[1; 32]])).contains("differs"));
        assert!(refused(&one(item(c.collection, me(), 4, [9; 32])), mint(&c, &[[1; 32]])).contains("differs"));
        let elsewhere = collection(me(), 5, [3; 32]);
        assert!(refused(&one(item(c.collection, me(), 4, [1; 32])), mint(&elsewhere, &[[1; 32]])).contains("not your collection"));
        // Asked for two, plan mints one.
        assert!(check_native_action(&me().to_bech32(), &request(&one(item(c.collection, me(), 4, [1; 32])), mint(&c, &[[1; 32], [2; 32]]))).is_err());
        // Someone else's collection.
        let mut theirs = collection(other(), 10, META);
        theirs.issued_items = 1;
        assert!(check_native_action(&me().to_bech32(), &request(&one(item(c.collection, me(), 4, [1; 32])), mint(&theirs, &[[1; 32]]))).is_err());
        // Too many at once.
        assert!(check_native_action(&me().to_bech32(), &request(&one(item(c.collection, me(), 4, [1; 32])), mint(&c, &vec![[1; 32]; MAX_MINT_BATCH + 1]))).is_err());
    }

    /// Real mainnet plans from the node's planner (PLAN_FILE=... ACTION=json).
    /// The owner's secret isn't known, so this checks and adds the fee only.
    #[test]
    #[ignore]
    fn real_plan() {
        let path = std::env::var("PLAN_FILE").expect("PLAN_FILE");
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let plan: NativePlan = serde_json::from_value(v["result"].clone()).unwrap();
        let r = &v["result"]["review"]["request"];
        let action = match r["action"].as_str().unwrap() {
            "create_collection" => Action::CreateCollection {
                maximum_items: r["maximum_items"].as_str().unwrap().into(),
                metadata_hash: r["metadata_hash"].as_str().unwrap().into(),
            },
            "mint_nft" => Action::MintNfts {
                collection_id: r["collection_id"].as_str().unwrap().into(),
                metadata_hashes: vec![r["metadata_hash"].as_str().unwrap().into()],
            },
            "mint_nfts" => Action::MintNfts {
                collection_id: r["collection_id"].as_str().unwrap().into(),
                metadata_hashes: r["metadata_hashes"].as_array().unwrap().iter().map(|h| h.as_str().unwrap().into()).collect(),
            },
            "burn_token" => Action::BurnToken { asset_id: r["asset_id"].as_str().unwrap().into(), units: r["units"].as_str().unwrap().into() },
            other => panic!("{other}"),
        };
        let owner = plan.owner.clone();
        let req = NativeActionRequest { plan, action, slot_hints: vec![1, 2, 3], relay_floor: 0 };
        let review = check_native_action(&owner, &req).expect("accepted with our fee");
        println!("{review:?}");
    }
}
