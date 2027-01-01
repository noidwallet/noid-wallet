//! Trades: buying or selling a token for NOID in the chain's own markets.
//!
//! The wallet server asks its node's planner (`paranoid_prepareNativeIntent`,
//! action `trade`, Parano1d v2.1, docs/reference/client-native-rpc.md) for an
//! unsigned trade from this phone's address. Nothing in that plan is trusted.
//!
//! A trade is an order, not a transfer with fixed outputs: the owner signs a
//! policy (token, side, the most to spend, the least to receive, the most the
//! network may charge, and the blocks it is valid for) together with the coins
//! that fund it. Consensus then pays the result to the policy's `recipient`
//! and returns what was not spent to its `owner`
//! (`noid_tx::native_assets::trade::TradeIntent::payouts`). So the policy is
//! what protects the user, and this module checks all of it:
//!
//! 1. the plan's frame: this address, mainnet, the parent block, the proof
//!    version, and that nothing is attached;
//! 2. the official check of the decoded trade for the next block
//!    (`TradeIntent::checked`): a valid policy, the right network and epoch
//!    anchor, not expired, and funding that is sorted, bound to its records
//!    and enough for the trade and its fee limit;
//! 3. the policy against what the user asked for: the result and every refund
//!    come to this address; the token and the side; exactly the amount typed;
//!    exactly the phone's own minimum (never one the node chose); a fee limit
//!    within the same cap as payments; exactly the phone's own last valid
//!    block, at most 30 blocks away;
//! 4. the funding: only this address's own NOID coins, and when selling only
//!    this address's unlocked records of the token being sold.
//!
//! [`check_trade`] needs no secret (the review screen).

use noid_poseidon2b::primitives::Address;
use noid_tx::native_assets::launch::LaunchSide;
use noid_tx::native_assets::trade::wire::TradeOwnerIntent;
use noid_tx::native_assets::trade::TradeIntent;
use noid_tx::native_assets::NativeOpening;
use noid_tx::OwnerAuthorizationVersion;
use serde::{Deserialize, Serialize};

use crate::headers::Header;
use crate::keys::parse_address;
use crate::native_send::{bad, hex32, parse_u64, NativePlan, NoidInput, NATIVE_CHAIN_ID_HEX};
use crate::tx::{authorization_version, max_network_fee};
use crate::Error;

/// The most the network may ever charge for one trade, in μNOID (0.2 NOID).
/// The cap that normally applies is lower: the same one as for payments.
pub const MAX_TRADE_FEE_LIMIT: u64 = 200_000;
/// A trade may stay valid for at most this many blocks after the next one
/// (the node's own limit: noid_rpc native/planner.rs).
pub const MAX_TRADE_WINDOW: u64 = 30;
/// Coins and records one trade may be funded with (the node's admission
/// budget, `trade_funding_inputs` in `paranoid_getNativeProtocol`).
pub const MAX_TRADE_FUNDING_INPUTS: usize = 64;
/// Outputs the fee limit is planned for (the node's planner uses the same).
const TRADE_FEE_OUTPUTS: u64 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Buy,
    Sell,
}

/// What the user asked to trade.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WantedTrade {
    pub asset_id: String,
    pub side: Side,
    /// Buying: μNOID to spend at most. Selling: token units to sell.
    pub gross_input: String,
    /// Buying: token units to receive at least. Selling: μNOID at least.
    pub minimum_output: String,
    /// The last block the trade may fill in.
    pub valid_until: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeRequest {
    pub plan: NativePlan,
    pub trade: WantedTrade,
}

/// The review: every figure read on the phone from the decoded trade.
/// Token amounts are strings (a u64 does not fit a JavaScript number).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TradeReview {
    pub side: Side,
    pub asset_id: String,
    pub gross_input: String,
    pub minimum_output: String,
    /// The most the network may charge, μNOID.
    pub fee_limit: u64,
    /// The most NOID that can leave this address: the fee limit, plus the
    /// amount when buying.
    pub max_noid_out: u64,
    pub valid_from: u64,
    pub valid_until: u64,
    /// NOID in the coins held by this trade until it fills or expires, μNOID.
    pub noid_held: u64,
    /// Token units held (selling); "0" when buying.
    pub tokens_held: String,
    pub input_count: usize,
    /// Block the plan was built on (the trade is meant for the next one).
    pub parent_height: u64,
    pub parent_id: String,
    pub epoch_anchor: String,
    /// The statement this address signs: the policy and its funding.
    pub trade_id: String,
    /// This address's NOID coins the trade holds (slot, origin id).
    pub noid_inputs: Vec<NoidInput>,
    /// Token records it holds (selling).
    pub record_inputs: Vec<NoidInput>,
}

/// A trade plan that passed every check, for this phone's address. The
/// trade and its context are kept for signing it.
#[allow(dead_code)]
pub(crate) struct CheckedTrade {
    pub intent: TradeIntent,
    pub chain: [u8; 32],
    pub anchor: [u8; 32],
    pub height: u64,
    pub review: TradeReview,
}

pub(crate) fn checked_trade(owner: Address, req: &TradeRequest) -> Result<CheckedTrade, Error> {
    // What the user asked for.
    let want = &req.trade;
    let wanted_asset = hex32(&want.asset_id, "token id")?;
    let gross = parse_u64(&want.gross_input, "The amount")?;
    if gross == 0 {
        return Err(Error::msg("Enter an amount greater than zero."));
    }
    let minimum = parse_u64(&want.minimum_output, "The minimum to receive")?;
    if minimum == 0 {
        return Err(Error::msg("The minimum to receive must be greater than zero."));
    }

    // 1. The plan's frame.
    let plan = &req.plan;
    if plan.schema_version != 1 || plan.intent_kind != "trade" {
        return Err(bad("not a trade"));
    }
    if parse_address(&plan.owner).map_err(|_| bad("owner"))? != owner {
        return Err(bad("it is for another address"));
    }
    let chain = hex32(&plan.chain_id, "chain")?;
    if hex::encode(chain) != NATIVE_CHAIN_ID_HEX {
        return Err(bad("it is for another network"));
    }
    let parent = Header::from_hex(&plan.parent_header_hex).ok_or_else(|| bad("parent block"))?;
    let height = plan.candidate_height;
    if parent.height.checked_add(1) != Some(height) {
        return Err(bad("parent block height"));
    }
    if authorization_version(parent.height) != OwnerAuthorizationVersion::V4 || plan.owner_authorization_version != 4 {
        return Err(bad("proof version"));
    }
    let anchor = hex32(&plan.epoch_anchor, "anchor")?;
    let bytes = hex::decode(&plan.unsigned_intent_hex).map_err(|_| bad("encoding"))?;
    let wire = TradeOwnerIntent::from_bytes(&bytes).map_err(|e| bad(&format!("{e}")))?;
    if !wire.authorization_bytes.is_empty() {
        return Err(bad("unexpected attachments"));
    }
    let intent = wire.intent;

    // 2. The official check, for the block the trade is meant for.
    let totals = intent.checked(chain, anchor, height).map_err(|e| bad(&format!("{e}")))?;
    let policy = intent.policy;

    // 3. The policy against what the user asked for. Where the result goes
    // comes first: a trade can pay out to any address.
    if policy.recipient != owner {
        return Err(bad("it pays out to another address"));
    }
    if policy.owner != owner {
        return Err(bad("it is signed for another address"));
    }
    if policy.asset.0 != wanted_asset {
        return Err(bad("it trades a different token"));
    }
    let side = match policy.side {
        LaunchSide::Buy => Side::Buy,
        LaunchSide::Sell => Side::Sell,
    };
    if side != want.side {
        return Err(bad("it is the other side of the trade"));
    }
    if policy.gross_input != gross {
        return Err(bad("it spends a different amount"));
    }
    if policy.minimum_output != minimum {
        return Err(bad("its minimum to receive is not the one you set"));
    }
    if intent.funding.len() > MAX_TRADE_FUNDING_INPUTS {
        return Err(Error::coded(
            "too_many_inputs",
            format!("This trade would need more than {MAX_TRADE_FUNDING_INPUTS} of your coins. Combine your coins first, then try again. Nothing was signed."),
        ));
    }
    let fee_cap = max_network_fee(intent.funding.len() as u64 + 1, TRADE_FEE_OUTPUTS).min(MAX_TRADE_FEE_LIMIT);
    if policy.fee_limit > fee_cap {
        return Err(bad("its fee limit is too high"));
    }
    if policy.valid_until != want.valid_until {
        return Err(bad("its last valid block is not the one you set"));
    }
    // The official check made sure height is within valid_from..=valid_until.
    if policy.valid_until.saturating_sub(height) > MAX_TRADE_WINDOW {
        return Err(bad("it stays valid for too long"));
    }

    // 4. The funding. The official check already binds every coin and record
    // to the policy's owner; it is repeated here in plain sight.
    let mut noid_inputs = Vec::new();
    let mut record_inputs = Vec::new();
    for claim in &intent.funding {
        let input = NoidInput { slot_index: claim.input.slot_index, creation_id: claim.input.creation_id.to_string() };
        match claim.opening {
            None if claim.root == owner => noid_inputs.push(input),
            Some(NativeOpening::TokenBalance(balance))
                if side == Side::Sell && balance.owner == owner && balance.asset == policy.asset && balance.unlock_height <= height =>
            {
                record_inputs.push(input)
            }
            _ => return Err(bad("it spends something that is not yours to trade")),
        }
    }

    let principal = if side == Side::Buy { gross } else { 0 };
    let max_noid_out = principal.checked_add(policy.fee_limit).ok_or_else(|| bad("amounts"))?;
    let noid_held = u64::try_from(totals.noid).map_err(|_| bad("amounts"))?;
    let trade_id = intent.authorization_id().map_err(|e| bad(&format!("{e}")))?;
    let review = TradeReview {
        side,
        asset_id: hex::encode(policy.asset.0),
        gross_input: gross.to_string(),
        minimum_output: minimum.to_string(),
        fee_limit: policy.fee_limit,
        max_noid_out,
        valid_from: policy.valid_from,
        valid_until: policy.valid_until,
        noid_held,
        tokens_held: totals.tokens.to_string(),
        input_count: intent.funding.len(),
        parent_height: parent.height,
        parent_id: hex::encode(crate::headers::block_id(&parent)),
        epoch_anchor: hex::encode(anchor),
        trade_id: hex::encode(trade_id.0),
        noid_inputs,
        record_inputs,
    };
    Ok(CheckedTrade { intent, chain, anchor, height, review })
}

/// Check a trade plan for the review screen. No secret needed.
pub fn check_trade(owner: &str, req: &TradeRequest) -> Result<TradeReview, Error> {
    Ok(checked_trade(parse_address(owner)?, req)?.review)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::MasterSecret;
    use noid_tx::native_assets::trade::wire::{TRADE_OWNER_INTENT_MAGIC, TRADE_OWNER_INTENT_VERSION};
    use noid_tx::native_assets::trade::{encode_policy_header, TradePolicy};
    use noid_tx::native_assets::transition::NativeInputClaim;
    use noid_tx::native_assets::{AssetId, TokenBalance};
    use noid_tx::TxInput;

    const SECRET: &str = "1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a7988";
    const OTHER: &str = "o1s32s5m9ughjv2ktvxm8m7y0gmu0swys5t0ufkdnyhv02nudc23cqg7y34s";
    const HEIGHT: u64 = 447_784;
    const ANCHOR: [u8; 32] = [7; 32];
    const ASSET: [u8; 32] = [9; 32];
    /// The fee limit the node set on a real plan with one coin (2027-01-01).
    const FEE_LIMIT: u64 = 13_000;

    fn chain() -> [u8; 32] {
        hex32(NATIVE_CHAIN_ID_HEX, "chain").unwrap()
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
            timestamp: 1_798_800_000,
            height: HEIGHT - 1,
            miner_address: [4; 32],
            nonce: 5,
            difficulty_target: [0xff; 32],
            log_slots: 24,
            active_slot_count: 100_000,
            alloc_counter: 6,
        }
    }

    fn noid_in(slot: u32, amount: u64, owner: Address) -> NativeInputClaim {
        NativeInputClaim { input: TxInput { slot_index: slot, amount, creation_id: 42 }, root: owner, opening: None }
    }

    fn token_in(slot: u32, asset: [u8; 32], owner: Address, units: u64, unlock_height: u64) -> NativeInputClaim {
        let opening = NativeOpening::TokenBalance(TokenBalance { asset: AssetId(asset), owner, units, unlock_height });
        NativeInputClaim { input: TxInput { slot_index: slot, amount: 0, creation_id: (1 << 62) | 43 }, root: opening.root(), opening: Some(opening) }
    }

    fn buy_policy() -> TradePolicy {
        TradePolicy {
            chain: chain(),
            epoch_anchor: ANCHOR,
            owner: me(),
            asset: AssetId(ASSET),
            recipient: me(),
            side: LaunchSide::Buy,
            gross_input: 1_000_000,
            minimum_output: 4_500_000,
            fee_limit: FEE_LIMIT,
            valid_from: HEIGHT,
            valid_until: HEIGHT + 20,
        }
    }

    fn buy() -> TradeIntent {
        TradeIntent { policy: buy_policy(), funding: vec![noid_in(1, 2_000_000, me())] }
    }

    fn sell() -> TradeIntent {
        TradeIntent {
            policy: TradePolicy { side: LaunchSide::Sell, gross_input: 60, minimum_output: 9_000, ..buy_policy() },
            funding: vec![noid_in(1, 50_000, me()), token_in(2, ASSET, me(), 100, 0)],
        }
    }

    fn want_buy() -> WantedTrade {
        WantedTrade { asset_id: hex::encode(ASSET), side: Side::Buy, gross_input: "1000000".into(), minimum_output: "4500000".into(), valid_until: HEIGHT + 20 }
    }

    fn want_sell() -> WantedTrade {
        WantedTrade { asset_id: hex::encode(ASSET), side: Side::Sell, gross_input: "60".into(), minimum_output: "9000".into(), valid_until: HEIGHT + 20 }
    }

    /// The plan frame around raw trade bytes, as the node sends it.
    fn frame(unsigned: Vec<u8>) -> NativePlan {
        NativePlan {
            schema_version: 1,
            owner: me().to_bech32(),
            candidate_height: HEIGHT,
            parent_header_hex: hex::encode(parent().to_bytes()),
            chain_id: NATIVE_CHAIN_ID_HEX.into(),
            epoch_anchor: hex::encode(ANCHOR),
            owner_authorization_version: 4,
            intent_kind: "trade".into(),
            unsigned_intent_hex: hex::encode(unsigned),
        }
    }

    /// The unsigned wire bytes, written out by hand. The official encoder
    /// refuses to encode a trade whose funding is wrong, and a dishonest
    /// server is not bound by it.
    fn raw(intent: &TradeIntent) -> Vec<u8> {
        let mut body = encode_policy_header(intent.policy, intent.funding.len()).expect("valid test policy").to_vec();
        for claim in &intent.funding {
            body.extend_from_slice(&claim.input.slot_index.to_le_bytes());
            body.extend_from_slice(&claim.input.amount.to_le_bytes());
            body.extend_from_slice(&claim.input.creation_id.to_le_bytes());
            body.extend_from_slice(&claim.root.0);
            let opening = claim.opening.map(|o| o.to_bytes().unwrap()).unwrap_or_default();
            body.extend_from_slice(&(opening.len() as u16).to_le_bytes());
            body.extend_from_slice(&opening);
        }
        let mut bytes = TRADE_OWNER_INTENT_MAGIC.to_vec();
        bytes.extend_from_slice(&TRADE_OWNER_INTENT_VERSION.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&(body.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&body);
        bytes
    }

    fn request(intent: &TradeIntent, trade: WantedTrade) -> TradeRequest {
        TradeRequest { plan: frame(raw(intent)), trade }
    }

    fn check(intent: &TradeIntent, trade: WantedTrade) -> Result<TradeReview, Error> {
        check_trade(&me().to_bech32(), &request(intent, trade))
    }

    fn refused(intent: &TradeIntent, trade: WantedTrade, what: &str) {
        let e = check(intent, trade).expect_err(what);
        assert_eq!(e.code, "plan_refused", "{what}: {}", e.message);
        assert!(e.message.contains("Nothing was signed"), "{what}");
    }

    #[test]
    fn the_test_encoder_writes_what_the_official_one_does() {
        for intent in [buy(), sell()] {
            let official = TradeOwnerIntent { intent: intent.clone(), authorization_bytes: Vec::new() }.to_bytes().unwrap();
            assert_eq!(raw(&intent), official);
        }
    }

    #[test]
    fn a_planned_buy_passes_and_the_review_comes_from_the_trade_itself() {
        let r = check(&buy(), want_buy()).unwrap();
        assert_eq!(r.side, Side::Buy);
        assert_eq!(r.asset_id, hex::encode(ASSET));
        assert_eq!((r.gross_input.as_str(), r.minimum_output.as_str()), ("1000000", "4500000"));
        assert_eq!(r.fee_limit, FEE_LIMIT);
        // The most that can leave: the amount typed plus the most the network may charge.
        assert_eq!(r.max_noid_out, 1_000_000 + FEE_LIMIT);
        assert_eq!((r.valid_from, r.valid_until), (HEIGHT, HEIGHT + 20));
        assert_eq!((r.noid_held, r.tokens_held.as_str(), r.input_count), (2_000_000, "0", 1));
        assert_eq!(r.noid_inputs, vec![NoidInput { slot_index: 1, creation_id: "42".into() }]);
        assert!(r.record_inputs.is_empty());
        assert_eq!((r.parent_height, r.parent_id), (HEIGHT - 1, hex::encode(crate::headers::block_id(&parent()))));
        assert_eq!(r.epoch_anchor, hex::encode(ANCHOR));
        // The ID is the official statement the owner signs.
        assert_eq!(r.trade_id, hex::encode(buy().authorization_id().unwrap().0));
    }

    #[test]
    fn a_planned_sell_passes() {
        let r = check(&sell(), want_sell()).unwrap();
        assert_eq!(r.side, Side::Sell);
        assert_eq!((r.gross_input.as_str(), r.minimum_output.as_str()), ("60", "9000"));
        // Selling spends no NOID but the network fee.
        assert_eq!(r.max_noid_out, FEE_LIMIT);
        assert_eq!((r.noid_held, r.tokens_held.as_str(), r.input_count), (50_000, "100", 2));
        assert_eq!(r.noid_inputs.len(), 1);
        assert_eq!(r.record_inputs, vec![NoidInput { slot_index: 2, creation_id: ((1u64 << 62) | 43).to_string() }]);
    }

    #[test]
    fn a_trade_that_pays_someone_else_is_refused() {
        // The server swaps in its own address for the result. Everything else is right.
        let mut t = buy();
        t.policy.recipient = other();
        refused(&t, want_buy(), "recipient");
        let mut t = sell();
        t.policy.recipient = other();
        refused(&t, want_sell(), "recipient of a sale");
        // A trade owned by someone else, funded with their coin, pays refunds to them.
        let mut t = buy();
        t.policy.owner = other();
        t.funding = vec![noid_in(1, 2_000_000, other())];
        refused(&t, want_buy(), "owner");
    }

    #[test]
    fn a_trade_that_differs_from_the_request_is_refused() {
        let mut t = buy();
        t.policy.asset = AssetId([8; 32]);
        refused(&t, want_buy(), "another token");

        // A sale planned when the user asked to buy, and the other way round.
        refused(&sell(), WantedTrade { side: Side::Buy, ..want_sell() }, "a sale for a buy");
        refused(&buy(), WantedTrade { side: Side::Sell, ..want_buy() }, "a buy for a sale");

        let mut t = buy();
        t.policy.gross_input = 1_500_000;
        refused(&t, want_buy(), "spends more");
        let mut t = buy();
        t.policy.gross_input = 999_999;
        refused(&t, want_buy(), "spends less");

        // The node's own minimum (its quote less 1%) instead of the phone's, or 1.
        let mut t = buy();
        t.policy.minimum_output = 1;
        refused(&t, want_buy(), "minimum of 1");
        let mut t = buy();
        t.policy.minimum_output = 4_499_999;
        refused(&t, want_buy(), "lower minimum");
        let mut t = buy();
        t.policy.minimum_output = 4_500_001;
        refused(&t, want_buy(), "another minimum");
        let mut t = sell();
        t.policy.minimum_output = 1;
        refused(&t, want_sell(), "a sale for almost nothing");
    }

    #[test]
    fn the_fee_limit_is_capped() {
        // The cap for one coin is the same as a payment's; the hard cap is 0.2 NOID.
        let cap = max_network_fee(2, TRADE_FEE_OUTPUTS).min(MAX_TRADE_FEE_LIMIT);
        assert!((FEE_LIMIT..=MAX_TRADE_FEE_LIMIT).contains(&cap));
        let mut t = buy();
        t.policy.fee_limit = cap;
        assert!(check(&t, want_buy()).is_ok());
        t.policy.fee_limit = cap + 1;
        refused(&t, want_buy(), "fee limit above the cap");
        // A whole coin as the "fee": funded, so only this check stops it.
        t.policy.fee_limit = 1_000_000;
        refused(&t, want_buy(), "fee limit of 1 NOID");
    }

    #[test]
    fn the_validity_window_is_the_phones_and_short() {
        // The node's default (3 blocks) instead of the phone's 20.
        let mut t = buy();
        t.policy.valid_until = HEIGHT + 3;
        refused(&t, want_buy(), "another last block");
        // The longest allowed, when the phone asked for it.
        let mut t = buy();
        t.policy.valid_until = HEIGHT + MAX_TRADE_WINDOW;
        assert!(check(&t, WantedTrade { valid_until: HEIGHT + MAX_TRADE_WINDOW, ..want_buy() }).is_ok());
        // Longer than that is refused even if the request named it.
        t.policy.valid_until = HEIGHT + MAX_TRADE_WINDOW + 1;
        refused(&t, WantedTrade { valid_until: HEIGHT + MAX_TRADE_WINDOW + 1, ..want_buy() }, "a long window");
        // Already expired, or not valid yet, for the next block.
        let mut t = buy();
        t.policy.valid_from = HEIGHT - 10;
        t.policy.valid_until = HEIGHT - 1;
        refused(&t, WantedTrade { valid_until: HEIGHT - 1, ..want_buy() }, "expired");
        let mut t = buy();
        t.policy.valid_from = HEIGHT + 1;
        refused(&t, want_buy(), "not valid yet");
    }

    #[test]
    fn only_this_addresss_own_coins_and_tokens_fund_a_trade() {
        // Someone else's coin.
        let mut t = buy();
        t.funding = vec![noid_in(1, 2_000_000, other())];
        refused(&t, want_buy(), "another address's coin");
        // Not enough for the amount and the fee limit.
        let mut t = buy();
        t.funding = vec![noid_in(1, 1_000_000 + FEE_LIMIT - 1, me())];
        refused(&t, want_buy(), "underfunded");
        // Token records on a buy.
        let mut t = buy();
        t.funding.push(token_in(2, ASSET, me(), 100, 0));
        refused(&t, want_buy(), "tokens on a buy");
        // Selling: another token's record, another owner's record, a locked record, too few tokens.
        let mut t = sell();
        t.funding[1] = token_in(2, [8; 32], me(), 100, 0);
        refused(&t, want_sell(), "another token's record");
        let mut t = sell();
        t.funding[1] = token_in(2, ASSET, other(), 100, 0);
        refused(&t, want_sell(), "another owner's record");
        let mut t = sell();
        t.funding[1] = token_in(2, ASSET, me(), 100, HEIGHT + 1);
        refused(&t, want_sell(), "a locked record");
        let mut t = sell();
        t.funding[1] = token_in(2, ASSET, me(), 59, 0);
        refused(&t, want_sell(), "too few tokens");
        // Funding out of order (a repeated coin would have to be).
        let mut t = buy();
        t.funding = vec![noid_in(2, 1_000_000, me()), noid_in(1, 1_000_000, me())];
        refused(&t, want_buy(), "unsorted funding");
    }

    #[test]
    fn too_many_coins_asks_to_combine_first() {
        let mut t = buy();
        t.funding = (0..=MAX_TRADE_FUNDING_INPUTS as u32).map(|i| noid_in(i + 1, 50_000, me())).collect();
        let e = check(&t, want_buy()).unwrap_err();
        assert_eq!(e.code, "too_many_inputs");
        t.funding.pop();
        assert!(check(&t, want_buy()).is_ok());
    }

    #[test]
    fn the_plan_frame_must_match() {
        let good = request(&buy(), want_buy());
        let owner = me().to_bech32();
        assert!(check_trade(&owner, &good).is_ok());
        // Someone else's wallet can't use this plan.
        assert!(check_trade(OTHER, &good).is_err());

        let mut r = good.clone();
        r.plan.intent_kind = "operation".into();
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.schema_version = 2;
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.owner = OTHER.into();
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.chain_id = hex::encode([0u8; 32]);
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.candidate_height += 1;
        assert!(check_trade(&owner, &r).is_err());
        // The anchor in the frame is not the one the trade is bound to.
        let mut r = good.clone();
        r.plan.epoch_anchor = hex::encode([8u8; 32]);
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.owner_authorization_version = 3;
        assert!(check_trade(&owner, &r).is_err());

        // A trade bound to another network or another anchor inside.
        let mut t = buy();
        t.policy.chain = [5; 32];
        refused(&t, want_buy(), "another network inside");
        let mut t = buy();
        t.policy.epoch_anchor = [8; 32];
        refused(&t, want_buy(), "another anchor inside");

        // Something already attached where the signature goes.
        let wire = TradeOwnerIntent { intent: buy(), authorization_bytes: vec![1, 2, 3] };
        let r = TradeRequest { plan: frame(wire.to_bytes().unwrap()), trade: want_buy() };
        assert!(check_trade(&owner, &r).is_err());
        // Junk, and a plain token operation's bytes.
        let r = TradeRequest { plan: frame(vec![0; 40]), trade: want_buy() };
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.unsigned_intent_hex.push_str("00");
        assert!(check_trade(&owner, &r).is_err());
    }

    #[test]
    fn what_the_user_typed_is_checked_too() {
        assert!(check(&buy(), WantedTrade { gross_input: "0".into(), ..want_buy() }).is_err());
        assert!(check(&buy(), WantedTrade { gross_input: "1e6".into(), ..want_buy() }).is_err());
        assert!(check(&buy(), WantedTrade { minimum_output: "0".into(), ..want_buy() }).is_err());
        assert!(check(&buy(), WantedTrade { minimum_output: "".into(), ..want_buy() }).is_err());
        assert!(check(&buy(), WantedTrade { asset_id: "09".into(), ..want_buy() }).is_err());
    }

    /// The JSON the app sends: the node's plan as it comes (snake_case, with
    /// fields this module ignores) and the trade the user asked for.
    #[test]
    fn through_the_app_entry_point() {
        let r = request(&buy(), want_buy());
        let plan = serde_json::json!({
            "schema_version": 1, "plan_id": "ab", "intent_id": "cd", "owner": r.plan.owner,
            "candidate_height": HEIGHT, "parent_header_hex": r.plan.parent_header_hex, "chain_id": NATIVE_CHAIN_ID_HEX,
            "epoch_anchor": r.plan.epoch_anchor, "owner_authorization_version": 4, "intent_kind": "trade",
            "unsigned_intent_hex": r.plan.unsigned_intent_hex,
            // The node's own review says whatever it likes: it is not read.
            "review": { "quoted_output": "999999999", "minimum_output": "1", "fee_micronoid": "1" },
        });
        let trade = serde_json::json!({ "assetId": hex::encode(ASSET), "side": "buy", "grossInput": "1000000", "minimumOutput": "4500000", "validUntil": HEIGHT + 20 });
        let call = |trade: &serde_json::Value| -> serde_json::Value {
            serde_json::from_str(&crate::call(
                "checkTrade",
                &serde_json::json!({ "owner": me().to_bech32(), "request": { "plan": plan, "trade": trade } }).to_string(),
            ))
            .unwrap()
        };
        let out = call(&trade);
        assert_eq!(out["ok"]["side"], "buy");
        assert_eq!(out["ok"]["minimumOutput"], "4500000");
        assert_eq!(out["ok"]["maxNoidOut"], 1_000_000 + FEE_LIMIT);
        assert_eq!(out["ok"]["noidInputs"][0]["slotIndex"], 1);
        // A different minimum in the request: the same plan is refused.
        let mut other = trade.clone();
        other["minimumOutput"] = "4600000".into();
        assert_eq!(call(&other)["error"]["code"], "plan_refused");
        // An unknown side never reaches the check.
        let mut odd = trade.clone();
        odd["side"] = "swap".into();
        assert!(call(&odd)["error"].is_object());
    }
}
