//! Browser bindings. Everything is passed as JSON text or bytes.
use crate::{chain, keys::{address, joint_ask, new_wallet, open_wallet}, swap::*};
use orchard::keys::FullViewingKey;
use serde_json::json;
use wasm_bindgen::prelude::*;

type R<T> = std::result::Result<T, JsError>;
fn err(e: anyhow::Error) -> JsError { JsError::new(&format!("{e:#}")) }
fn parse<T: serde::de::DeserializeOwned>(s: &str) -> R<T> { serde_json::from_str(s).map_err(|e| JsError::new(&e.to_string())) }
fn view(me: &str, them: &str) -> R<(Private, Hello, FullViewingKey)> {
    let (me, them) = (parse(me)?, parse(them)?);
    let v = shared_view(&me, &them).map_err(err)?;
    Ok((me, them, v))
}

#[wasm_bindgen(start)]
pub fn start() { console_error_panic_hook::set_once(); }

/// A new half key. Returns { private, hello }.
#[wasm_bindgen]
pub fn create(role: &str, session: &str) -> R<String> {
    let p = Private::new(parse(&format!("\"{role}\""))?, session);
    Ok(json!({"private": p, "hello": p.hello().map_err(err)?}).to_string())
}

/// Checks the other side's proof and returns the shared address and both contract points.
#[wasm_bindgen]
pub fn lock(net: &str, me: &str, them: &str) -> R<String> {
    let (n, _) = chain::network(net).map_err(err)?;
    let (me, them, v) = view(me, them)?;
    Ok(json!({"address": chain::encode(&n, address(&v)), "myPoint": me.hello_point().map_err(err)?, "theirPoint": them.evm_point}).to_string())
}

/// What has arrived at the shared address.
#[wasm_bindgen]
pub fn scan(me: &str, them: &str, data: &[u8]) -> R<String> {
    Ok(chain::scan_bytes(&view(me, them)?.2, data).map_err(err)?.to_json().to_string())
}

/// Takes the ZEC with the revealed secret. Returns { txid, sent, raw }.
#[wasm_bindgen]
pub fn sweep(net: &str, me: &str, them: &str, data: &[u8], revealed: &str, to: &str) -> R<String> {
    let (n, _) = chain::network(net).map_err(err)?;
    let (me, them, v) = view(me, them)?;
    let ask = shared_spend(&me, &them, revealed).map_err(err)?;
    let s = chain::scan_bytes(&v, data).map_err(err)?;
    let (raw, txid, sent) = chain::spend(n, &s, 1, &v, &ask, chain::decode(&n, to).map_err(err)?, None, "").map_err(err)?;
    Ok(json!({"txid": txid, "sent": sent, "raw": hex::encode(raw)}).to_string())
}

/// Throws unless `s` is a shielded address that can receive the ZEC.
#[wasm_bindgen]
pub fn check_address(net: &str, s: &str) -> R<()> {
    chain::decode(&chain::network(net).map_err(err)?.0, s).map_err(err).map(|_| ())
}

/// A throwaway wallet for people who try the demo with test coins. Returns { wallet, address }.
#[wasm_bindgen]
pub fn wallet_new(net: &str, birthday: u32) -> R<String> {
    let (n, _) = chain::network(net).map_err(err)?;
    let w = new_wallet(birthday);
    Ok(json!({"address": chain::encode(&n, address(&open_wallet(&w).map_err(err)?.2)), "wallet": w}).to_string())
}

/// What the throwaway wallet can spend, in zatoshi.
#[wasm_bindgen]
pub fn wallet_balance(wallet: &str, data: &[u8]) -> R<String> {
    Ok(chain::scan_bytes(&open_wallet(wallet).map_err(err)?.2, data).map_err(err)?.balance(1).to_string())
}

/// Pays from the throwaway wallet. Returns { txid, sent, raw }.
#[wasm_bindgen]
pub fn wallet_send(net: &str, wallet: &str, data: &[u8], to: &str, zatoshi: u32) -> R<String> {
    let (n, _) = chain::network(net).map_err(err)?;
    let (a, b, v, _) = open_wallet(wallet).map_err(err)?;
    let s = chain::scan_bytes(&v, data).map_err(err)?;
    let (raw, txid, sent) = chain::spend(n, &s, 1, &v, &joint_ask(&a, &b, &v).map_err(err)?, chain::decode(&n, to).map_err(err)?, Some(zatoshi.into()), "").map_err(err)?;
    Ok(json!({"txid": txid, "sent": sent, "raw": hex::encode(raw)}).to_string())
}
