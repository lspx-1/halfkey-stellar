# Halfkey for Stellar

Swap shielded ZEC for XLM or USDC on Stellar, and back, without a custodian or a bridge token.

**Live on both test networks: https://halfkey-stellar.lspx.org**

- The ZEC moves from one shielded note to another. The Zcash chain shows no amount, no sender and no receiver.
- The XLM or USDC sits in a small Soroban contract that nobody owns or can change: [`CDHEFWXYGG4FHQ5SW7QCRGGKLYRFM5HRYHNQYER3LOTP4FXFKVJSCGXH`](https://stellar.expert/explorer/testnet/contract/CDHEFWXYGG4FHQ5SW7QCRGGKLYRFM5HRYHNQYER3LOTP4FXFKVJSCGXH).
- Someone who sells ZEC needs no XLM, not even for fees. A new address that does not exist on the ledger yet can receive the payout.
- One switch sends all requests of the page through the Nym mixnet, so the IP address stays hidden too.
- You need no Zcash wallet to try it. The page holds a throwaway one and the desk gives it free test ZEC.

This is a hackathon project. Neither the contract nor the cryptography has been audited.

## The problem

Shielded ZEC cannot reach Stellar without giving something up. An exchange wants an account. A bridge or an intent service takes custody for a while, and most of them pay in or out through a transparent address, which undoes the shielding. Hash locks, the usual tool for atomic swaps, do not exist in the shielded pools, because these have no scripts.

## How it works

A shielded Zcash address belongs to a spending key. Halfkey splits that key.

1. The ZEC seller picks a secret `a`, the buyer picks `b`. Both share the viewing part, so both can see the shared address. Only `a + b` can spend from it.
2. Each side proves that the same secret stands behind a point on Pallas (Zcash) and a point on secp256k1 (Stellar contract).
3. The buyer locks XLM or USDC in the contract with both secp256k1 points.
4. The seller checks the lock and sends ZEC to the shared address.
5. The buyer sees the ZEC and marks the swap ready. The seller claims the money, and the contract only pays for `a`. Now `a` is public, and the buyer holds the whole key.
6. If the swap stops, the buyer's refund only works with `b`. Then the seller holds the whole key and takes the ZEC back.

So the ZEC always follows the money on Stellar.

```
 seller (a)                     Stellar                        buyer (b)
     |<------- points and proofs, exchanged off chain -------------->|
     |                         open(XLM, A, B) <---------------------|
     |--- ZEC to key a+b (shielded) -------------------------------->|
     |                         set_ready() <-------------------------|
     |--- claim(a) ----------> pays the seller, publishes a -------->|
     |                                         ZEC moves with a+b <--|
```

### Deadlines

| Time | Who can act |
|---|---|
| Before `readyBy`, not ready | Buyer can refund |
| Ready, or after `readyBy` | Seller can claim |
| After `refundAfter` | Only the buyer can refund |

The windows never overlap. A test walks through every boundary.

### One curve multiplication without a curve multiplication

Soroban offers no call for "secret times generator" on secp256k1, and doing it in WebAssembly is slow and large. The contract lets the host function `secp256k1_recover` do it. Recovering a key from the message hash 0, `r = G.x` and `s = secret * G.x mod n` returns exactly `secret * G`. The contract only computes one product modulo `n` itself, and the whole program stays below 10 KB. Tests compare the result with a plain multiplication for 400 random secrets.

### The claim costs the seller nothing

A new account cannot pay a fee. So the desk creates a one-off account with 1.8 XLM and adds a key from the user's browser as a signer. The browser signs the claim with that key, and the contract always pays to the address in the terms, no matter who sends the claim. Later the desk closes the account and gets the rest back. If the desk removes the account to block a claim, any other wallet can send it.

### What you have to trust

- **Not the desk.** The other side in the demo is a small service. The browser creates the user's secret, checks the proof, the terms and the lock on every configured Stellar node, scans Zcash itself, and signs the claim itself.
- **You must come back in time.** A seller who has paid the ZEC has to claim before `refundAfter` (3 hours in the demo). Otherwise the buyer can refund. The page claims on its own while it is open.
- **Records get archived.** Stellar moves old entries to an archive after about 30 days without use. A swap is long over by then, and anyone can restore an entry.
- **If nobody acts, the money waits.** A side that disappears for good before revealing its secret can leave the ZEC stuck. The buyer's locked money is what makes this expensive.
- **The page itself.** As with any web wallet, a changed page could steal a secret. Run it locally if that matters to you.

### What others can see

| | Zcash | Stellar |
|---|---|---|
| Amount | hidden | visible, in XLM or USDC |
| Parties | hidden | funder and payout address |
| Link between the chains | none stored | none stored |

The other side of the swap knows both amounts and can watch the shared address, but not where the ZEC goes afterwards. Timing can still give hints to someone who watches both chains.

With "Hide my IP address" on, every request of the page goes through the Nym mixnet: the desk API, the Zcash blocks and the Stellar nodes. If the mixnet fails, requests fail. They never fall back. Every visit uses a new Nym identity and entry node. Three things stay direct: loading the page itself, setting up the Nym connection, and the connections that a wallet makes on its own.

## Evidence

All on the test networks, all run through the web page in a scripted browser. Both sides of these swaps belonged to us. The Stellar wallet in these runs was a stand-in that signs with a test key; a real wallet extension has not been tested yet.

| Swap | Step | Transaction |
|---|---|---|
| ZEC to XLM through the mixnet, paid with the test wallet in the page | ZEC to the shared address | [`499c5dca…e37073`](https://testnet.zecblock.com/tx/499c5dca3d27450fef72099dcc6bd5cb0ab127e9aca459b24e2b3b6396e37073) |
|  | XLM claimed to a new account | [`770c810a…e40920`](https://stellar.expert/explorer/testnet/tx/770c810a4a23f0c783ca1e0091ccbc468c197b2dbc76ad7f4221d00330e40920) |
| ZEC to USDC | ZEC to the shared address | [`d2f6eb30…218cb0`](https://testnet.zecblock.com/tx/d2f6eb301ba5c5b304eecc7df2e8a518b61950074742ecec0a57145969218cb0) |
|  | USDC claimed | [`1d092bf0…8d80ed`](https://stellar.expert/explorer/testnet/tx/1d092bf06683c466ff12e72db6fb2650247f0ae6e93c56a3ecd069e2438d80ed) |
| XLM to ZEC | XLM locked by the user | [`785d3db5…a53bcb`](https://stellar.expert/explorer/testnet/tx/785d3db5499e7b3bc2004cf203095ab84b1dcfdd57145efaa5f9341cd4a53bcb) |
|  | ZEC taken by the user | [`31e89ad4…9bf05e`](https://testnet.zecblock.com/tx/31e89ad4abd1c690636d23ea6ae2238f8aba0382a594d82d9afc054b5d9bf05e) |
| Called off | XLM back, other secret revealed | [`c9be78e4…70f72a`](https://stellar.expert/explorer/testnet/tx/c9be78e4b7c37c7e3ba664211da77ce67ff9e7c685ca54e5c640f5b86070f72a) |
|  | ZEC back with its owner | [`343e2b17…fe8dcf`](https://testnet.zecblock.com/tx/343e2b17b963f9ba0476b9ec399f46e680b5e24ba92fa3a3f91767194afe8dcf) |

The contract has 8 tests, among them every deadline boundary, failed payments, wrong secrets and the comparison of the curve trick with a plain multiplication.

## Try it

**Sell ZEC, no wallet needed:** open https://halfkey-stellar.lspx.org, enter any Stellar address and press *Start swap*. Then choose *Pay with free test ZEC*. It takes three to five minutes, mostly Zcash confirmations.

**Buy ZEC:** choose *Buy ZEC*, press *Use a free test wallet in this page* and lock the XLM with a wallet that is set to the test network. [Friendbot](https://lab.stellar.org/account/fund) fills it. The page uses [Stellar Wallets Kit](https://github.com/Creit-Tech/Stellar-Wallets-Kit) and offers Varial (formerly Freighter), xBull, LOBSTR, Albedo, Hana and Rabet.

## Run it yourself

You need Rust, Node 22 and, for the contract, [stellar-cli](https://github.com/stellar/stellar-cli) 30.

```sh
cd contract && cargo test && stellar contract build   # contract
cd ../core && cargo build --release && cargo test --release   # keys, proofs, Zcash
cd ../server && npm install
cd ../web && npm install && npm run build             # page
cd ../server && DATA_DIR=./data HALFKEY=../core/target/release/halfkey npm start
```

Then open http://localhost:8787. On first start the desk creates its own wallets in `DATA_DIR`. `/api/config` shows both addresses. Send them XLM and shielded ZEC and swaps open. `server/contract.json` holds the network and the contract address, `server/make-contract.mjs` writes it after a deployment of your own.

The WebAssembly build is already in `web/pkg`. To rebuild it you need clang and wasm-bindgen 0.2.130:

```sh
cd core && cargo build --release --lib --no-default-features --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir ../web/pkg target/wasm32-unknown-unknown/release/halfkey.wasm
```

## Use it in your own app

- **A wallet or exchange front end** can speak to any desk through the API in `server/server.mjs`: `POST /api/swaps` returns the counterparty's proof and terms, the rest happens on chain.
- **Any Stellar asset** works in the contract, because it only calls the standard token interface. The demo offers XLM and USDC.
- `server/stellar.mjs` is one small file that the desk and the browser share: terms, simulation, sending through several nodes and the one-off account.

## Layout

| Folder | Content |
|---|---|
| `contract` | Soroban contract and tests |
| `core` | Rust: key splitting, proof across both curves, Zcash scanning and spending, WebAssembly interface |
| `web` | The page |
| `server` | The desk that takes the other side |

## Where it comes from

The Zcash core and the page layout were written on 21 and 22 December 2026 for [Halfkey on BNB Chain](https://halfkey.lspx.org), entered in another hackathon. New for Stellar: the contract, the Stellar module, the fee-free claim, USDC, the wallet connection, the test wallet in the page and the move to the test networks.

## Next

An independent review of the proof and the contract, mainnet, several desks that compete on price, and larger limits after that.

MIT licensed.
