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
//!    this address's unlocked records of the token being sold;
//! 5. the price: the phone works out its own quote from the token's market
//!    record with the official trade rules ([`quote_trade`]) and compares it
//!    with the quote the node reports. More than 5% apart is a warning on the
//!    review screen; more than 50% apart, or a market record from more than a
//!    few blocks away from the plan, and nothing is signed.
//!
//! The market record comes from the wallet server too, and this does not yet
//! prove it is in the chain's State. A server that lied consistently about
//! both the record and the quote would not be caught by step 5. What the user
//! is guaranteed does not depend on it: the trade can never spend more than
//! the amount typed nor pay out less than the minimum shown on the review
//! screen, and that minimum is the phone's own.
//!
//! [`check_trade`] and [`quote_trade`] need no secret.

use noid_poseidon2b::primitives::Address;
use noid_tx::native_assets::launch::sequential::{SequentialLaunch, TradeState};
use noid_tx::native_assets::launch::LaunchSide;
use noid_tx::native_assets::market::sequential::SequentialMarket;
use noid_tx::native_assets::market::{PoolPhase, NOID_ASSET};
use noid_tx::native_assets::trade::wire::TradeOwnerIntent;
use noid_tx::native_assets::trade::TradeIntent;
use noid_tx::native_assets::NativeOpening;
use noid_tx::OwnerAuthorizationVersion;
use serde::{Deserialize, Serialize};

use crate::assets::{token_terms, MarketDetails, TokenMarket};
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
/// The node's quote and the phone's own may differ by this much (5%) before
/// the review screen warns, in hundredths of a percent.
pub const QUOTE_WARN_BPS: u64 = 500;
/// Further apart than this (50%) and nothing is signed.
pub const QUOTE_REFUSE_BPS: u64 = 5_000;
/// The market record may be this many blocks away from the block the plan was
/// built on. Further, and the two quotes are not about the same market.
pub const MAX_QUOTE_AGE_BLOCKS: u64 = 3;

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

/// The figures the node reports with its plan. Only its quote is read, and
/// only to compare it with the phone's own.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct NodeReview {
    #[serde(default)]
    pub quoted_output: Option<String>,
}

/// The node's plan: the frame every native plan has, and its review.
#[derive(Debug, Clone, Deserialize)]
pub struct TradePlan {
    #[serde(flatten)]
    pub frame: NativePlan,
    #[serde(default)]
    pub review: NodeReview,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeRequest {
    pub plan: TradePlan,
    pub trade: WantedTrade,
    /// The token's market record, as the wallet server passes it on.
    pub market: MarketDetails,
}

/// The phone's own quote for a trade made alone in the next block, by the
/// official trade rules. Amounts are strings (token units are a u64).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OwnQuote {
    /// "curve" while the token is on its launch curve, "dex" in its pool.
    pub phase: &'static str,
    pub side: Side,
    pub gross_input: String,
    /// What the trade takes: on a launch curve a buy can take a little less
    /// than offered (tokens are sold in whole units); the rest comes back.
    pub spent_input: String,
    pub refund: String,
    /// Buying: token units. Selling: μNOID.
    pub output: String,
    /// The pool's own fee, already taken out of `output`.
    pub market_fee: String,
    /// This buy would end the token's launch and move it to its pool.
    pub ends_launch: bool,
    /// The block the market record is from.
    pub height: u64,
}

struct Quoted {
    phase: &'static str,
    spent: u64,
    output: u64,
    fee: u64,
    ends_launch: bool,
}

fn market_busy() -> Error {
    Error::coded("market_busy", "This token's market is busy for a moment. Try again shortly.")
}

fn market_unsupported() -> Error {
    Error::coded("market_unsupported", "This token can't be traded from NOID yet.")
}

fn no_fill() -> Error {
    Error::coded("no_fill", "This amount can't be traded in this token's market right now. Try another amount.")
}

/// The official sequential trade rules, exactly as the node runs them for one
/// trade alone in a block (noid_tx trade/sequencing.rs).
fn quoted(market: TokenMarket, side: Side, gross: u64) -> Result<Quoted, Error> {
    match market {
        TokenMarket::Curve { def, state } => {
            if state.phase != PoolPhase::Idle {
                return Err(market_busy());
            }
            let official = if side == Side::Buy { LaunchSide::Buy } else { LaunchSide::Sell };
            let mut group = SequentialLaunch::new(def, state).map_err(|_| market_unsupported())?;
            let quote = group.apply(official, gross, 1).map_err(|_| no_fill())?;
            Ok(Quoted {
                phase: "curve",
                spent: quote.spent_input(),
                output: quote.output(),
                fee: quote.market_fee(),
                ends_launch: matches!(quote.after(), TradeState::Market(_)),
            })
        }
        TokenMarket::Dex { def, state } => {
            if state.phase != PoolPhase::Idle {
                return Err(market_busy());
            }
            // A pool whose liquidity is not all locked is not traded this way (the node refuses it too).
            let mut group = SequentialMarket::new(def, state).map_err(|_| market_unsupported())?;
            let input = if side == Side::Buy { NOID_ASSET } else { def.quote };
            let quote = group.apply(input, gross, 1).map_err(|_| no_fill())?;
            Ok(Quoted { phase: "dex", spent: quote.gross_input(), output: quote.output(), fee: quote.fee(), ends_launch: false })
        }
    }
}

fn market_of(asset_id: &str, details: &MarketDetails) -> Result<TokenMarket, Error> {
    match token_terms(asset_id, details)? {
        Some(terms) => Ok(terms.market),
        None => Err(Error::coded("market_unavailable", "This token has no market right now.")),
    }
}

/// The phone's own quote from a token's market record. No secret needed.
pub fn quote_trade(asset_id: &str, details: &MarketDetails, side: Side, gross_input: &str) -> Result<OwnQuote, Error> {
    let gross = parse_u64(gross_input, "The amount")?;
    if gross == 0 {
        return Err(Error::msg("Enter an amount greater than zero."));
    }
    let q = quoted(market_of(asset_id, details)?, side, gross)?;
    Ok(OwnQuote {
        phase: q.phase,
        side,
        gross_input: gross.to_string(),
        spent_input: q.spent.to_string(),
        refund: (gross - q.spent).to_string(),
        output: q.output.to_string(),
        market_fee: q.fee.to_string(),
        ends_launch: q.ends_launch,
        height: details.height,
    })
}

/// How far apart two quotes are, in hundredths of a percent of the phone's own.
fn apart_bps(own: u64, other: u64) -> u64 {
    let bps = u128::from(own.abs_diff(other)) * 10_000 / u128::from(own.max(1));
    u64::try_from(bps).unwrap_or(u64::MAX)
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
    /// The phone's own quote for this trade, from the market record.
    pub own_quote: String,
    /// The quote the node reported with its plan.
    pub node_quote: String,
    /// How far apart they are, in hundredths of a percent of the phone's own.
    pub quote_diff_bps: u64,
    /// "ok", or "warn" when they are more than 5% apart.
    pub quote_check: &'static str,
    /// How far the minimum is below the phone's own quote, in hundredths of a
    /// percent (0 when it is not below).
    pub minimum_below_quote_bps: u64,
    /// "curve" or "dex".
    pub market_phase: &'static str,
    pub market_height: u64,
    /// This buy would end the token's launch.
    pub ends_launch: bool,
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
    let plan = &req.plan.frame;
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

    // 5. The price. The market record must be about the same moment as the plan.
    let parent_id = hex::encode(crate::headers::block_id(&parent));
    let market = market_of(&want.asset_id, &req.market)?;
    let market_height = req.market.height;
    if market_height.abs_diff(parent.height) > MAX_QUOTE_AGE_BLOCKS || (market_height == parent.height && req.market.block_hash != parent_id) {
        return Err(Error::coded("quote_stale", "The price is out of date. Refresh and try again. Nothing was signed."));
    }
    let own = quoted(market, side, gross)?;
    let node_quote = match req.plan.review.quoted_output.as_deref() {
        Some(text) => parse_u64(text, "The server's quote").map_err(|_| bad("its quote is unreadable"))?,
        None => return Err(bad("it has no quote")),
    };
    let quote_diff_bps = apart_bps(own.output, node_quote);
    if quote_diff_bps > QUOTE_REFUSE_BPS {
        return Err(Error::coded(
            "quote_mismatch",
            "The price from the wallet server is far from this token's market record. Nothing was signed. Refresh and try again.",
        ));
    }
    let minimum_below_quote_bps = if minimum < own.output { apart_bps(own.output, minimum) } else { 0 };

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
        parent_id,
        epoch_anchor: hex::encode(anchor),
        trade_id: hex::encode(trade_id.0),
        noid_inputs,
        record_inputs,
        own_quote: own.output.to_string(),
        node_quote: node_quote.to_string(),
        quote_diff_bps,
        quote_check: if quote_diff_bps > QUOTE_WARN_BPS { "warn" } else { "ok" },
        minimum_below_quote_bps,
        market_phase: own.phase,
        market_height,
        ends_launch: own.ends_launch,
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
    use crate::assets::fixtures::{curve_market, launch, pool_market};
    use crate::keys::MasterSecret;
    use noid_tx::native_assets::launch::sequential::quote_curve_exact_input;
    use noid_tx::native_assets::market::sequential::quote_exact_input;
    use noid_tx::native_assets::market::PoolState;
    use noid_tx::native_assets::trade::wire::{TRADE_OWNER_INTENT_MAGIC, TRADE_OWNER_INTENT_VERSION};
    use noid_tx::native_assets::trade::{encode_policy_header, TradePolicy};
    use noid_tx::native_assets::transition::NativeInputClaim;
    use noid_tx::native_assets::{AssetId, TokenBalance};
    use noid_tx::TxInput;

    const SECRET: &str = "1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a7988";
    const OTHER: &str = "o1s32s5m9ughjv2ktvxm8m7y0gmu0swys5t0ufkdnyhv02nudc23cqg7y34s";
    const HEIGHT: u64 = 447_784;
    const ANCHOR: [u8; 32] = [7; 32];
    /// The fee limit the node set on a real plan with one coin (2027-01-01).
    const FEE_LIMIT: u64 = 13_000;
    /// Token units already sold on the test token's launch curve (10,000 tokens).
    const SOLD: u64 = 10_000 * 1_000_000;
    /// The test buy spends 1 NOID; the test sale sells 2 tokens.
    const BUY: u64 = 1_000_000;
    const SELL: u64 = 2_000_000;

    fn chain() -> [u8; 32] {
        hex32(NATIVE_CHAIN_ID_HEX, "chain").unwrap()
    }

    fn me() -> Address {
        MasterSecret::from_hex(SECRET).unwrap().derive_address(0)
    }

    fn other() -> Address {
        parse_address(OTHER).unwrap()
    }

    fn asset() -> [u8; 32] {
        launch().0.asset.0
    }

    fn asset_hex() -> String {
        hex::encode(asset())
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

    fn parent_id() -> String {
        hex::encode(crate::headers::block_id(&parent()))
    }

    /// The token's market record, read at the block the plan is built on.
    fn curve() -> MarketDetails {
        let mut d = curve_market(SOLD, HEIGHT - 1).2;
        d.block_hash = parent_id();
        d
    }

    fn pool() -> MarketDetails {
        let mut d = pool_market(HEIGHT - 1).2;
        d.block_hash = parent_id();
        d
    }

    /// The phone's own quote.
    fn own(market: &MarketDetails, side: Side, gross: u64) -> u64 {
        quote_trade(&asset_hex(), market, side, &gross.to_string()).unwrap().output.parse().unwrap()
    }

    /// The phone's minimum in these tests: 1% under its own quote.
    fn minimum(side: Side) -> u64 {
        own(&curve(), side, if side == Side::Buy { BUY } else { SELL }) * 99 / 100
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
            asset: AssetId(asset()),
            recipient: me(),
            side: LaunchSide::Buy,
            gross_input: BUY,
            minimum_output: minimum(Side::Buy),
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
            policy: TradePolicy { side: LaunchSide::Sell, gross_input: SELL, minimum_output: minimum(Side::Sell), ..buy_policy() },
            funding: vec![noid_in(1, 50_000, me()), token_in(2, asset(), me(), 5_000_000, 0)],
        }
    }

    fn want_buy() -> WantedTrade {
        WantedTrade { asset_id: asset_hex(), side: Side::Buy, gross_input: BUY.to_string(), minimum_output: minimum(Side::Buy).to_string(), valid_until: HEIGHT + 20 }
    }

    fn want_sell() -> WantedTrade {
        WantedTrade { asset_id: asset_hex(), side: Side::Sell, gross_input: SELL.to_string(), minimum_output: minimum(Side::Sell).to_string(), valid_until: HEIGHT + 20 }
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

    /// A request with the node quoting `node_quote` (None: it sent no quote).
    fn request_with(intent: &TradeIntent, trade: WantedTrade, market: MarketDetails, node_quote: Option<u64>) -> TradeRequest {
        let review = NodeReview { quoted_output: node_quote.map(|q| q.to_string()) };
        TradeRequest { plan: TradePlan { frame: frame(raw(intent)), review }, trade, market }
    }

    /// A request on the launch curve with an honest node: its quote is the phone's own.
    fn request(intent: &TradeIntent, trade: WantedTrade) -> TradeRequest {
        let gross = trade.gross_input.parse().ok().filter(|&g| g > 0).unwrap_or(1);
        let quote = own(&curve(), trade.side, gross);
        request_with(intent, trade, curve(), Some(quote))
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
        assert_eq!(r.asset_id, asset_hex());
        assert_eq!((r.gross_input, r.minimum_output), (BUY.to_string(), minimum(Side::Buy).to_string()));
        assert_eq!(r.fee_limit, FEE_LIMIT);
        // The most that can leave: the amount typed plus the most the network may charge.
        assert_eq!(r.max_noid_out, BUY + FEE_LIMIT);
        assert_eq!((r.valid_from, r.valid_until), (HEIGHT, HEIGHT + 20));
        assert_eq!((r.noid_held, r.tokens_held.as_str(), r.input_count), (2_000_000, "0", 1));
        assert_eq!(r.noid_inputs, vec![NoidInput { slot_index: 1, creation_id: "42".into() }]);
        assert!(r.record_inputs.is_empty());
        assert_eq!((r.parent_height, r.parent_id), (HEIGHT - 1, parent_id()));
        assert_eq!(r.epoch_anchor, hex::encode(ANCHOR));
        // The ID is the official statement the owner signs.
        assert_eq!(r.trade_id, hex::encode(buy().authorization_id().unwrap().0));
        // The price: the node agreed with the phone, and the minimum is 1% under the quote.
        let quote = own(&curve(), Side::Buy, BUY);
        assert_eq!((r.own_quote, r.node_quote), (quote.to_string(), quote.to_string()));
        assert_eq!((r.quote_diff_bps, r.quote_check), (0, "ok"));
        assert_eq!(r.minimum_below_quote_bps, apart_bps(quote, minimum(Side::Buy)));
        assert!((100..=101).contains(&r.minimum_below_quote_bps));
        assert_eq!((r.market_phase, r.market_height, r.ends_launch), ("curve", HEIGHT - 1, false));
    }

    #[test]
    fn a_planned_sell_passes() {
        let r = check(&sell(), want_sell()).unwrap();
        assert_eq!(r.side, Side::Sell);
        assert_eq!((r.gross_input, r.minimum_output), (SELL.to_string(), minimum(Side::Sell).to_string()));
        // Selling spends no NOID but the network fee.
        assert_eq!(r.max_noid_out, FEE_LIMIT);
        assert_eq!((r.noid_held, r.tokens_held.as_str(), r.input_count), (50_000, "5000000", 2));
        assert_eq!(r.noid_inputs.len(), 1);
        assert_eq!(r.record_inputs, vec![NoidInput { slot_index: 2, creation_id: ((1u64 << 62) | 43).to_string() }]);
        assert_eq!(r.own_quote, own(&curve(), Side::Sell, SELL).to_string());
    }

    #[test]
    fn a_trade_in_the_tokens_pool_passes_too() {
        let quote = own(&pool(), Side::Buy, BUY);
        let mut t = buy();
        t.policy.minimum_output = quote * 99 / 100;
        let want = WantedTrade { minimum_output: (quote * 99 / 100).to_string(), ..want_buy() };
        let r = check_trade(&me().to_bech32(), &request_with(&t, want, pool(), Some(quote))).unwrap();
        assert_eq!((r.market_phase, r.own_quote, r.quote_check), ("dex", quote.to_string(), "ok"));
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
        t.policy.gross_input = BUY + 500_000;
        refused(&t, want_buy(), "spends more");
        let mut t = buy();
        t.policy.gross_input = BUY - 1;
        refused(&t, want_buy(), "spends less");

        // The node's own minimum (its quote less 1%) instead of the phone's, or 1.
        let mut t = buy();
        t.policy.minimum_output = 1;
        refused(&t, want_buy(), "minimum of 1");
        let mut t = buy();
        t.policy.minimum_output -= 1;
        refused(&t, want_buy(), "lower minimum");
        let mut t = buy();
        t.policy.minimum_output += 1;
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
        t.funding = vec![noid_in(1, BUY + FEE_LIMIT - 1, me())];
        refused(&t, want_buy(), "underfunded");
        // Token records on a buy.
        let mut t = buy();
        t.funding.push(token_in(2, asset(), me(), 100, 0));
        refused(&t, want_buy(), "tokens on a buy");
        // Selling: another token's record, another owner's record, a locked record, too few tokens.
        let mut t = sell();
        t.funding[1] = token_in(2, [8; 32], me(), 5_000_000, 0);
        refused(&t, want_sell(), "another token's record");
        let mut t = sell();
        t.funding[1] = token_in(2, asset(), other(), 5_000_000, 0);
        refused(&t, want_sell(), "another owner's record");
        let mut t = sell();
        t.funding[1] = token_in(2, asset(), me(), 5_000_000, HEIGHT + 1);
        refused(&t, want_sell(), "a locked record");
        let mut t = sell();
        t.funding[1] = token_in(2, asset(), me(), SELL - 1, 0);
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
        r.plan.frame.intent_kind = "operation".into();
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.frame.schema_version = 2;
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.frame.owner = OTHER.into();
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.frame.chain_id = hex::encode([0u8; 32]);
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.frame.candidate_height += 1;
        assert!(check_trade(&owner, &r).is_err());
        // The anchor in the frame is not the one the trade is bound to.
        let mut r = good.clone();
        r.plan.frame.epoch_anchor = hex::encode([8u8; 32]);
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.frame.owner_authorization_version = 3;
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
        let mut r = good.clone();
        r.plan.frame = frame(wire.to_bytes().unwrap());
        assert!(check_trade(&owner, &r).is_err());
        // Junk, and bytes after the end.
        let mut r = good.clone();
        r.plan.frame = frame(vec![0; 40]);
        assert!(check_trade(&owner, &r).is_err());
        let mut r = good.clone();
        r.plan.frame.unsigned_intent_hex.push_str("00");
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

    #[test]
    fn the_phones_quote_is_the_official_one() {
        let id = asset_hex();
        // On the launch curve.
        let (def, state, market) = curve_market(SOLD, HEIGHT - 1);
        let q = quote_trade(&id, &market, Side::Buy, &BUY.to_string()).unwrap();
        let official = quote_curve_exact_input(def, state, LaunchSide::Buy, BUY, 1).unwrap();
        assert_eq!((q.phase, q.side, q.height), ("curve", Side::Buy, HEIGHT - 1));
        assert_eq!(q.output, official.output().to_string());
        assert_eq!((q.spent_input, q.refund), (official.spent_input().to_string(), official.refund_input().to_string()));
        assert!(!q.ends_launch);
        // The curve sells whole units: what 1 NOID can't buy comes back.
        assert_eq!(official.spent_input() + official.refund_input(), BUY);
        let q = quote_trade(&id, &market, Side::Sell, &SELL.to_string()).unwrap();
        let official = quote_curve_exact_input(def, state, LaunchSide::Sell, SELL, 1).unwrap();
        assert_eq!((q.output, q.spent_input, q.refund.as_str()), (official.output().to_string(), SELL.to_string(), "0"));

        // A buy big enough to end the launch continues in the pool.
        let big = 1u64 << 50;
        let official = quote_curve_exact_input(def, state, LaunchSide::Buy, big, 1).unwrap();
        assert!(matches!(official.after(), TradeState::Market(_)));
        let q = quote_trade(&id, &market, Side::Buy, &big.to_string()).unwrap();
        assert!(q.ends_launch);
        assert_eq!((q.output, q.market_fee), (official.output().to_string(), official.market_fee().to_string()));

        // In the pool, after the launch: the official constant-product quote with its fee.
        let (def, state, market) = pool_market(HEIGHT - 1);
        let q = quote_trade(&id, &market, Side::Buy, &BUY.to_string()).unwrap();
        let official = quote_exact_input(def, state, NOID_ASSET, BUY, 1).unwrap();
        assert_eq!((q.phase, q.output, q.market_fee), ("dex", official.output().to_string(), official.fee().to_string()));
        assert!(official.fee() > 0);
        let q = quote_trade(&id, &market, Side::Sell, &SELL.to_string()).unwrap();
        let official = quote_exact_input(def, state, def.quote, SELL, 1).unwrap();
        assert_eq!(q.output, official.output().to_string());
    }

    #[test]
    fn a_market_that_cannot_be_traded_says_why() {
        let id = asset_hex();
        let code = |market: &MarketDetails, side: Side, gross: u64| quote_trade(&id, market, side, &gross.to_string()).unwrap_err().code;
        // The node knows no market for the token.
        let none = MarketDetails { item: None, ..curve() };
        assert_eq!(code(&none, Side::Buy, BUY), "market_unavailable");
        // More tokens than the curve ever sold can't be sold into it.
        assert_eq!(code(&curve(), Side::Sell, SOLD + 1), "no_fill");
        // A pool whose owner can still withdraw its liquidity: the node refuses it too.
        let (def, locked, _) = pool_market(HEIGHT - 1);
        let state = PoolState { locked_shares: locked.total_shares - 1, ..locked };
        assert_eq!(quoted(TokenMarket::Dex { def, state }, Side::Buy, BUY).err().unwrap().code, "market_unsupported");
        assert_eq!(quoted(TokenMarket::Dex { def, state }, Side::Sell, SELL).err().unwrap().code, "market_unsupported");
        // A pool or a launch in the middle of a round.
        let state = PoolState { phase: PoolPhase::Frozen, ..locked };
        assert_eq!(quoted(TokenMarket::Dex { def, state }, Side::Buy, BUY).err().unwrap().code, "market_busy");
        let (def, idle, _) = curve_market(SOLD, HEIGHT - 1);
        let state = noid_tx::native_assets::launch::LaunchState { phase: PoolPhase::Frozen, ..idle };
        assert_eq!(quoted(TokenMarket::Curve { def, state }, Side::Buy, BUY).err().unwrap().code, "market_busy");
        // Nothing typed.
        assert!(quote_trade(&id, &curve(), Side::Buy, "0").is_err());
        assert!(quote_trade(&id, &curve(), Side::Buy, "abc").is_err());
        // A record for another token.
        assert!(quote_trade(&hex::encode([9u8; 32]), &curve(), Side::Buy, "1000000").is_err());
    }

    #[test]
    fn the_nodes_quote_is_compared_with_the_phones_own() {
        let quote = own(&curve(), Side::Buy, BUY);
        let with = |node: Option<u64>| check_trade(&me().to_bech32(), &request_with(&buy(), want_buy(), curve(), node));
        let verdict = |node: u64| with(Some(node)).map(|r| (r.quote_check, r.quote_diff_bps)).map_err(|e| e.code);

        // The limits, exactly: 5% and 50% of the phone's own quote.
        assert_eq!((apart_bps(1_000, 1_050), apart_bps(1_000, 950)), (QUOTE_WARN_BPS, QUOTE_WARN_BPS));
        assert_eq!((apart_bps(1_000, 1_500), apart_bps(1_000, 500)), (QUOTE_REFUSE_BPS, QUOTE_REFUSE_BPS));
        assert_eq!((apart_bps(0, 0), apart_bps(0, 5), apart_bps(1, u64::MAX) > QUOTE_REFUSE_BPS), (0, 50_000, true));

        assert_eq!(verdict(quote), Ok(("ok", 0)));
        // A few percent apart, either way: fine.
        assert_eq!(verdict(quote + quote * 4 / 100).map(|v| v.0), Ok("ok"));
        assert_eq!(verdict(quote - quote * 4 / 100).map(|v| v.0), Ok("ok"));
        // More than 5%: the review screen warns.
        assert_eq!(verdict(quote + quote * 6 / 100).map(|v| v.0), Ok("warn"));
        assert_eq!(verdict(quote - quote * 6 / 100).map(|v| v.0), Ok("warn"));
        assert_eq!(verdict(quote + quote * 49 / 100).map(|v| v.0), Ok("warn"));
        // More than 50%: nothing is signed, whichever side the node errs on.
        assert_eq!(verdict(quote + quote * 52 / 100), Err("quote_mismatch"));
        assert_eq!(verdict(quote * 48 / 100), Err("quote_mismatch"));
        assert_eq!(verdict(quote * 1_000), Err("quote_mismatch"));
        assert_eq!(verdict(0), Err("quote_mismatch"));
        // No quote at all, or one that is not a number.
        assert_eq!(with(None).unwrap_err().code, "plan_refused");
        let mut r = request_with(&buy(), want_buy(), curve(), Some(quote));
        r.plan.review.quoted_output = Some("lots".into());
        assert_eq!(check_trade(&me().to_bech32(), &r).unwrap_err().code, "plan_refused");
    }

    #[test]
    fn the_market_record_must_be_about_the_same_moment_as_the_plan() {
        let quote = own(&curve(), Side::Buy, BUY);
        let at = |height: u64, block: Option<String>| {
            let mut market = curve_market(SOLD, height).2;
            if let Some(block) = block {
                market.block_hash = block;
            }
            check_trade(&me().to_bech32(), &request_with(&buy(), want_buy(), market, Some(quote))).map(|r| r.market_height).map_err(|e| e.code)
        };
        let parent_height = HEIGHT - 1;
        // The same block as the plan's parent.
        assert_eq!(at(parent_height, Some(parent_id())), Ok(parent_height));
        // The same height but another block: not the same chain.
        assert_eq!(at(parent_height, None), Err("quote_stale"));
        // A few blocks either way is fine; further is out of date.
        assert_eq!(at(parent_height - MAX_QUOTE_AGE_BLOCKS, None), Ok(parent_height - MAX_QUOTE_AGE_BLOCKS));
        assert_eq!(at(parent_height + MAX_QUOTE_AGE_BLOCKS, None), Ok(parent_height + MAX_QUOTE_AGE_BLOCKS));
        assert_eq!(at(parent_height - MAX_QUOTE_AGE_BLOCKS - 1, None), Err("quote_stale"));
        assert_eq!(at(parent_height + MAX_QUOTE_AGE_BLOCKS + 1, None), Err("quote_stale"));

        // A market record for another token, or none, with a plan that is otherwise right.
        let none = MarketDetails { item: None, ..curve() };
        assert_eq!(check_trade(&me().to_bech32(), &request_with(&buy(), want_buy(), none, Some(quote))).unwrap_err().code, "market_unavailable");
        let mut t = buy();
        t.policy.asset = AssetId([9; 32]);
        let want = WantedTrade { asset_id: hex::encode([9u8; 32]), ..want_buy() };
        assert!(check_trade(&me().to_bech32(), &request_with(&t, want, curve(), Some(quote))).is_err());
    }

    /// The JSON the app sends: the node's plan as it comes (snake_case, with
    /// fields this module ignores), the trade the user asked for, and the
    /// market record as the wallet server passes it on.
    #[test]
    fn through_the_app_entry_point() {
        let r = request(&buy(), want_buy());
        let quote = own(&curve(), Side::Buy, BUY);
        let plan = serde_json::json!({
            "schema_version": 1, "plan_id": "ab", "intent_id": "cd", "owner": r.plan.frame.owner,
            "candidate_height": HEIGHT, "parent_header_hex": r.plan.frame.parent_header_hex, "chain_id": NATIVE_CHAIN_ID_HEX,
            "epoch_anchor": r.plan.frame.epoch_anchor, "owner_authorization_version": 4, "intent_kind": "trade",
            "unsigned_intent_hex": r.plan.frame.unsigned_intent_hex,
            // Of the node's own review only the quote is read, and only to compare.
            "review": { "quoted_output": quote.to_string(), "minimum_output": "1", "fee_micronoid": "1", "recipient": OTHER },
        });
        let market = serde_json::to_value(curve()).unwrap();
        let trade = serde_json::json!({ "assetId": asset_hex(), "side": "buy", "grossInput": BUY.to_string(), "minimumOutput": minimum(Side::Buy).to_string(), "validUntil": HEIGHT + 20 });
        let run = |method: &str, args: serde_json::Value| -> serde_json::Value { serde_json::from_str(&crate::call(method, &args.to_string())).unwrap() };
        let call = |trade: &serde_json::Value| run("checkTrade", serde_json::json!({ "owner": me().to_bech32(), "request": { "plan": plan, "trade": trade, "market": market } }));
        let out = call(&trade);
        assert_eq!(out["ok"]["side"], "buy");
        assert_eq!(out["ok"]["minimumOutput"], minimum(Side::Buy).to_string());
        assert_eq!(out["ok"]["maxNoidOut"], BUY + FEE_LIMIT);
        assert_eq!(out["ok"]["noidInputs"][0]["slotIndex"], 1);
        assert_eq!((&out["ok"]["ownQuote"], &out["ok"]["quoteCheck"]), (&serde_json::json!(quote.to_string()), &serde_json::json!("ok")));
        // A different minimum in the request: the same plan is refused.
        let mut other = trade.clone();
        other["minimumOutput"] = (minimum(Side::Buy) + 1).to_string().into();
        assert_eq!(call(&other)["error"]["code"], "plan_refused");
        // An unknown side never reaches the check.
        let mut odd = trade.clone();
        odd["side"] = "swap".into();
        assert!(call(&odd)["error"].is_object());

        // The swap screen's quote, before any plan exists.
        let q = run("quoteTrade", serde_json::json!({ "assetId": asset_hex(), "market": market, "side": "buy", "grossInput": BUY.to_string() }));
        assert_eq!((&q["ok"]["output"], &q["ok"]["phase"]), (&serde_json::json!(quote.to_string()), &serde_json::json!("curve")));
        assert_eq!(q["ok"]["endsLaunch"], false);
    }
    fn text(v: &serde_json::Value) -> String {
        v.as_str().map(String::from).unwrap_or_else(|| v.to_string())
    }

    /// A market record as the node sends it, turned the way the wallet server does (backend/src/assets.ts).
    fn market_from_node(m: &serde_json::Value) -> MarketDetails {
        let holding = |h: &serde_json::Value| crate::assets::Holding {
            root: text(&h["root"]),
            kind: h["kind"].as_u64().unwrap() as u16,
            opening_hex: text(&h["opening_hex"]),
            dependency_hex: h["dependency_hex"].as_str().map(String::from),
            slot_index: h["slot_index"].as_u64().unwrap() as u32,
            creation_id: text(&h["creation_id"]),
            amount_micronoid: text(&h["amount_micronoid"]),
            unlock_height: text(&h["unlock_height"]),
            reserved: h["reserved"].as_bool().unwrap_or(false),
        };
        let item = (!m["item"].is_null()).then(|| crate::assets::CatalogItem {
            key: text(&m["item"]["key"]),
            primary: holding(&m["item"]["primary"]),
            related: m["item"]["related"].as_array().unwrap().iter().map(holding).collect(),
        });
        MarketDetails { height: m["height"].as_u64().unwrap(), block_hash: text(&m["block_hash"]), state_root: text(&m["state_root"]), item }
    }

    /// Real market records and trade plans from a node, one JSON object per
    /// line (releases/noid-server-quote-check.py writes them). Every plan must
    /// pass the whole check, and where the record and the plan are from the
    /// same block the phone's quote must equal the node's to the unit.
    /// QUOTE_FILE=... cargo test --lib real_quotes -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_quotes() {
        let path = std::env::var("QUOTE_FILE").expect("QUOTE_FILE");
        let (mut plans, mut same_block, mut curve, mut dex) = (0, 0, 0, 0);
        for line in std::fs::read_to_string(path).unwrap().lines().filter(|l| l.trim_start().starts_with('{')) {
            let v: serde_json::Value = serde_json::from_str(line).unwrap();
            let asset = text(&v["asset"]);
            let side: Side = serde_json::from_value(v["side"].clone()).unwrap();
            let gross = text(&v["gross"]);
            let market = market_from_node(&v["market"]);
            let own = quote_trade(&asset, &market, side, &gross).unwrap();
            let plan: TradePlan = serde_json::from_value(v["plan"].clone()).unwrap();
            let node = plan.review.quoted_output.clone().expect("the node's quote");
            let parent = Header::from_hex(&plan.frame.parent_header_hex).unwrap();
            let trade = WantedTrade { asset_id: asset.clone(), side, gross_input: gross.clone(), minimum_output: text(&v["minimum"]), valid_until: v["valid_until"].as_u64().unwrap() };
            let review = check_trade(&text(&v["owner"]), &TradeRequest { plan, trade, market: market.clone() });
            println!(
                "{} {:?} {:>5} gross {:>8} own {:>14} node {:>14} record@{} plan@{} {}",
                &asset[..8],
                side,
                own.phase,
                gross,
                own.output,
                node,
                market.height,
                parent.height,
                match &review {
                    Ok(r) => format!("checks pass, quotes {} ({} bps apart), fee limit {}", r.quote_check, r.quote_diff_bps, r.fee_limit),
                    Err(e) => format!("REFUSED {}: {}", e.code, e.message),
                }
            );
            plans += 1;
            if own.phase == "curve" { curve += 1 } else { dex += 1 }
            if market.height == parent.height {
                assert_eq!(own.output, node, "same block, so the same quote to the unit");
                same_block += 1;
            }
            review.expect("a real plan passes every check");
        }
        println!("{plans} real plans ({curve} on a launch curve, {dex} in a pool), {same_block} compared to the unit");
        assert!(same_block > 0, "no plan was from the same block as its market record");
    }
}
