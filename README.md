# Halfkey for Stellar

Swap shielded ZEC for XLM or USDC on Stellar, and back, without a custodian or a bridge token.

**Live on both test networks: https://halfkey-stellar.lspx.org**

- The ZEC moves from one shielded note to another. The Zcash chain shows no amount, no sender and no receiver.
- The XLM or USDC sits in a small Soroban contract that nobody owns or can change: [`CCVCYSWKRDTFXLLZJ4EFL5RGTAPG6FPB4KLL4BFTJUU4JHV45SWYBZF4`](https://stellar.expert/explorer/testnet/contract/CCVCYSWKRDTFXLLZJ4EFL5RGTAPG6FPB4KLL4BFTJUU4JHV45SWYBZF4).
- Someone who sells ZEC needs no XLM, not even for fees. A new address that does not exist on the ledger yet can receive the payout.
- One switch sends the requests of a swap through the Nym mixnet. Opening the page itself is still a direct connection.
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

### Rent that nobody expects

On 22 December 2026 the test network grew past its target size for stored data. Within hours, rent rose so much that a claim cost 3.15 XLM instead of 0.016, more than the one-off account held. The first version of the contract bought 30 days at every step and wrote the secret into a record that grew. Now a record keeps its size from the start and lives for the 7 days that the network requires. The side that opens the swap pays that rent, and a claim costs about 0.001 XLM, however high rent goes.

### What you have to trust

- **Not the desk.** The other side in the demo is a small service. The browser creates the user's secret, checks the proof, the terms and the lock on every configured Stellar node, scans Zcash itself, and signs the claim itself.
- **You must come back in time.** A seller who has paid the ZEC has to claim before `refundAfter` (3 hours in the demo). Otherwise the buyer can refund. The page claims on its own while it is open.
- **Records get archived.** Stellar moves an entry to an archive after about 7 days, and the contract accepts no lock longer than 3 days. A swap is over by then, and anyone can restore an entry or keep it alive with `extend`.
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
| ZEC to XLM, paid with the test wallet in the page | ZEC to the shared address | [`152a67e6…e8169a`](https://testnet.zecblock.com/tx/152a67e6eed926878487cc038f64fe7a75d0011e99cd0995e0d825ab1ce8169a) |
|  | XLM claimed to a new account | [`3112511c…5c1836`](https://stellar.expert/explorer/testnet/tx/3112511ca114e80f496d59ebe64935e1bced3b5bbeba8791c206e6f1815c1836) |
| ZEC to USDC, paid the same way | ZEC to the shared address | [`78c40c80…9a94b4`](https://testnet.zecblock.com/tx/78c40c805c013705c975fb2281ed706cdf52ad78becd3e1cafcf73da849a94b4) |
|  | USDC claimed | [`6d9e3bc6…e81897`](https://stellar.expert/explorer/testnet/tx/6d9e3bc6c8765a70fe728e2ed0ebadcc70585535eb1155a6bba9ccbe1ee81897) |
| XLM to ZEC | XLM locked by the user | [`434143e1…33de92`](https://stellar.expert/explorer/testnet/tx/434143e12e5ceb89c5be14f1bee70c48fd63d5e27f460ca75f9086294633de92) |
|  | ZEC taken by the user | [`cbe3d9a5…61ae91`](https://testnet.zecblock.com/tx/cbe3d9a5d1a0f836cb461f3460ea1fd0b65cf3839798ce42878f442f5f61ae91) |
| Called off | XLM back, other secret revealed | [`7b5d352a…c58af8`](https://stellar.expert/explorer/testnet/tx/7b5d352ab5f3c6ac772ffed995b27a417c0bf1f8096057771f1417f29cc58af8) |
|  | ZEC back with its owner | [`e4a33ef5…7af9ed`](https://testnet.zecblock.com/tx/e4a33ef528cdb9b630be99072f2d2dd7c1fb4a1e3b05cf52396049d7d07af9ed) |

Three of these ran at the same time. An earlier swap went through the mixnet, still with the previous version of the contract: [`499c5dca…e37073`](https://testnet.zecblock.com/tx/499c5dca3d27450fef72099dcc6bd5cb0ab127e9aca459b24e2b3b6396e37073) and [`770c810a…e40920`](https://stellar.expert/explorer/testnet/tx/770c810a4a23f0c783ca1e0091ccbc468c197b2dbc76ad7f4221d00330e40920).

The contract has 9 tests, among them every deadline boundary, failed payments, wrong secrets, a record that never grows, and the comparison of the curve trick with a plain multiplication.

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
