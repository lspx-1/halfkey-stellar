#![no_std]
//! Stellar side of an atomic swap against shielded ZEC.
//!
//! The ZEC sits in the Orchard/Ironwood pool under a spend key `a + b`. The ZEC seller knows `a`,
//! the other side knows `b`, and neither can spend alone.
//!   `claim`  publishes `a`, so the buyer of the ZEC can now spend it.
//!   `refund` publishes `b`, so the seller can take the ZEC back.
//! Exactly one of the two can happen. The windows never overlap.
//!
//! Nothing about the Zcash side is stored here: no transaction, no address, no amount.
use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, token, xdr::ToXdr, Address, Bytes, BytesN, Env};

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Swap {
    // Locks the asset and buys the ZEC.
    pub funder: Address,
    // Receives the asset on claim.
    pub payout: Address,
    // Any Stellar asset contract, such as XLM or USDC.
    pub token: Address,
    pub amount: i128,
    // Hash form of a*G on secp256k1: the last 20 bytes of keccak256(x || y).
    pub claim_point: BytesN<20>,
    // The same for b*G.
    pub refund_point: BytesN<20>,
    // The funder may cancel before this time unless the swap is marked ready.
    pub ready_by: u64,
    // From here on claim is closed and refund is open.
    pub refund_after: u64,
    pub salt: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum State { None = 0, Open = 1, Ready = 2, Claimed = 3, Refunded = 4 }

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub swap: Swap,
    pub state: State,
    // The revealed secret, empty until claim or refund. The other side may come back days later for it.
    pub secret: Option<BytesN<32>>,
}

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error { BadSwap = 1, BadState = 2, BadTime = 3, BadSecret = 4 }

#[contractevent]
pub struct Opened { #[topic] pub id: BytesN<32>, pub swap: Swap }
#[contractevent]
pub struct Marked { #[topic] pub id: BytesN<32> }
#[contractevent]
pub struct Claimed { #[topic] pub id: BytesN<32>, pub secret: BytesN<32> }
#[contractevent]
pub struct Refunded { #[topic] pub id: BytesN<32>, pub secret: BytesN<32> }

const GX: [u8; 32] = [
    0x79, 0xBE, 0x66, 0x7E, 0xF9, 0xDC, 0xBB, 0xAC, 0x55, 0xA0, 0x62, 0x95, 0xCE, 0x87, 0x0B, 0x07, 0x02, 0x9B, 0xFC, 0xDB, 0x2D, 0xCE, 0x28, 0xD9, 0x59, 0xF2, 0x81, 0x5B, 0x16, 0xF8, 0x17, 0x98,
];
// The order of secp256k1 and its half, lowest word first.
const N: [u64; 4] = [0xBFD25E8CD0364141, 0xBAAEDCE6AF48A03B, 0xFFFFFFFFFFFFFFFE, 0xFFFFFFFFFFFFFFFF];
const HALF_N: [u64; 4] = [0xDFE92F46681B20A0, 0x5D576E7357A4501D, 0xFFFFFFFFFFFFFFFF, 0x7FFFFFFFFFFFFFFF];
// The network keeps a new record for at least 7 days. Swaps rely on that and buy no extra time, because rent
// can rise a thousandfold within hours. A record that is archived later can still be restored.
// Longest lock the contract accepts, well inside those 7 days.
const MAX_LOCK: u64 = 3 * 86_400;
// What `extend` buys: about 30 days in ledgers of 5 seconds.
const KEEP: u32 = 30 * 17_280;

#[contract]
pub struct HalfkeySwap;

#[contractimpl]
impl HalfkeySwap {
    pub fn id_of(env: Env, swap: Swap) -> BytesN<32> {
        let mut b = env.current_contract_address().to_xdr(&env);
        b.append(&swap.to_xdr(&env));
        env.crypto().sha256(&b).to_bytes()
    }

    // Locks the asset. The amount must arrive in full.
    pub fn open(env: Env, swap: Swap) -> Result<BytesN<32>, Error> {
        swap.funder.require_auth();
        let now = env.ledger().timestamp();
        if swap.amount <= 0 || swap.claim_point == swap.refund_point || swap.ready_by <= now || swap.refund_after <= swap.ready_by || swap.refund_after > now + MAX_LOCK
            || swap.payout == env.current_contract_address() || swap.funder == env.current_contract_address() {
            return Err(Error::BadSwap);
        }
        let id = Self::id_of(env.clone(), swap.clone());
        if env.storage().persistent().has(&id) { return Err(Error::BadState); }
        save(&env, &id, &Record { swap: swap.clone(), state: State::Open, secret: None });
        let (t, me) = (token::Client::new(&env, &swap.token), env.current_contract_address());
        let before = t.balance(&me);
        t.transfer(&swap.funder, &me, &swap.amount);
        if t.balance(&me) - before != swap.amount { return Err(Error::BadSwap); }
        Opened { id: id.clone(), swap }.publish(&env);
        Ok(id)
    }

    // The funder saw the ZEC confirmed and gives up the early cancel.
    pub fn set_ready(env: Env, id: BytesN<32>) -> Result<(), Error> {
        let mut r = load(&env, &id)?;
        r.swap.funder.require_auth();
        if r.state != State::Open { return Err(Error::BadState); }
        r.state = State::Ready;
        save(&env, &id, &r);
        Marked { id }.publish(&env);
        Ok(())
    }

    // Anyone may submit. The money always goes to the payout address fixed at open.
    pub fn claim(env: Env, id: BytesN<32>, secret: BytesN<32>) -> Result<(), Error> {
        let mut r = load(&env, &id)?;
        let now = env.ledger().timestamp();
        if r.state != State::Open && r.state != State::Ready { return Err(Error::BadState); }
        if now >= r.swap.refund_after || (r.state == State::Open && now < r.swap.ready_by) { return Err(Error::BadTime); }
        if point_of(&env, &secret)? != r.swap.claim_point { return Err(Error::BadSecret); }
        r.state = State::Claimed;
        r.secret = Some(secret.clone());
        save(&env, &id, &r);
        token::Client::new(&env, &r.swap.token).transfer(&env.current_contract_address(), &r.swap.payout, &r.swap.amount);
        Claimed { id, secret }.publish(&env);
        Ok(())
    }

    // Before `ready_by` if not marked ready, or after `refund_after`.
    pub fn refund(env: Env, id: BytesN<32>, secret: BytesN<32>) -> Result<(), Error> {
        let mut r = load(&env, &id)?;
        r.swap.funder.require_auth();
        let now = env.ledger().timestamp();
        if r.state != State::Open && r.state != State::Ready { return Err(Error::BadState); }
        let early = r.state == State::Open && now < r.swap.ready_by;
        if !early && now < r.swap.refund_after { return Err(Error::BadTime); }
        if point_of(&env, &secret)? != r.swap.refund_point { return Err(Error::BadSecret); }
        r.state = State::Refunded;
        r.secret = Some(secret.clone());
        save(&env, &id, &r);
        token::Client::new(&env, &r.swap.token).transfer(&env.current_contract_address(), &r.swap.funder, &r.swap.amount);
        Refunded { id, secret }.publish(&env);
        Ok(())
    }

    pub fn get(env: Env, id: BytesN<32>) -> Option<Record> { load(&env, &id).ok() }

    pub fn point_of(env: Env, secret: BytesN<32>) -> Result<BytesN<20>, Error> { point_of(&env, &secret) }

    // Keeps a swap readable for another 30 days.
    pub fn extend(env: Env, id: BytesN<32>) -> Result<(), Error> {
        load(&env, &id)?;
        let ttl = KEEP.min(env.storage().max_ttl());
        env.storage().persistent().extend_ttl(&id, ttl, ttl);
        Ok(())
    }
}

// Room for the secret is reserved from the start, as 32 zero bytes. The record never grows, so whoever opens the
// swap pays all of its rent, and a claim costs next to nothing.
type Stored = (Swap, State, BytesN<32>);
fn load(env: &Env, id: &BytesN<32>) -> Result<Record, Error> {
    let (swap, state, secret): Stored = env.storage().persistent().get(id).ok_or(Error::BadState)?;
    let known = state == State::Claimed || state == State::Refunded;
    Ok(Record { swap, state, secret: if known { Some(secret) } else { None } })
}
fn save(env: &Env, id: &BytesN<32>, r: &Record) {
    let secret = r.secret.clone().unwrap_or(BytesN::from_array(env, &[0; 32]));
    env.storage().persistent().set(id, &(r.swap.clone(), r.state, secret));
}

// secret*G, computed by the host's signature recovery instead of inside the contract.
// Recovery returns r^-1 * (s*R - z*G). With R = G, r = Gx, z = 0 and s = secret*Gx, that is secret*G.
// The host accepts only s in the lower half, and (n - s) with -R gives the same point.
fn point_of(env: &Env, secret: &BytesN<32>) -> Result<BytesN<20>, Error> {
    let k = secret.to_array();
    // Secrets are below 2^252, so the same integer is a valid scalar on Pallas and on secp256k1.
    if k[0] >= 0x10 || k == [0u8; 32] { return Err(Error::BadSecret); }
    let (mut s, mut high) = (mul_mod_n(&words(&k), &words(&GX)), false);
    if less(&HALF_N, &s) { s = sub(&N, &s); high = true; }
    let mut sig = [0u8; 64];
    sig[..32].copy_from_slice(&GX);
    for i in 0..4 { sig[32 + 8 * i..40 + 8 * i].copy_from_slice(&s[3 - i].to_be_bytes()); }
    let q = env.crypto_hazmat().secp256k1_recover(&BytesN::from_array(env, &[0; 32]), &BytesN::from_array(env, &sig), high as u32);
    let h = env.crypto().keccak256(&Bytes::from_slice(env, &q.to_array()[1..])).to_array();
    let mut out = [0u8; 20];
    out.copy_from_slice(&h[12..]);
    Ok(BytesN::from_array(env, &out))
}

fn words(b: &[u8; 32]) -> [u64; 4] {
    let mut w = [0u64; 4];
    for (i, x) in b.iter().enumerate() { w[3 - i / 8] = w[3 - i / 8] << 8 | *x as u64; }
    w
}
fn less(a: &[u64; 4], b: &[u64; 4]) -> bool {
    for i in (0..4).rev() { if a[i] != b[i] { return a[i] < b[i]; } }
    false
}
fn sub(a: &[u64; 4], b: &[u64; 4]) -> [u64; 4] {
    let (mut r, mut borrow) = ([0u64; 4], false);
    for i in 0..4 {
        let (x, p) = a[i].overflowing_sub(b[i]);
        let (y, q) = x.overflowing_sub(borrow as u64);
        r[i] = y;
        borrow = p || q;
    }
    r
}
// a + b mod n, for a and b below n.
fn add_mod_n(a: &[u64; 4], b: &[u64; 4]) -> [u64; 4] {
    let (mut r, mut carry) = ([0u64; 4], false);
    for i in 0..4 {
        let (x, p) = a[i].overflowing_add(b[i]);
        let (y, q) = x.overflowing_add(carry as u64);
        r[i] = y;
        carry = p || q;
    }
    if carry || !less(&r, &N) { r = sub(&r, &N); }
    r
}
// Double and add. Small matters more than fast here: the contract pays rent by the byte.
fn mul_mod_n(a: &[u64; 4], b: &[u64; 4]) -> [u64; 4] {
    let mut r = [0u64; 4];
    for i in (0..256).rev() {
        r = add_mod_n(&r, &r);
        if a[i / 64] >> (i % 64) & 1 == 1 { r = add_mod_n(&r, b); }
    }
    r
}

#[cfg(test)]
mod test;
