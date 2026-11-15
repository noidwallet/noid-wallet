//! JSON API used by the app: `call(method, args_json) -> result_json`.
//! Success: `{"ok": <result>}`. Failure: `{"error": {"code", "message"}}`.
//! Amounts are integer μNOID (1 NOID = 1,000,000 μNOID).

use std::collections::HashSet;
use std::path::PathBuf;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use zeroize::Zeroizing;

use crate::keys::{parse_address, photo_key_from_path, photo_key_self_test, MasterSecret, MAX_WALLET_ADDRESSES};
use crate::tx::{self, FeeContext, Utxo};
use crate::Error;

pub fn call(method: &str, args_json: &str) -> String {
    let result = std::panic::catch_unwind(|| dispatch(method, args_json));
    let value = match result {
        Ok(Ok(ok)) => json!({ "ok": ok }),
        Ok(Err(e)) => json!({ "error": { "code": e.code, "message": e.message } }),
        Err(_) => json!({ "error": { "code": "panic", "message": "The wallet core hit an unexpected error." } }),
    };
    value.to_string()
}

fn args<T: DeserializeOwned>(json: &str) -> Result<T, Error> {
    serde_json::from_str(if json.trim().is_empty() { "{}" } else { json })
        .map_err(|e| Error::msg(format!("Bad request: {e}")))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecretArgs {
    secret_hex: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeriveArgs {
    secret_hex: Zeroizing<String>,
    #[serde(default)]
    start: u32,
    #[serde(default = "one")]
    count: u32,
}
fn one() -> u32 {
    1
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeeArgs {
    active_slot_count: u64,
    log_slots: u32,
    #[serde(default)]
    relay_floor: u64,
}
impl From<&FeeArgs> for FeeContext {
    fn from(a: &FeeArgs) -> Self {
        FeeContext { active_slot_count: a.active_slot_count, log_slots: a.log_slots, relay_floor: a.relay_floor }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlanSendArgs {
    utxos: Vec<Utxo>,
    #[serde(default)]
    pending_input_slots: Vec<u32>,
    amount: u64,
    fee: Option<u64>,
    /// NOID wallet fee in μNOID (0 or missing: none).
    #[serde(default)]
    wallet_fee: u64,
    #[serde(flatten)]
    fees: FeeArgs,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlanConsolidationArgs {
    utxos: Vec<Utxo>,
    #[serde(default)]
    pending_input_slots: Vec<u32>,
    max_inputs: Option<usize>,
    #[serde(flatten)]
    fees: FeeArgs,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildArgs {
    secret_hex: Zeroizing<String>,
    key_index: u32,
    utxos: Vec<Utxo>,
    selected_slots: Vec<u32>,
    to: Option<String>,
    amount: u64,
    /// NOID wallet fee output: amount (μNOID) and the fee address.
    #[serde(default)]
    wallet_fee: u64,
    wallet_fee_to: Option<String>,
    fee: u64,
    epoch_anchor_hex: String,
    slot_hints: Vec<u32>,
    #[serde(default)]
    pending_output_slots: Vec<u32>,
    /// Chain tip from /v1/prepare: decides the proof construction (v2.1).
    tip_height: u64,
}

/// Pictures come from the picker's copy in the app's cache (and the media
/// cache for token pictures). The core must not be pointed at any other file
/// the app process can read.
fn app_cache_path(p: &str) -> Result<PathBuf, Error> {
    let p = p.trim_start_matches("file://");
    if !p.starts_with('/') || p.contains("/../") || p.ends_with("/..") || !p.contains("/cache/") {
        return Err(Error::msg("The picture must come from the app's own cache."));
    }
    Ok(PathBuf::from(p))
}

fn dispatch(method: &str, json: &str) -> Result<Value, Error> {
    match method {
        "version" => Ok(json!({
            "core": env!("CARGO_PKG_VERSION"),
            "parano1dRev": "848209d5db75137483cb41a94b310ad11463473f",
            "photoKey": "v1",
        })),

        "generateSecret" => {
            let secret = MasterSecret::generate();
            Ok(json!({ "secretHex": secret.to_hex().as_str(), "keyId": secret.key_id(), "address": secret.derive_address(0).to_bech32() }))
        }

        "inspectSecret" => {
            let a: SecretArgs = args(json)?;
            let secret = MasterSecret::from_hex(&a.secret_hex)?;
            Ok(json!({ "keyId": secret.key_id(), "address": secret.derive_address(0).to_bech32() }))
        }

        "photoKeySelfTest" => Ok(json!({ "ok": photo_key_self_test()? })),

        "photoKey" => {
            #[derive(Deserialize)]
            struct A {
                path: String,
            }
            let a: A = args(json)?;
            let path = app_cache_path(&a.path)?;
            let key = photo_key_from_path(&path)?;
            Ok(json!({
                "secretHex": key.secret.to_hex().as_str(),
                "keyId": key.secret.key_id(),
                "address": key.secret.derive_address(0).to_bech32(),
                "width": key.width,
                "height": key.height,
            }))
        }

        "deriveAddresses" => {
            let a: DeriveArgs = args(json)?;
            let secret = MasterSecret::from_hex(&a.secret_hex)?;
            let end = a.start.saturating_add(a.count.min(100)).min(MAX_WALLET_ADDRESSES);
            let list: Vec<Value> = (a.start..end)
                .map(|i| json!({ "index": i, "address": secret.derive_address(i).to_bech32() }))
                .collect();
            Ok(Value::Array(list))
        }

        "validateAddress" => {
            #[derive(Deserialize)]
            struct A {
                address: String,
            }
            let a: A = args(json)?;
            Ok(match parse_address(&a.address) {
                Ok(addr) => json!({ "valid": true, "address": addr.to_bech32() }),
                Err(e) => json!({ "valid": false, "error": e.message }),
            })
        }

        "feeBreakdown" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                inputs: u64,
                outputs: u64,
                #[serde(flatten)]
                fees: FeeArgs,
            }
            let a: A = args(json)?;
            let b = crate::fees::fee_breakdown(a.inputs, a.outputs, a.fees.active_slot_count, a.fees.log_slots);
            Ok(json!({ "breakdown": b, "minimum": b.required_total.max(a.fees.relay_floor) }))
        }

        "planSend" => {
            let a: PlanSendArgs = args(json)?;
            let pending: HashSet<u32> = a.pending_input_slots.into_iter().collect();
            let plan = tx::plan_send(&a.utxos, &pending, a.amount, a.fee, (&a.fees).into(), a.wallet_fee)?;
            Ok(serde_json::to_value(plan).unwrap())
        }

        // Gift card `index` of this wallet: its secret (goes into the link) and address.
        "giftKey" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                secret_hex: Zeroizing<String>,
                index: u32,
            }
            let a: A = args(json)?;
            let gift = MasterSecret::from_hex(&a.secret_hex)?.derive_gift_secret(a.index);
            Ok(json!({ "giftSecretHex": *gift.to_hex(), "address": gift.derive_address(0).to_bech32(), "index": a.index }))
        }

        // Addresses of gift cards start..start+count, for finding gifts after a restore.
        "giftAddresses" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                secret_hex: Zeroizing<String>,
                start: u32,
                count: u32,
            }
            let a: A = args(json)?;
            if a.count == 0 || a.count > 200 {
                return Err(Error::msg("Ask for between 1 and 200 gift addresses."));
            }
            let master = MasterSecret::from_hex(&a.secret_hex)?;
            let list: Vec<Value> = (a.start..a.start.saturating_add(a.count))
                .map(|i| json!({ "index": i, "address": master.derive_gift_secret(i).derive_address(0).to_bech32() }))
                .collect();
            Ok(Value::Array(list))
        }

        "planSweep" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                utxos: Vec<Utxo>,
                #[serde(default)]
                pending_input_slots: Vec<u32>,
                #[serde(flatten)]
                fees: FeeArgs,
            }
            let a: A = args(json)?;
            let pending: HashSet<u32> = a.pending_input_slots.into_iter().collect();
            let plan = tx::plan_sweep(&a.utxos, &pending, (&a.fees).into())?;
            Ok(serde_json::to_value(plan).unwrap())
        }

        "planConsolidation" => {
            let a: PlanConsolidationArgs = args(json)?;
            let pending: HashSet<u32> = a.pending_input_slots.into_iter().collect();
            let plan = tx::plan_consolidation(
                &a.utxos,
                &pending,
                a.max_inputs.unwrap_or(tx::MAX_CONSOLIDATION_INPUTS),
                (&a.fees).into(),
            )?;
            Ok(serde_json::to_value(plan).unwrap())
        }

        // Payment when `to` is set; consolidation (pay to self, no change) when not.
        "buildTransaction" => {
            let a: BuildArgs = args(json)?;
            let exact = a.to.is_none();
            let secret = MasterSecret::from_hex(&a.secret_hex)?;
            let to = match &a.to {
                Some(addr) => parse_address(addr)?,
                None => secret.derive_address(a.key_index),
            };
            let mut anchor = [0u8; 32];
            hex::decode_to_slice(a.epoch_anchor_hex.trim(), &mut anchor)
                .map_err(|_| Error::msg("The network returned an invalid epoch anchor."))?;
            let pending_out: HashSet<u32> = a.pending_output_slots.into_iter().collect();
            let hints: Vec<u32> = a.slot_hints.into_iter().filter(|s| !pending_out.contains(s)).collect();
            let wallet_fee = match (a.wallet_fee, &a.wallet_fee_to) {
                (0, _) => None,
                (v, Some(addr)) => Some((parse_address(addr)?, v)),
                (_, None) => return Err(Error::msg("A wallet fee needs its fee address.")),
            };
            let inputs = tx::take_selected(&a.utxos, &a.selected_slots)?;
            let built = tx::build_and_prove(tx::BuildRequest {
                secret: &secret,
                key_index: a.key_index,
                inputs,
                to,
                amount: a.amount,
                wallet_fee,
                fee: a.fee,
                epoch_anchor: anchor,
                output_slot_hints: hints,
                exact,
                tip_height: a.tip_height,
            })?;
            Ok(serde_json::to_value(built).unwrap())
        }

        // Parano1d v2.1 tokens and NFTs (see assets.rs).
        // Token and NFT sends: check the server's plan (no secret) for the
        // review screen, then build and prove it.
        "checkNativeSend" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                owner: String,
                request: crate::native_send::NativeSendRequest,
                #[serde(default)]
                pending_output_slots: Vec<u32>,
            }
            let mut a: A = args(json)?;
            a.request.slot_hints.retain(|s| !a.pending_output_slots.contains(s));
            Ok(serde_json::to_value(crate::native_send::check_native_send(&a.owner, &a.request)?).unwrap())
        }

        "buildNativeSend" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                secret_hex: Zeroizing<String>,
                key_index: u32,
                request: crate::native_send::NativeSendRequest,
                #[serde(default)]
                pending_output_slots: Vec<u32>,
            }
            let mut a: A = args(json)?;
            a.request.slot_hints.retain(|s| !a.pending_output_slots.contains(s));
            let secret = MasterSecret::from_hex(&a.secret_hex)?;
            Ok(serde_json::to_value(crate::native_send::build_native_send(&secret, a.key_index, &a.request)?).unwrap())
        }

        // Name, description, website and picture of a new collection or NFT.
        "prepareAssetMedia" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                kind: crate::assets::MediaKind,
                name: String,
                #[serde(default)]
                description: String,
                #[serde(default)]
                website: Option<String>,
                #[serde(default)]
                image_path: Option<String>,
                #[serde(default)]
                png_out: Option<String>,
            }
            let a: A = args(json)?;
            // Read from and write to the app's own cache only.
            let image_path = a.image_path.as_deref().map(app_cache_path).transpose()?;
            let png_out = a.png_out.as_deref().map(app_cache_path).transpose()?;
            let media = crate::media::prepare_media(
                a.kind,
                &a.name,
                &a.description,
                a.website.as_deref(),
                image_path.as_deref(),
                png_out.as_deref(),
            )?;
            Ok(serde_json::to_value(media).unwrap())
        }

        // NFT collections, minting and token burns (native_actions.rs).
        "checkNativeAction" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                owner: String,
                request: crate::native_actions::NativeActionRequest,
                #[serde(default)]
                pending_output_slots: Vec<u32>,
            }
            let mut a: A = args(json)?;
            a.request.slot_hints.retain(|s| !a.pending_output_slots.contains(s));
            Ok(serde_json::to_value(crate::native_actions::check_native_action(&a.owner, &a.request)?).unwrap())
        }

        "buildNativeAction" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                secret_hex: Zeroizing<String>,
                key_index: u32,
                request: crate::native_actions::NativeActionRequest,
                #[serde(default)]
                pending_output_slots: Vec<u32>,
            }
            let mut a: A = args(json)?;
            a.request.slot_hints.retain(|s| !a.pending_output_slots.contains(s));
            let secret = MasterSecret::from_hex(&a.secret_hex)?;
            Ok(serde_json::to_value(crate::native_actions::build_native_action(&secret, a.key_index, &a.request)?).unwrap())
        }

        "checkAssets" => {
            #[derive(Deserialize)]
            struct A {
                owner: String,
                page: crate::assets::HoldingsPage,
            }
            let a: A = args(json)?;
            crate::assets::check_holdings(&a.owner, &a.page)
        }

        "checkToken" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                asset_id: String,
                market: crate::assets::MarketDetails,
                /// The wallet's units of this token, to value them (decimal string).
                #[serde(default)]
                units: Option<String>,
            }
            let a: A = args(json)?;
            // Units that don't fit just leave the value out; the token itself still shows.
            let units = a.units.and_then(|u| u.parse::<u64>().ok());
            crate::assets::check_token(&a.asset_id, &a.market, units)
        }

        "checkMetadata" => {
            #[derive(Deserialize)]
            struct A {
                hash: String,
                text: String,
                kind: crate::assets::MediaKind,
            }
            let a: A = args(json)?;
            let m = crate::assets::check_metadata(&a.hash, &a.text, a.kind)?;
            Ok(json!({
                "name": m.name,
                "symbol": m.symbol,
                "description": m.description,
                "website": m.website,
                "image": m.image.map(|i| json!({ "hash": i.hash, "width": i.width, "height": i.height, "bytes": i.bytes })),
            }))
        }

        "checkImage" => {
            #[derive(Deserialize)]
            struct A {
                path: String,
                hash: String,
                width: u32,
                height: u32,
                bytes: u32,
            }
            let a: A = args(json)?;
            let path = app_cache_path(&a.path)?;
            let image = crate::assets::MediaImage {
                hash: a.hash,
                media_type: "image/png".into(),
                width: a.width,
                height: a.height,
                bytes: a.bytes,
            };
            crate::assets::check_image_file(&path, &image)?;
            Ok(json!({ "ok": true }))
        }

        // Following the chain on the phone (see chain.rs).
        "chainInfo" => {
            #[derive(Deserialize)]
            struct A {
                state: Option<crate::chain::ChainState>,
            }
            let a: A = args(json)?;
            let t = match a.state {
                Some(s) => crate::chain::Tracker::load(&s)?,
                None => crate::chain::Tracker::new(),
            };
            Ok(serde_json::to_value(crate::chain::ChainInfo::from(&t)).map_err(|e| Error::msg(e.to_string()))?)
        }

        // A getSlotProof response, checked against a header this phone
        // checked itself (see slot_proof.rs).
        "verifySlotProof" => {
            #[derive(Deserialize)]
            struct A {
                state: crate::chain::ChainState,
                /// As the server sent it: read below, so a malformed proof is
                /// told apart from the phone's own arguments.
                proof: Value,
                /// The slots the phone asked about, sorted and unique.
                indices: Vec<u32>,
            }
            let a: A = args(json)?;
            // The phone's own stored chain: its problems are not the server's.
            let t = crate::chain::Tracker::load(&a.state)?;
            let proof: crate::slot_proof::SlotProof = serde_json::from_value(a.proof)
                .map_err(|e| Error::coded("proof_invalid", format!("The coin proof can't be read ({e}).")))?;
            verify_slot_proof_on(&t, &proof, &a.indices)
        }

        "syncHeaders" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                state: Option<crate::chain::ChainState>,
                headers_hex: Vec<String>,
                /// The phone's clock, seconds since the Unix epoch.
                now: u64,
            }
            let a: A = args(json)?;
            if a.headers_hex.len() > crate::chain::MAX_BATCH {
                return Err(Error::coded("too_many", "Too many headers in one call."));
            }
            let mut t = match a.state {
                Some(s) => crate::chain::Tracker::load(&s)?,
                None => crate::chain::Tracker::new(),
            };
            let mut headers = Vec::with_capacity(a.headers_hex.len());
            for (i, hx) in a.headers_hex.iter().enumerate() {
                headers.push(
                    crate::headers::Header::from_hex(hx)
                        .ok_or_else(|| Error::coded("malformed", format!("Header {i} is not a 212-byte block header.")))?,
                );
            }
            let report = t.sync(&headers, a.now);
            Ok(json!({
                "state": t.state(),
                "info": crate::chain::ChainInfo::from(&t),
                "accepted": report.accepted,
                "refused": report.refused,
                "reorgDepth": report.reorg_depth,
            }))
        }

        _ => Err(Error::msg(format!("Unknown method: {method}"))),
    }
}

/// The phone's verdict on one coin proof, against its own chain (`t`).
fn verify_slot_proof_on(t: &crate::chain::Tracker, proof: &crate::slot_proof::SlotProof, indices: &[u32]) -> Result<Value, Error> {
    let phone_tip = t.tip().height;
    let none = |status: &str| Ok(json!({ "status": status, "height": proof.height, "phoneTip": phone_tip }));
    // The node proves at its tip. An older proof only says the coin was
    // there back then (it may be spent since): no verdict.
    if proof.height.saturating_add(crate::slot_proof::MAX_PROOF_LAG) < phone_tip {
        return none("stale");
    }
    let Some((header, id)) = t.header_at(proof.height) else {
        // Not a block the phone holds (yet): no verdict.
        return none("unknown_block");
    };
    use crate::slot_proof::VerifyError as V;
    match crate::slot_proof::verify(proof, &header, &id, indices) {
        Ok(slots) => Ok(json!({
            "status": "proven",
            "height": header.height,
            "blockId": hex::encode(id),
            // Deep enough, with enough work on top, to count (chain.rs).
            "checked": t.checked_id_at(header.height).is_some(),
            "slots": slots,
        })),
        // A competing block at the tip (a fresh proof is never deep enough
        // to count as checked): no verdict, not an alarm.
        Err(V::OtherBlock) => none("other_block"),
        Err(e) => Err(Error::coded("proof_invalid", format!("The coin proof doesn't check out ({e:?})."))),
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn gift_keys_through_json() {
        let secret = "01".repeat(32);
        let g = ok("giftKey", json!({ "secretHex": secret, "index": 3 }));
        let list = ok("giftAddresses", json!({ "secretHex": secret, "start": 0, "count": 5 }));
        assert_eq!(list.as_array().unwrap().len(), 5);
        assert_eq!(list[3]["address"], g["address"]);
        // The gift secret is itself a wallet whose first address is the gift address.
        let inspected = ok("inspectSecret", json!({ "secretHex": g["giftSecretHex"] }));
        assert_eq!(inspected["address"], g["address"]);
        assert_ne!(g["giftSecretHex"], json!(secret));
    }
    use super::*;

    fn ok(method: &str, a: Value) -> Value {
        let out: Value = serde_json::from_str(&call(method, &a.to_string())).unwrap();
        assert!(out.get("error").is_none(), "{method} failed: {out}");
        out["ok"].clone()
    }

    #[test]
    fn end_to_end_send_through_json() {
        let secret = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";
        let me = ok("inspectSecret", json!({ "secretHex": secret }));
        assert_eq!(me["address"], "o1wrznmh6td3mgg9mu0a3kkxxn2lnfu827uykrnpaa90mex8su9zcs5sjxrk");

        let utxos = json!([{ "slotIndex": 5, "value": 2_000_000, "creationId": 9 }]);
        let fee_ctx = json!({ "activeSlotCount": 0, "logSlots": 24, "relayFloor": 5000 });
        let mut plan_args = json!({ "utxos": utxos, "amount": 1_000_000, "fee": null });
        plan_args.as_object_mut().unwrap().extend(fee_ctx.as_object().unwrap().clone());
        let plan = ok("planSend", plan_args);
        assert_eq!(plan["fee"], 9000);

        let built = ok(
            "buildTransaction",
            json!({
                "secretHex": secret, "keyIndex": 0, "utxos": utxos,
                "selectedSlots": plan["selectedSlots"], "to": "o1e7mkgm5cm9ngrexup6wpgkzzy9qzp25fwl223epu2llkpa7ftz9sx0fcsx",
                "amount": 1_000_000, "fee": plan["fee"],
                "epochAnchorHex": "860e70453390bf815718e933aa4927167a13d098b0151391eefd722ee1add610",
                "slotHints": [9710654, 9710655], "tipHeight": 240_000,
            }),
        );
        assert_eq!(built["fee"], 9000);
        assert_eq!(built["outputCount"], 2);
        assert!(built["intentHex"].as_str().unwrap().starts_with("a3"));
    }

    #[test]
    fn app_wallet_fee_address_is_valid() {
        // Must match app/src/lib/walletFee.ts WALLET_FEE_ADDRESS.
        let v = ok("validateAddress", json!({ "address": "o155fsn6m5au9ardteuw0qc77agzzp6a99c8j5k60qumdwus5ajwesf9magf" }));
        assert_eq!(v["valid"], true, "{v}");
        assert_eq!(v["address"], "o155fsn6m5au9ardteuw0qc77agzzp6a99c8j5k60qumdwus5ajwesf9magf");
    }

    #[test]
    fn pictures_only_from_the_app_cache() {
        assert!(app_cache_path("file:///data/user/0/com.dpeluola.noid/cache/DocumentPicker/a.jpg").is_ok());
        assert!(app_cache_path("/data/user/0/com.dpeluola.noid/cache/noid-media/x.png").is_ok());
        for bad in ["/data/user/0/com.dpeluola.noid/files/SecureStore", "/data/user/0/x/cache/../files/a", "cache/a.jpg", "/etc/passwd"] {
            assert!(app_cache_path(bad).is_err(), "{bad}");
        }
        let out: Value = serde_json::from_str(&call("photoKey", r#"{"path":"/etc/hostname"}"#)).unwrap();
        assert!(out["error"]["message"].as_str().unwrap().contains("own cache"));
        // New collection and NFT pictures: read and written in the cache only.
        for args in [
            r#"{"kind":"nft","name":"A","imagePath":"/etc/hostname","pngOut":"/data/user/0/x/cache/p.png"}"#,
            r#"{"kind":"nft","name":"A","imagePath":"/data/user/0/x/cache/a.jpg","pngOut":"/data/user/0/x/files/SecureStore/p.png"}"#,
        ] {
            let out: Value = serde_json::from_str(&call("prepareAssetMedia", args)).unwrap();
            assert!(out["error"]["message"].as_str().unwrap().contains("own cache"), "{out}");
        }
    }

    #[test]
    fn errors_are_structured() {
        let out: Value = serde_json::from_str(&call("inspectSecret", r#"{"secretHex":"nope"}"#)).unwrap();
        assert!(out["error"]["message"].as_str().unwrap().contains("64 hexadecimal"));
        let out: Value = serde_json::from_str(&call("nope", "")).unwrap();
        assert!(out["error"].is_object());
    }
}

#[cfg(test)]
mod slot_proof_api {
    use super::*;

    fn proof_at(height: u64, block_hash: &str) -> Value {
        json!({ "height": height, "block_hash": block_hash, "state_root": "00".repeat(32), "log_slots": 24,
                "slots": [{ "slot_index": 1, "value": 5, "creation_id": "7", "owner": "o1wrznmh6td3mgg9mu0a3kkxxn2lnfu827uykrnpaa90mex8su9zcs5sjxrk", "empty": false }],
                "siblings": [] })
    }

    /// Same shape as the core's JSON answer: {"ok": ...} or {"error": ...}.
    fn status(t: &crate::chain::Tracker, proof: Value) -> Value {
        let p: crate::slot_proof::SlotProof = serde_json::from_value(proof).unwrap();
        match verify_slot_proof_on(t, &p, &[1]) {
            Ok(v) => json!({ "ok": v }),
            Err(e) => json!({ "error": { "code": e.code } }),
        }
    }

    #[test]
    fn verify_slot_proof_gives_no_verdict_off_the_phones_chain_and_refuses_lies_on_it() {
        let (mut t, target) = crate::chain::tests::test_world();
        for _ in 0..12 {
            crate::chain::tests::push(&mut t, 30, target);
        }
        let tip = t.tip().height;
        // Ahead of the phone: not a block it holds yet.
        let out = status(&t, proof_at(tip + 1, &"ab".repeat(32)));
        assert_eq!(out["ok"]["status"], "unknown_block", "{out}");
        // Behind the tip by more than MAX_PROOF_LAG: says nothing about now.
        let old = tip - crate::slot_proof::MAX_PROOF_LAG - 1;
        let old_id = hex::encode(t.header_at(old).unwrap().1);
        assert_eq!(status(&t, proof_at(old, &old_id))["ok"]["status"], "stale");
        // A competing block at a height the phone holds: no verdict, no alarm.
        let out = status(&t, proof_at(tip, &"ab".repeat(32)));
        assert_eq!(out["ok"]["status"], "other_block", "{out}");
        // The phone's own block, with made-up contents: refused.
        let id = hex::encode(t.tip_id());
        assert_eq!(status(&t, proof_at(tip, &id))["error"]["code"], "proof_invalid");
        let near = tip - crate::slot_proof::MAX_PROOF_LAG;
        assert_eq!(status(&t, proof_at(near, &hex::encode(t.header_at(near).unwrap().1)))["error"]["code"], "proof_invalid");
    }
}

#[cfg(test)]
mod slot_proof_api_entry {
    use super::*;

    #[test]
    fn the_core_entry_reads_the_phones_stored_chain() {
        let t = crate::chain::Tracker::new();
        let proof = json!({ "height": t.tip().height + 1, "block_hash": "ab".repeat(32), "state_root": "00".repeat(32), "log_slots": 24, "slots": [], "siblings": [] });
        let out: Value = serde_json::from_str(&call("verifySlotProof", &json!({ "state": t.state(), "proof": proof, "indices": [1] }).to_string())).unwrap();
        assert_eq!(out["ok"]["status"], "unknown_block", "{out}");
        // A proof that can't even be read is the server's: proof_invalid.
        let out: Value = serde_json::from_str(&call("verifySlotProof", &json!({ "state": t.state(), "proof": { "height": "x" }, "indices": [1] }).to_string())).unwrap();
        assert_eq!(out["error"]["code"], "proof_invalid", "{out}");
        // The phone's own unusable chain state is not blamed on the server.
        let mut bad = serde_json::to_value(t.state()).unwrap();
        bad["checkpoint"] = json!(1);
        let out: Value = serde_json::from_str(&call("verifySlotProof", &json!({ "state": bad, "proof": proof, "indices": [1] }).to_string())).unwrap();
        assert_eq!(out["error"]["code"], "bad_state", "{out}");
    }
}
