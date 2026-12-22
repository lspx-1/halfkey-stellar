extern crate std;
use super::*;
use k256::elliptic_curve::{sec1::ToEncodedPoint, PrimeField};
use sha3::Digest;
use soroban_sdk::{testutils::{Address as _, Ledger}, token::{StellarAssetClient, TokenClient}};

const T0: u64 = 1_700_000_000;
const A: [u8; 32] = [7; 32];
const B: [u8; 32] = [9; 32];

struct T { env: Env, c: HalfkeySwapClient<'static>, token: Address, funder: Address, payout: Address, swap: Swap }

/// The point computed the ordinary way, by an independent path.
fn plain(secret: &[u8; 32]) -> [u8; 20] {
    let k = k256::Scalar::from_repr((*secret).into()).unwrap();
    let p = (k256::ProjectivePoint::GENERATOR * k).to_affine().to_encoded_point(false);
    sha3::Keccak256::digest(&p.as_bytes()[1..])[12..].try_into().unwrap()
}
fn setup() -> T {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let c = HalfkeySwapClient::new(&env, &env.register(HalfkeySwap, ()));
    let token = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let (funder, payout) = (Address::generate(&env), Address::generate(&env));
    StellarAssetClient::new(&env, &token).mint(&funder, &1000);
    let swap = Swap {
        funder: funder.clone(), payout: payout.clone(), token: token.clone(), amount: 600,
        claim_point: BytesN::from_array(&env, &plain(&A)), refund_point: BytesN::from_array(&env, &plain(&B)),
        ready_by: T0 + 100, refund_after: T0 + 1000, salt: BytesN::from_array(&env, &[1; 32]),
    };
    T { env, c, token, funder, payout, swap }
}
impl T {
    fn at(&self, t: u64) { self.env.ledger().set_timestamp(T0 + t) }
    fn s(&self, b: [u8; 32]) -> BytesN<32> { BytesN::from_array(&self.env, &b) }
    fn has(&self, a: &Address) -> i128 { TokenClient::new(&self.env, &self.token).balance(a) }
}

#[test]
fn points_match_plain_multiplication() {
    let t = setup();
    let mut x: u64 = 88172645463325252;
    let mut both = [false; 2];
    for i in 0..400u32 {
        let mut b = [0u8; 32];
        for c in b.chunks_mut(8) { x ^= x << 13; x ^= x >> 7; x ^= x << 17; c.copy_from_slice(&x.to_be_bytes()); }
        b[0] &= 0x0f;
        if i == 0 { b = [0; 32]; b[31] = 1; }
        if i == 1 { b = [0xff; 32]; b[0] = 0x0f; }
        let s = k256::Scalar::from_repr(b.into()).unwrap() * k256::Scalar::from_repr(GX.into()).unwrap();
        both[bool::from(k256::elliptic_curve::scalar::IsHigh::is_high(&s)) as usize] = true;
        let mut mine = [0u8; 32];
        for (j, w) in mul_mod_n(&words(&b), &words(&GX)).iter().enumerate() { mine[24 - 8 * j..32 - 8 * j].copy_from_slice(&w.to_be_bytes()); }
        assert_eq!(mine[..], s.to_repr()[..]);
        assert_eq!(t.c.point_of(&t.s(b)).to_array(), plain(&b));
    }
    assert_eq!(both, [true, true]);
}
#[test]
fn secrets_out_of_range_are_rejected() {
    let t = setup();
    let mut big = [0; 32]; big[0] = 0x10;
    for b in [[0; 32], big, [0xff; 32]] { assert_eq!(t.c.try_point_of(&t.s(b)), Err(Ok(Error::BadSecret))); }
}
#[test]
fn claim_after_ready_pays_and_reveals() {
    let t = setup();
    let id = t.c.open(&t.swap);
    assert_eq!((t.has(&t.funder), t.has(&t.c.address)), (400, 600));
    assert_eq!(t.c.try_claim(&id, &t.s(A)), Err(Ok(Error::BadTime)));
    t.c.set_ready(&id);
    assert_eq!(t.c.try_claim(&id, &t.s(B)), Err(Ok(Error::BadSecret)));
    t.c.claim(&id, &t.s(A));
    assert_eq!((t.has(&t.payout), t.has(&t.c.address)), (600, 0));
    let r = t.c.get(&id).unwrap();
    assert_eq!((r.state, r.secret), (State::Claimed, Some(t.s(A))));
    assert_eq!(t.c.try_claim(&id, &t.s(A)), Err(Ok(Error::BadState)));
    t.at(2000);
    assert_eq!(t.c.try_refund(&id, &t.s(B)), Err(Ok(Error::BadState)));
}
#[test]
fn windows_never_overlap() {
    for ready in [false, true] {
        for at in [0, 99, 100, 101, 999, 1000, 1001] {
            let run = |claim: bool| {
                let t = setup();
                let id = t.c.open(&t.swap);
                if ready { t.c.set_ready(&id); }
                t.at(at);
                if claim { t.c.try_claim(&id, &t.s(A)).is_ok() } else { t.c.try_refund(&id, &t.s(B)).is_ok() }
            };
            assert!(run(true) != run(false), "ready {ready} at {at}");
        }
    }
}
#[test]
fn refund_pays_the_funder_and_reveals() {
    let t = setup();
    let id = t.c.open(&t.swap);
    assert_eq!(t.c.try_refund(&id, &t.s(A)), Err(Ok(Error::BadSecret)));
    t.c.refund(&id, &t.s(B));
    assert_eq!(t.has(&t.funder), 1000);
    assert_eq!(t.c.get(&id).unwrap().secret, Some(t.s(B)));
    assert_eq!(t.c.try_set_ready(&id), Err(Ok(Error::BadState)));
}
#[test]
fn only_the_funder_opens_marks_and_refunds() {
    let t = setup();
    let id = t.c.open(&t.swap);
    t.env.set_auths(&[]);
    assert!(t.c.try_set_ready(&id).is_err());
    assert!(t.c.try_refund(&id, &t.s(B)).is_err());
    let mut other = t.swap.clone(); other.salt = t.s([2; 32]);
    assert!(t.c.try_open(&other).is_err());
    t.at(100);
    t.c.claim(&id, &t.s(A)); // needs no signature, the payout is fixed
    assert_eq!(t.has(&t.payout), 600);
}
#[test]
fn bad_swaps_are_rejected() {
    let t = setup();
    let bad = |f: &dyn Fn(&mut Swap)| { let mut s = t.swap.clone(); f(&mut s); assert_eq!(t.c.try_open(&s), Err(Ok(Error::BadSwap))); };
    bad(&|s| s.amount = 0);
    bad(&|s| s.amount = -5);
    bad(&|s| s.refund_point = s.claim_point.clone());
    bad(&|s| s.ready_by = T0);
    bad(&|s| s.refund_after = s.ready_by);
    bad(&|s| s.refund_after = T0 + MAX_LOCK + 1);
    bad(&|s| s.payout = t.c.address.clone());
    t.c.open(&t.swap);
    assert_eq!(t.c.try_open(&t.swap), Err(Ok(Error::BadState)));
    assert_eq!(t.c.try_claim(&t.s([3; 32]), &t.s(A)), Err(Ok(Error::BadState)));
}
#[test]
fn a_failed_payment_changes_nothing() {
    let t = setup();
    let mut s = t.swap.clone(); s.amount = 5000;
    assert!(t.c.try_open(&s).is_err());
    assert_eq!(t.c.get(&t.c.id_of(&s)), None);
}

#[test]
fn a_record_never_grows() {
    // Whoever claims must not pay rent, and rent is due when a record grows.
    let t = setup();
    let id = t.c.open(&t.swap);
    let size = || t.env.as_contract(&t.c.address, || t.env.storage().persistent().get::<_, Stored>(&id).unwrap().to_xdr(&t.env).len());
    let first = size();
    assert_eq!(t.c.get(&id).unwrap().secret, None);
    t.c.set_ready(&id);
    assert_eq!(size(), first);
    t.c.claim(&id, &t.s(A));
    assert_eq!(size(), first);
}
