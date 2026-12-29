# Security review brief: NOID wallet (main branch, 1.4.0 released Dec 29, 2026)

NOID is an Android wallet for Parano1d. Keys stay on the phone; the phone
builds and proves every transaction itself (the official GKR authorization
proof) and a small server relays it to a Parano1d node. Releases are at
https://noidusa.com (APK signed with one upload key, fingerprint in
`site/.well-known/assetlinks.json`). This brief describes the main branch;
the latest release may not include the newest changes (see the version in
`app/app.json`).

Thank you for looking. The most useful review is of the Rust core (section 1)
and of the questions in "For the Parano1d developers" below. NOID is made by
Primal (https://x.com/Solid_Primal) and David Peluola
(https://x.com/0xdavee_), who wrote the code. Please report findings
privately (see SECURITY.md), not in public channels.

## Layout

```
core/      Rust wallet core, built for Android (arm64) and called from the app
app/       Expo / React Native app (TypeScript)
backend/   Fastify server: proxies the node's RPC, indexes history, price/FX
site/      Static pages for gift (/g) and payment (/pay) links
```

Official crates are pinned to the Parano1d v2.1.0 release, rev
`848209d5db75137483cb41a94b310ad11463473f` (`core/Cargo.toml`, `Cargo.lock`). Code adapted
from them is marked in `core/src` with the original file it comes from.

## Run the tests

```sh
cd core && cargo test --release      # addresses match the official crates, Photo Key,
                                     # built intents pass validate_paged_spend and
                                     # verify_paged_spend_authorization
cd app && npm ci && npm test && npx tsc --noEmit
cd backend && npm ci && npm test
```

## 1. Rust core (highest priority)

- `core/src/keys.rs`: master secret, spend secrets and addresses
  (port of the official derivation), gift-card secrets (`derive_gift_secret`:
  NOID's own, BLAKE3 `derive_key` over master secret + gift number, so a
  restored wallet can find its unclaimed gifts), Photo Key (image -> secret, pinned image crates so
  pixels decode exactly like noid_gui), address parsing.
- `core/src/tx.rs`:
  - `plan_send`: official coin selection and Auto fee, plus the **NOID
    wallet fee**: an extra output (0.25%, min 0.005, max 0.5 NOID) to a fixed
    address. Recipient + wallet fee + change is 3 outputs, so the third goes
    on a second page (`page_count = max(ceil(inputs/8), ceil(outputs/2))`).
  - `plan_sweep` (gift claims and take-backs: all coins to one output, dust
    skipped, at most 504 inputs), `plan_consolidation`.
  - `build_and_prove`: pages, bitmaps, `prove_paged_spend_authorization`,
    then `validate_paged_spend` on the result before it leaves the core.
- `core/src/fees.rs`: port of the consensus minimum fee.
- `core/src/api.rs`: JSON boundary to the app. Secrets arrive as hex in
  `Zeroizing` strings and leave the core only when a wallet is made
  (`generateSecret`, `photoKey`) and for gift links (`giftKey`).
- `core/src/android.rs`: JNI entry point.

## 2. Secrets on the phone

- `app/src/lib/storage.ts`: secret in Android Keystore-backed SecureStore,
  excluded from backups (`configureAndroidBackup`).
- Unlock and confirmation: `app/src/state/wallet.tsx` (`authenticate`: strong
  biometrics or device PIN; weak biometrics on Android 10 and older, where
  the strong class isn't offered), relock after 60 s in the background, with
  the screen hidden from screen readers while the lock cover is up.
- Screens that show secrets block screenshots: `backup.tsx`, `gift/[index].tsx`.
- Gift links carry the gift secret after `#` (`app/src/lib/links.ts`,
  `site/assets/gift.js`), which browsers never send to a server. Anyone with
  the link can claim the gift; that is the design.

## 3. Sending safely with an untrusted server

The server is not trusted with funds. It can lie about balances, history and
fees, or withhold transactions; it can't spend. Defences in
`app/src/lib/send.ts`:

- Every built transaction is saved before it is submitted. If the answer is
  lost, the same intent is re-sent, never a new one (no double payment).
- A refused payment's coins must be reused by the next payment for at least
  12 h, and longer while the chain height says the refused transaction could
  still be mined (saved on disk; server heights can only extend it), so a
  server that secretly relays a "refused" payment can't make two confirm
  (`checkRefusals`). The next plan is steered to start from a refused coin
  (`steerToRefused`). A coin is compared by slot and creation ID together
  (1.3.1): a spent coin's slot can later hold a new coin, but every coin gets
  a fresh creation ID and a spend is bound to the exact one (noid_chain
  `state.rs`), so a coin paid into the slot of a refused one never counts as
  it. Records spent by collections, mints and burns are compared the same
  way (a token or NFT send always spends NOID coins as well). From 1.3.2:
  - A refused coin is also compared by value where the refusal knows it
    (plain payments). The value is the server's word, and a coin listed with
    another value is not the coin the phone signed for.
  - A refusal is never forgotten or set aside because the server accepted a
    later payment sharing a coin; it stays guarded until it lapses. Before, a
    server could accept a payment it knew could never be mined, call it dead
    later, and be left with two valid payments sharing no coin.
  - A new transaction that doesn't reuse a coin of a live refusal is judged
    by why (`checkRefusals`), after it was built and before it is saved or
    sent:
    - A coin of the refused one is held by another saved transaction that
      has not settled: one to the same address waits (so does any
      transaction that pays nobody, after a refused one that paid nobody);
      others go ahead.
    - A coin of it was spent by a transaction of this phone the server
      called confirmed, and no coin is unexplained: allowed.
    - All its coins are still there: refused. A plain payment's plan is
      steered to one of them first (`steerToRefused`, which can only leave
      larger coins out, so some amounts fail until the coins are combined);
      token, NFT and action plans come from the server and are only judged.
    - A coin is gone and nothing this phone sent explains it: when the
      refused one was a payment to the same address, the new one is not
      sent until the refusal lapses; anything else needs the phone lock and
      an explicit choice (`RefusedOverride`), and the refusal is kept, only
      marked. Activity is the server's word and is no longer offered as a
      way to settle it.
  - The refusal is written down before the dead record is discarded.
  - Refusals saved by 1.3.1 don't say whom they paid. They wait like a
    same-address one while their coin is held, and count for any address in
    the reminder below; with an unexplained missing coin they can be
    overridden for any address, as in 1.3.1.
  Known gaps: the guard covers 12 h or the server's reported height (capped
  at 7 days, so a server naming an absurd height can't make it permanent),
  so if blocks slowed to over ~2.5 min on average a hidden refused payment
  could still confirm after it lapses. A failed file write is not retried: a
  refusal or journal change then lives in memory only and is lost when the
  app restarts.
- "Confirmed" is the server's word too. From 1.3.2 the phone keeps its own
  journal of payments the server called confirmed, for as long as they could
  still be mined (`app/src/lib/sentJournal.ts`, same lifetime rule,
  `txLife.ts`):
  - If one of its coins is listed again as the same coin on two refreshes
    at least 5 minutes apart (and on every refresh between), it becomes a
    refusal; a replaced block shows the coin for a moment on an honest
    chain. If the coin is gone again and the server lists the payment once
    more, the journal guards it again and that refusal is withdrawn, in
    that order on disk.
  - Home and Activity show every journal payment that the history they
    have loaded lacks, and say so when the server no longer backs it.
  - A second payment to the same address (or the same collection, mint or
    burn) is not sent when the server's own answers no longer back its
    "confirmed": a history that reaches the payment's block leaves it out,
    or `/v1/tx` no longer calls it confirmed (either one counts at once if
    the history had listed it before, otherwise from 10 minutes after the
    server said "confirmed"), or nothing has backed it at all for those 10
    minutes. A payment further down than the newest history page (a busy
    wallet), or any while the history can't be loaded, is asked about with
    `/v1/tx`: up to five per refresh, each at most every 5 minutes once
    the server has answered.
  - A payment shown as sent that turns out dead stays in Activity as failed.
- Before a payment, a token or NFT send, a collection, a mint or a burn is
  saved or sent, the phone lists what it already signed for the same address
  (or, for the last three, the same action: `actionKey`, which is any new
  collection, the same NFTs into the same collection, or a burn of the same
  token) that could still be
  mined: pending, called confirmed, or refused with its money gone
  (`repeatReasons`). The review shows them and the send needs a tick;
  without it the send is refused in `send.ts`, `nativeSend.ts` and
  `nativeActions.ts`, not only in the screen. This is the remaining limit:
  a server that fakes "confirmed" or "accepted" consistently, for the
  payment itself or for another payment that reused the coin of a refused
  one, looks exactly like an honest one. The phone then warns and asks, but
  can't prove either way without slot proofs. Gift cards are outside this:
  each attempt funds a new gift address, so a refused funding that the
  server kept and a second one can both be mined; both gifts stay in the
  gift list and can be taken back.
- Server answers are checked before use (whole, non-negative amounts; a coin
  list that adds up to the balance) and the server's own error text is never
  shown; the app shows its own (`app/src/lib/api.ts`).
- Amounts typed in a currency use the server's price only while it is fresh
  and within 50% of an anchor price kept on the phone, which follows the
  market at most once a day; a far-off price must hold for 24 h first
  (`app/src/lib/priceGuard.ts`). A server could still walk the price down by
  half a day. From 1.3.2 the first anchor for a currency is set only when the
  server's NOID price in US dollars is within 1.5 times (either way) of the
  one the phone fetches itself from a public price site (CoinGecko, or CoinPaprika as a backup: `app/src/lib/directPrice.ts`), and the currency's exchange
  rate is within two times of a rough rate built into the app (`fxBounds.ts`, refreshed
  each release); until then amounts can't be typed in that currency. Whether
  a price is the phone's own is decided in the app, never by the price's
  `source` text. Exchange rates still come only from the server, so the
  first value can be off by up to 1.5 times on the dollar price and 2 times
  on the rate, 3 times together. If neither price site has a recent NOID quote or
  can be reached, amounts can't be typed in a new currency. Anchors are kept when a wallet is removed. An anchor follows the market only while its currency is in use; one older than two days is cross-checked again like a first value (falling back to the old rules when the phone can't get its own price), so a currency picked again after a big move isn't stuck. A value more than 50% off a recent anchor (a real big move) is also believed at once when the phone's own price agrees. Every cross-checked anchor is set at the value the phone's own price gives, not the server's, so the cross-check's leeway can't be stacked on the 50% band later. The review screen
  always shows the NOID amount and warns when a payment is half the balance
  or more.
- Release builds talk to servers over https only.
- Fee sanity cap (`feeLooksWrong`); a fee that changes after review is never
  paid silently (`FeeChanged`).
- The wallet fee address and rates are constants in the signed app
  (`app/src/lib/walletFee.ts`), never taken from the server.
- Address-poisoning warnings: first-time and look-alike addresses
  (`app/src/lib/safety.ts`). An address counts as paid once its payment
  reached the network, also when that happened in the background after a
  lost reply (1.3.2). Adding or removing a contact on the Contacts screen
  takes the phone lock (naming the address just paid, on the "sent" screen,
  does not), and a contact this phone has never paid still gets the
  first-time warning in both send flows (1.3.2).

## 4. Backend

- `backend/src/rpc.ts`, `server.ts`: only read methods plus submit are
  exposed; the node's RPC port is reachable only by the node and API users
  (`backend/deploy/nftables-noid-rpc.nft`, `noid-rpc-firewall.service`).
- `indexer.ts`: history from retained block bodies.
- Rate limits per IP; behind Caddy (`backend/deploy/Caddyfile`).

## Parano1d v2.1 (activation at block 279,370)

From that block, wallet proofs must use the V4 authorization construction.
`core/src/tx.rs` (`authorization_version`) proves V3 while tip + 1 is below the
activation height and V4 from then on, matching the official wallet's
`owner_authorization_version(candidate_height)`. A V3 transaction still in the
mempool at activation is dropped by the node; NOID's pending logic treats the
refusal as definite and frees its coins. Native-finance transactions (tokens,
DEX, NFTs) show in history as contract activity; their commitment-owned slots
are not anyone's plain NOID.

## Tokens and NFTs: showing what the wallet holds

NOID shows the Parano1d v2.1 tokens and NFTs held by the wallet's address.
Sending them is covered in "Token and NFT sends (1.2)", and creating
collections, minting and burning in "NFT collections, minting and token burns
(1.3)". NOID does not trade them.

- `backend/src/assets.ts` pages through the node's `getNativeHoldings` and
  `getNativeMarket` (read-only, added to the allow list in `rpc.ts`) and
  fetches public metadata and pictures from the media service
  (`MEDIA_ORIGIN`, default the official `https://tradedata.parano1d.org/`),
  so phones never contact a third party.
- `core/src/assets.rs` decodes every record with the official `noid_tx` types
  and applies the official wallet's checks (`noid_gui/src/assets/live.rs`,
  `catalog.rs`): root, kind and timelock match the opening, the record is
  owned by this address, and it is bound to its State slot. Names, tickers and
  pictures must hash to the commitment in State (`media.rs`: the same domain,
  canonical JSON and limits), and a picture must be the committed PNG size.
- Limit: like the NOID balance, the records come from the server, and the
  phone cannot yet prove they are in the chain's State. The checks catch
  garbled, foreign or mismatched data, and a media service that serves the
  wrong file, but a deliberately dishonest wallet server could still show
  tokens that are not there, leave some out, or present a made-up
  definition (and so a different name) for a token. Showing holdings sends
  and signs nothing. State proofs come with verified headers.
- Tickers are not unique; the token screen says so and shows the token ID.

## Chain check on the phone (1.2, phase 1)

The phone verifies the server's chain of block headers itself.

- `core/src/headers.rs` is a port of the official header rules
  (`noid_chain`: wire format, block id, Poseidon2b proof of work, the v2
  ASERT target, median time past, future drift, `log_slots` expansion).
  `tools/headers-check` runs it side by side with `noid_chain` on random
  inputs, mined chains and real mainnet headers.
- `core/src/chain.rs` follows the chain from a built-in checkpoint (36 real
  headers ending at block 274,821, `checkpoint.hex`), keeps the last 54
  headers, takes a branch from up to 18 blocks back only when it carries more
  work, caps a batch at 4,096 headers, and refuses a chain whose total work
  since the checkpoint falls below 1/16 of the network rate measured there.
  Every header is checked against the phone's clock.
- ASERT lets difficulty fall fast after late timestamps, and mainnet does
  it: after a 994 s gap at block 279,458 (Nov 4, 2026) the next block was
  41x easier and dozens of cheap blocks followed. An earlier design refused
  any block easing more than 4x and any 19-block stretch below 1/8 of the
  checkpoint rate; both refused this real stretch (found in the first phone
  test). Cheap blocks are now accepted when they pass consensus, and a block
  only counts as checked (`Tracker::checked_height`) once it is 8 deep and
  at least 120 s of checkpoint-rate work (four blocks' worth, about
  2^46.3 hashes) is built on top of it. A server can append cheap blocks
  and move the phone's tip, but it cannot get a block counted without that
  work. The app shows both heights. Blocks that counted keep counting after
  they are trimmed (`checked_floor`, stored with the state).
- Known limits of phase 1: a server holding back blocks from a phone that
  was away for over an hour can stamp one real block late and append a
  cheap branch over 18 blocks long, after which the phone refuses the honest
  chain as too deep. Nothing on that branch counts as checked; the screen
  shows the problem and offers "Start over from the checkpoint". The 120 s
  bar is fixed at the checkpoint rate, so a patient attacker withholding the
  real chain can mine past it privately (about 4 h at 1% of the network);
  what that buys is limited, since a server can already name a real block
  for a fake payment. Slot proofs (phase 2) are the real fix for both.
- `backend/src/headers.ts` pages raw headers; `app/src/lib/chainSync.ts`
  drives the sync; `app/src/app/chain.tsx` shows the result.
- What it proves: the server's headers form a valid proof-of-work chain
  from the checkpoint, and every block counted as checked has real work on
  top of it. What it does not prove: that a payment, balance or
  token is inside those blocks. The app's copy says so. A payment's "block
  id matches" line only means the server named a real block; proving the
  payment itself needs a slot proof from the node (asked for in Parano1d
  issue #67).
- Review questions: is the work floor sound (a real network losing more than
  15/16 of its mining would be refused; is 1/16 the right margin)? Is 120 s
  of checkpoint-rate work on top enough before a block id counts? Is the
  checkpoint trust equivalent to the app's own trust (it is shipped in the
  same signed APK)? Anything in the reorg handling a server could abuse?

## Token and NFT sends (1.2)

- `backend/src/native.ts`: `POST /v1/native/prepare` asks the node's
  stateless planner (`paranoid_prepareNativeIntent`, read-only, owner RPC
  on loopback) for a plain `transfer_token` or `transfer_nft` only. The
  request is built from checked fields; 2 plans at a time, 5 a minute per
  client. `/v1/submit` accepts payments (0xa3) and `NOIDNT21` intents only.
- `core/src/native_send.rs`: decodes the plan with official `noid_tx`,
  runs `NativeIntent::checked`, and refuses unless: the phone's address
  signs; the operation, asset or NFT and recipient are the requested ones;
  inputs are this address's NOID and the chosen token or NFT only; outputs
  are exactly one unlocked record to the recipient (exact units), at most
  one token change record and one NOID change output back here; the fee is
  within the payment cap. It then adds the 0.005 NOID wallet fee as one
  plain output (fee raised by one output's worth, never below the relay
  floor), re-runs the official check, proves with
  `prove_native_asset_authorization` (V4) and verifies. The native chain id
  is checked against `noid_chain` by `tools/headers-check`.
- `app/src/lib/nativeSend.ts`: the payment safety rules (saved before
  sending, identical re-sends, refusals remembered by NOID coins, no silent
  fee change); a plan built on a block the phone's chain check knows
  differently is refused.
- Review questions: anything a consensus-valid plan could still do that
  the review does not show? Is editing the planner's pages (change, fee,
  appended output) always admissible?

## Token values and received tokens (1.2.1)

- Token value (`core/src/assets.rs`, `check_token` with `units`): what
  selling the wallet's sellable units (not locked, not pending) into the
  token's market now would pay, before network and request fees, from the
  official `quote_curve_exact_input` / `quote_exact_input` on the record's
  idle view. Pools whose liquidity isn't all locked get no value, since
  their owner can withdraw the NOID. Unlike units x price it can't exceed
  the locked NOID in the market, so a creator's high starting price doesn't
  make an airdropped token look valuable. Each wallet's value assumes it
  sells alone. Like balances, the market record comes from the server and
  is not proven yet.
- Received tokens and NFTs: the indexer stores `token_in` / `nft_in` rows
  (no NOID, amount 0) for recipients of plain transfers. History serves
  them only with `?native=1`, since older apps refuse a page holding a kind
  they don't know. At most 8 recipients per transfer get a row and a
  notification. The app shows names and tickers from its own checked
  metadata only, never one that could pass for NOID; NFT names are always
  marked as NFTs, and the amount is masked when the balance is hidden.
  Only transfers indexed after the server update have rows (no backfill).

## NFT collections, minting and token burns (1.3)

- Planner: `POST /v1/native/prepare` also asks the node's stateless planner
  for `create_collection`, `mint_nft` / `mint_nfts` (at most 20 NFTs) and
  `burn_token` plans, built from checked fields only (`backend/src/native.ts`).
- `core/src/native_actions.rs` decodes the plan with official `noid_tx`, runs
  `NativeIntent::checked` (through the shared `decode_plan` in
  `native_send.rs`) and refuses unless:
  - plain NOID inputs are this address's, and the only plain output is at
    most one NOID change back here;
  - collection: no record inputs, exactly one new collection record created
    by this address with the requested size, zero issued and the requested
    metadata hash;
  - mint: exactly one input record, a collection this address created (the
    requested one); outputs are that collection record with only
    `issued_items` advanced by the minted count, and one NFT per requested
    metadata hash with the next serials, owned by this address, unlocked;
    the official transition reports the same NFT count;
  - burn (`RedeemToken`, the official redemption): only this address's
    spendable balances of the requested token and its one reserve record;
    outputs are the reserve with exactly the burned units and the paid NOID
    removed (other fields unchanged), at most one unlocked token change back
    here; the official transition's redeemed units equal the request, and
    the review shows the NOID backing paid back.
- The wallet fee is one plain output (0.05 NOID per collection, 0.01 per
  NFT, 0.005 per burn), added by the same `add_wallet_fee` as token sends:
  the extra network fee and the fee come from the NOID change, the official
  check runs again, and only then the official V4 proof. Checked on real
  mainnet planner plans (collection, single and batch mint, burn).
- Names and pictures: on chain a collection or NFT commits to a metadata
  hash. `core/src/media.rs` builds the manifest and PNG exactly like the
  official wallet (same pinned `image` crate, same limits and hash domains).
  The public media service (`tradedata.parano1d.org`) only stores details
  with a receipt of a confirmed transaction that created them, and the node
  serves no receipts to clients and full blocks for about 42 blocks. So once
  the network has the transaction (or may have it, after a lost reply), the
  phone hands the server its intent and the details
  (`app/src/lib/publishQueue.ts`, retried for 40 minutes). The server queues
  an item only if its node has the transaction (mempool or chain) and
  `tools/receipt` in check mode confirms the intent is exactly that
  transaction and creates exactly that item, so junk can't be queued for
  someone else's transaction. After two confirmations it fetches the block
  and builds the receipt (noid_chain's own builder logic: canonical pages and
  Merkle path from the block, openings from the phone's intent, whose pages
  must equal the block's; the official 128 KiB receipt limit), checks it with
  `noid_chain`'s receipt checks and its node's `verifyReceipt`, and publishes
  only the items the receipt binds (`backend/src/publish.ts`). The media
  service and every wallet check everything again. Bounded: 500 active
  transactions, 20 items each, 300 MB of queued pictures, details and intents
  in all; intents and pictures deleted when a job ends; permanent refusals by
  the media service are not retried; publishing gives up after 6 hours.
- Refusals: a burn whose payout covers the fees can spend no NOID. Its token
  records (the reserve) are remembered with a refusal, so a retry after a
  refused burn must spend the same reserve record: only one of the two can
  ever confirm (`app/src/lib/send.ts`).
- Review questions: anything a consensus-valid collection, mint or burn plan
  could still do that the review does not show? Is building native receipts
  from the client's intent (as the official web wallet's receipt endpoint
  appears to) the intended route for third-party wallets?

## Several wallets and epoch changes (1.4.0)

- Up to 5 wallets on one phone; a wallet is one address (`app/src/lib/wallets.ts`,
  `app/src/state/wallet.tsx`). A wallet either has a secret of its own or is the
  next address number of a secret already on the phone. Every secret has its own
  SecureStore entry and is deleted only when no wallet uses it any more.
- The wallet list is kept in SecureStore with a second copy and is read strictly:
  a damaged list is refused whole, and the copy, or the single wallet of an older
  NOID, is used instead. A phone that has a secret but no readable list rebuilds
  the first wallet from that secret, and adding a wallet never overwrites a
  working secret. Changes to the list run one at a time.
- Pending payments and saved balances are kept per wallet, gift cards per secret,
  and the refusal memory and sent journal per address, so a payment made from one
  wallet is still guarded while another wallet is on screen. Switching wallets is
  refused while a payment is being submitted.
- Links from outside the app cannot open the screens that add a wallet.
- Privacy: the wallet server sees which addresses one phone asks about and can
  link them. The Wallets screen says so.
- Epoch changes: a payment refused twice in a row for a stale epoch anchor waits
  for the next block (up to 45 s) before its last try; if that is refused too,
  nothing is kept and the app says to try again (`app/src/lib/send.ts`). This
  covers NOID sends, gift cards, combining and claims, not token or NFT sends.

## Known limits

- Privacy: the server sees which addresses a phone asks about and its IP.
- The server reports balances, coins and history. The app checks shapes,
  sums and its own records (section 3: the journal of payments it signed),
  but cannot yet prove what the chain holds. A request's "Paid" mark comes
  from that history; from 1.3.2 it turns green only once the block the
  server names is on the chain the phone checked (and only while the server
  in use has the headers feature), and says "reported by your wallet server" either way. That still does not prove the payment is in the
  block.
- The network fee comes from server-reported load figures. Both the app and
  the core refuse a fee above the larger of the consensus minimum at full
  load and a busy relay floor of 0.1 NOID, plus 0.02 NOID: 0.12 NOID for an
  ordinary payment (`max_network_fee`, `feeLooksWrong`). A server can
  therefore make a payment cost up to about 0.12 NOID in network fees where
  about 0.01 would do; the fee is shown on review and goes to miners. The
  core refuses any wallet-fee output that differs from the built-in address
  and rule.
- "NOID received" notifications are displayed by Android with text written by
  the official backend (only it holds the Firebase credentials). Incoming
  tokens and NFTs (from 1.2) get a fixed "Token incoming" / "NFT incoming"
  text that never names the token: names and tickers are chosen by their
  creators, and a token can call itself "NOID". They are not history rows.
- Notification subscriptions are not authenticated: the phone has no plain
  signing key (Parano1d uses proofs, not signatures), so anyone who knows an
  address can subscribe to its "incoming" alerts or fill its subscription slots
  (3 new tokens per address per hour, 10 in all). No funds are at risk. An
  ownership proof is planned once the core can make one cheaply.
- The app lock is enforced by the app; the secret is stored with
  expo-secure-store (Android Keystore encryption) without per-use
  authentication. Copies of the secret passed through the JSON bridge are not
  wiped from Java/JS memory, and neither are the Rust-side copies of secrets
  the core hands back (a new secret, a Photo Key, a gift secret:
  `core/src/api.rs`).
- Photo Key refuses TIFF files with JPEG compression and checks every JPEG
  twice (fast and plain decoder) for portability.
- The NOID price can come from a public price site directly from the phone when the
  server is blocked (CoinGecko first, CoinPaprika as a backup; CoinPaprika stopped
  serving NOID in December 2026, which is why there are two), and the phone asks
  the same sites to cross-check the first
  price of a currency (section 3; at most every two minutes until that
  currency has an anchor). The price site sees the phone's IP
  address and nothing about the wallet. CoinGecko's keyless API is used; its terms ask for a
  "Powered by CoinGecko" credit (shown on the currency screen) and reserve commercial use for paid plans. Like the server's price it converts typed currency
  amounts only when fresh and passing the guard above; "≈" values hide after
  an hour.
- Android 7+ on 64-bit phones only.

## For the Parano1d developers

1. Is a paged spend with 1-8 inputs and 3 outputs (second page has no
   inputs, one output) valid and supported long term? It validates, proves
   and was mined on mainnet (block 239,558, txid
   `cd582d5ca8ce4b194a2e84e914912ca773339f37d1ba24dc5599f37d922df64f`).
2. Anything in the pinned rev that a wallet must not rely on (relay floor
   from `getMempoolStats`, `getSlotHintsSalted`, epoch anchors)?
3. Planned consensus or RPC changes that would break wallets built this way?
4. Gift secrets are full master secrets derived with BLAKE3 `derive_key`
   from the wallet's master secret and a gift number. Anything in the
   official key scheme that makes handing such a derived master secret to
   someone else unsafe?
5. The wallet assumes a built transaction can only be mined until the end of
   the epoch after the one its anchor came from (144-block epochs). It uses
   this to decide when a payment the server called "refused" can no longer
   confirm. Is that right, and could it change?
6. Is a standard planned for websites and apps to connect to a wallet and
   ask it to sign (like WalletConnect)? NOID would support it.
