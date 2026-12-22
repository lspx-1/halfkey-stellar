// The desk is the other side of every swap in the demo. It follows the same protocol as any
// counterparty and gets no special rights: it cannot take a user's ZEC without paying for it.
import fs from 'node:fs'; import path from 'node:path'; import { execFile } from 'node:child_process';
import { Stellar, Keypair, StrKey, UNIT } from './stellar.mjs';

const env = process.env;
export const CONF = +(env.CONF ?? 3), LIMIT = { min: 50_000, max: +(env.MAX_ZAT ?? 150_000) };
const READY = 45 * 60, REFUND = 3 * 3600, MARGIN = 15 * 60, SPREAD = 0.01, KEEP = 3 * UNIT;
const SWAPS = path.join(env.DATA_DIR, 'swaps');
fs.mkdirSync(SWAPS, { recursive: true });
// The desk makes its own wallets on first start. They only ever hold small amounts.
const ZEC_WALLET = env.ZEC_WALLET ?? path.join(env.DATA_DIR, 'zcash-wallet.json'), CACHE = path.join(env.DATA_DIR, 'cache');
fs.mkdirSync(CACHE, { recursive: true });
const zecEnv = { ...env, HALFKEY_CACHE: CACHE };
function deskKey() {
  if (env.DESK_KEY) return Keypair.fromSecret(env.DESK_KEY);
  const f = path.join(env.DATA_DIR, 'stellar-key.json');
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify({ secret: Keypair.random().secret() }), { mode: 0o600, flag: 'wx' });
  return Keypair.fromSecret(JSON.parse(fs.readFileSync(f)).secret);
}

// contract.json decides the network of both chains, so test coins never meet real ones.
const deployment = JSON.parse(fs.readFileSync(new URL('./contract.json', import.meta.url))), NET = deployment.net;
const stellar = new Stellar(deployment.net, deployment), key = deskKey();
export const deskAddress = key.publicKey();

const zec = (...a) => new Promise((ok, no) => execFile(env.HALFKEY, [NET, ...a.map(String)], { maxBuffer: 1 << 26, timeout: 180_000, env: a[0] === 'balance' || a[0] === 'send' ? zecEnv : env },
  (e, out, err) => e ? no(Error(err.trim().split('\n').pop() || e.message)) : ok(JSON.parse(out))));
const hello = (role, session, file) => new Promise((ok, no) => execFile(env.HALFKEY, ['hello', role, session, file], { maxBuffer: 1 << 26 },
  (e, out, err) => e ? no(Error(err.trim())) : ok(JSON.parse(out))));

// One thing at a time per wallet, so sequence numbers and notes never collide.
const chain = () => { let last = Promise.resolve(); return f => (last = last.then(f, f)); };
const ledger = chain(), zcash = chain(), purse = chain();

const swaps = new Map();
const dirOf = id => path.join(SWAPS, id), F = (s, n) => path.join(dirOf(s.id), n);
const save = s => { fs.writeFileSync(F(s, 'swap.tmp'), JSON.stringify(s, null, 1)); fs.renameSync(F(s, 'swap.tmp'), F(s, 'swap.json')); };
for (const d of fs.readdirSync(SWAPS)) { const f = path.join(SWAPS, d, 'swap.json'); if (fs.existsSync(f)) { const s = JSON.parse(fs.readFileSync(f)); swaps.set(s.id, s); } }
const active = () => [...swaps.values()].filter(s => !s.done);

let price = { value: null, at: 0 };
/// What one ZEC costs in each asset.
export async function rate() {
  if (Date.now() - price.at > 60_000) try {
    const get = async p => +(await (await fetch(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${p}`, { signal: AbortSignal.timeout(8000) })).json()).price;
    const zec = await get('ZECUSDT'), xlm = await get('XLMUSDT'), usdc = await get('USDCUSDT');
    if (!(zec > 5 && zec < 50_000 && xlm > 0.005 && xlm < 50 && usdc > 0.9 && usdc < 1.1)) throw Error('no price right now');
    price = { value: { XLM: zec / xlm, USDC: zec / usdc }, at: Date.now() };
  } catch (e) { if (Date.now() - price.at > 5 * 60_000) throw e; } // a short outage of the price source is no reason to stop
  return price.value;
}
/// The amount in the asset's smallest unit. The desk earns the spread in both directions.
export async function quote(direction, zatoshi, asset) {
  return BigInt(Math.round(zatoshi / 1e8 * (await rate())[asset] * (direction === 'sell' ? 1 - SPREAD : 1 + SPREAD) * UNIT));
}

// Settled once the desk has looked at its own ZEC. Until then it cannot say which directions are open.
let looked; const ready = new Promise(ok => { looked = ok; });
let zecBalance = 0, zecAddress = null;
// ZEC that open swaps still wait for, or that left so recently that the balance may not show it yet.
const promised = () => [...swaps.values()].filter(x => x.direction === 'buy' && (x.zec.fund ? Date.now() - (x.fundAt ?? 0) < 180_000 : !x.done)).reduce((a, x) => a + x.zatoshi + 10_000, 0);
/// What the desk can pay out right now. Some XLM stays back for reserves and fees.
async function liquidity() {
  const [xlm, usdc] = await Promise.all(['XLM', 'USDC'].map(a => stellar.balance(a, deskAddress)));
  return { XLM: xlm - BigInt(KEEP), USDC: xlm > BigInt(KEEP) ? usdc : 0n, zec: zecBalance - promised() };
}
export async function config() {
  await ready;
  const l = await liquidity(), sellOpen = {};
  for (const a of ['XLM', 'USDC']) sellOpen[a] = l[a] >= await quote('sell', LIMIT.min, a);
  return { net: NET, gift: NET === 'test' && l.zec >= 4 * GIFT ? GIFT : 0, contract: deployment.address, desk: deskAddress, deskZcash: zecAddress, rate: await rate(), spread: SPREAD, limits: LIMIT, confirmations: CONF, sellOpen, buyOpen: l.zec >= LIMIT.min + 10_000 };
}

const fail = (m, code = 400) => Object.assign(Error(m), { code });

/// direction "sell": the user sells ZEC for XLM or USDC. "buy": the user buys ZEC.
// Who started a swap that is not paid yet. Only in memory, never on disk. It keeps one visitor from taking every place.
const starters = new Map(), PER_VISITOR = 2;
const unpaid = visitor => {
  for (const [id, x] of starters) { const s = swaps.get(id); if (s?.done || s?.seen?.value || Date.now() - x.at > READY * 1000) starters.delete(id); }
  return [...starters.values()].filter(x => x.visitor === visitor).length;
};
export async function create({ direction, asset, zatoshi, hello: theirs, payout, claimer, funder }, visitor = null) {
  if (!['sell', 'buy'].includes(direction)) throw fail('unknown direction');
  if (!['XLM', 'USDC'].includes(asset)) throw fail('unknown asset');
  if (!Number.isInteger(zatoshi) || zatoshi < LIMIT.min || zatoshi > LIMIT.max) throw fail('amount is outside the demo limits');
  if (!/^[0-9a-f]{32}$/.test(theirs?.session ?? '')) throw fail('bad session');
  if (JSON.stringify(theirs).length > 120_000) throw fail('message too large');
  if (visitor && unpaid(visitor) >= PER_VISITOR) throw fail('you already have two swaps that are not paid yet. Pay for one of them or wait, unpaid swaps end after 30 minutes', 429);
  if (active().length >= 16) throw fail('the desk is busy, try again in a few minutes', 503);
  const addr = a => { if (!StrKey.isValidEd25519PublicKey(a)) throw fail('bad Stellar address'); return a; };
  const id = theirs.session, sell = direction === 'sell', amount = await quote(direction, zatoshi, asset);
  if (swaps.has(id) || fs.existsSync(dirOf(id))) throw fail('session already used');
  const who = sell ? { payout: addr(payout), claimer: addr(claimer) } : { funder: addr(funder) };
  const l = await liquidity();
  if (sell ? l[asset] < amount : l.zec < zatoshi + 10_000) throw fail('the desk is out of funds for this direction', 503);

  if (sell && asset === 'USDC' && !await canHold(who.payout)) throw fail('this Stellar address has no USDC trustline yet');
  if (sell && asset === 'XLM' && amount < 1n * BigInt(UNIT) && !await stellar.exists(who.payout)) throw fail('a new Stellar account needs at least 1 XLM');

  const s = { id, direction, asset, zatoshi, tx: {}, zec: {}, created: Date.now() };
  fs.mkdirSync(dirOf(id)); if (visitor) starters.set(id, { visitor, at: Date.now() });
  fs.writeFileSync(F(s, 'theirs.json'), JSON.stringify(theirs));
  s.hello = await hello(sell ? 'buyer' : 'seller', id, F(s, 'private.json'));
  let lock;
  try { lock = await zec('lock', F(s, 'private.json'), F(s, 'theirs.json')); }
  catch (e) { starters.delete(id); fs.rmSync(dirOf(id), { recursive: true }); throw fail(`your key proof was rejected: ${e.message}`); }
  s.birthday = (await zec('info')).height - 1;
  const now = Math.floor(Date.now() / 1000);
  s.shared = lock.address;
  s.terms = {
    funder: sell ? deskAddress : who.funder, payout: sell ? who.payout : deskAddress, token: stellar.tokens[asset], amount: amount.toString(),
    claimPoint: (sell ? lock.theirPoint : lock.myPoint).replace('0x', '').toLowerCase(), refundPoint: (sell ? lock.myPoint : lock.theirPoint).replace('0x', '').toLowerCase(),
    readyBy: now + READY, refundAfter: now + REFUND, salt: id.padStart(64, '0'),
  };
  s.swapId = await stellar.idOf(s.terms);
  if (sell) {
    s.claimer = who.claimer;
    const account = Keypair.random(); s.claimAccount = account.publicKey();
    fs.writeFileSync(F(s, 'account.json'), JSON.stringify({ secret: account.secret() }), { mode: 0o600 });
    save(s);
    await ledger(async () => {
      // Pays the fee of the user's own claim. The user signs it, the desk never sees the secret first.
      s.tx.account = await sent(stellar.claimAccount(deskAddress, s.claimAccount, s.claimer), key, account);
      s.tx.open = await sent(stellar.call(deskAddress, 'open', { swap: s.terms }));
    }).catch(e => { swaps.set(id, s); save(s); throw e; });
  }
  swaps.set(id, s); save(s);
  return view(s);
}
async function sent(p, ...keys) { const tx = await p; tx.sign(...(keys.length ? keys : [key])); return stellar.send(tx); }
async function canHold(who) {
  try { return !!(await stellar.nodes[0].getAssetBalance(who, stellar.assets.USDC, stellar.passphrase)).balanceEntry; } catch { return false; }
}
export const view = s => ({ id: s.id, direction: s.direction, asset: s.asset, zatoshi: s.zatoshi, hello: s.hello, shared: s.shared, terms: s.terms, swapId: s.swapId, claimAccount: s.claimAccount, birthday: s.birthday, state: s.state ?? 'none', seen: s.seen ?? null, tx: s.tx, zec: s.zec, done: !!s.done });
export const find = id => { const s = swaps.get(id); if (!s) throw fail('no such swap', 404); return view(s); };

const myFile = s => [F(s, 'private.json'), F(s, 'theirs.json')];
const mySecret = s => JSON.parse(fs.readFileSync(F(s, 'private.json'))).secret;
const sweep = async s => (await zcash(async () => zec('sweep', ...myFile(s), s.birthday, (await stellar.get(s.swapId)).secret, (await zec('address', ZEC_WALLET)).address))).txid;

// The desk's wallet spends all of its notes at once, so it can pay once per Zcash block. Payments wait here for their turn.
const TAKEN = /^(Error: )?node refused the transaction|nothing to spend yet|does not cover/, pause = ms => new Promise(r => setTimeout(r, ms));
const pay = (to, zatoshi, wanted = () => true, mark = () => {}) => purse(async () => {
  for (const end = Date.now() + 15 * 60_000; ;) {
    if (!wanted()) return null;
    mark(true);
    try { return (await zec('send', ZEC_WALLET, to, zatoshi)).txid; }
    // Only when the node refused or the wallet had nothing to send is it tried again. After any other error the
    // payment may be on its way.
    catch (e) { if (!TAKEN.test(e.message)) throw e; mark(false); if (Date.now() > end) throw e; await pause(8000); }
  }
});
const paying = new Set();
/// Sends the ZEC of a swap in the background, so other swaps go on meanwhile.
function fund(s) {
  // Marked before sending: after a crash the desk must not pay twice.
  if (paying.has(s.id) || s.zec.sending) return;
  paying.add(s.id);
  const wanted = () => s.state === 'open' && Date.now() / 1000 < s.terms.readyBy - MARGIN;
  pay(s.shared, s.zatoshi, wanted, on => { if (on) s.zec.sending = true; else delete s.zec.sending; save(s); })
    .then(txid => { if (txid) { s.zec.fund = txid; s.fundAt = Date.now(); } }, e => { s.fundError = e.message.slice(0, 200); console.error('payment', s.id, s.fundError); })
    .finally(() => { paying.delete(s.id); save(s); });
}

/// Moves one swap forward by at most one step. Everything is derived from the chains, so a restart is harmless.
async function advance(s) {
  const now = Date.now() / 1000, T = s.terms;
  s.state = (await stellar.get(s.swapId)).state;
  const arrived = async () => {
    const r = await zec('lock', ...myFile(s), s.birthday), n = r.notes.filter(x => !x.spentIn);
    if (r.tip < (s.tip ?? 0)) return false; // lagging node
    s.tip = r.tip;
    s.seen = { value: n.reduce((a, x) => a + x.value, 0), confirmations: n.length ? Math.min(...n.map(x => x.confirmations)) : 0, txid: n[0]?.txid ?? null };
    return s.seen.value >= s.zatoshi && s.seen.confirmations >= CONF;
  };
  const act = (name, args) => ledger(async () => { s.tx[name] = await sent(stellar.call(deskAddress, name === 'ready' ? 'set_ready' : name, { id: s.swapId, ...args })); });
  if (s.direction === 'sell') {
    if (s.state === 'open') {
      if (await arrived()) { if (now < T.readyBy - 60) await act('ready'); }
      else if (now > T.readyBy - MARGIN || now > T.refundAfter + 60) { if (now < T.readyBy - 60 || now > T.refundAfter + 60) await act('refund', { secret: mySecret(s) }); }
    } else if (s.state === 'ready') { if (now > T.refundAfter + 60) await act('refund', { secret: mySecret(s) }); }
    else if (s.state === 'claimed') { s.zec.sweep = await sweep(s); s.done = true; }
    else if (s.state === 'refunded' || now > T.readyBy) s.done = true;
    if (s.done && s.tx.account) await close(s);
  } else {
    if (s.state === 'none') { if (now > T.readyBy - MARGIN) s.done = true; }
    else if (s.state === 'refunded') {
      if (paying.has(s.id)) return; // a payment is being decided right now
      if (!s.zec.fund && s.zec.sending) { await arrived(); if (s.seen?.value) s.zec.fund = s.seen.txid; } // an unclear payment may have arrived after all
      if (!s.zec.fund) s.done = true;
      else { s.zec.reclaim = await sweep(s); s.done = true; }
    } else if (s.state === 'claimed') s.done = true;
    else {
      if (!s.zec.fund && s.state === 'open' && now < T.readyBy - MARGIN) fund(s);
      // A payment that ended in an unclear error counts once it shows up at the shared address.
      if (s.zec.sending && !paying.has(s.id)) { await arrived(); if (s.seen?.value) s.zec.fund ??= s.seen.txid; }
      else if (s.zec.fund) await arrived();
      if (s.zec.fund && (s.state === 'ready' || now > T.readyBy + 15) && now < T.refundAfter - MARGIN) await act('claim', { secret: mySecret(s) });
    }
  }
}
/// Gets the reserve of the one-off claim account back. Not urgent, so a failure only leaves a note.
async function close(s) {
  const account = Keypair.fromSecret(JSON.parse(fs.readFileSync(F(s, 'account.json'))).secret);
  try { s.tx.close = await sent(stellar.closeAccount(s.claimAccount, deskAddress, s.claimer), account); } catch (e) { s.closeError = e.message.slice(0, 200); }
}
async function tick() {
  await Promise.all(active().map(async s => {
    const before = JSON.stringify(s);
    try { await advance(s); delete s.error; } catch (e) { s.error = e.message.slice(0, 200); }
    if (JSON.stringify(s) !== before) save(s);
  }));
}
export async function start() {
  if (!fs.existsSync(ZEC_WALLET)) await zec('new', ZEC_WALLET);
  zecAddress = (await zec('address', ZEC_WALLET)).address;
  // The desk can be funded at any time, so it keeps looking until it can hold USDC.
  let holdsUsdc = false;
  const trust = () => ledger(async () => {
    if (holdsUsdc || !await stellar.exists(deskAddress)) return;
    if (!await canHold(deskAddress)) await sent(stellar.trust(deskAddress, 'USDC'));
    holdsUsdc = true;
  }).catch(e => console.error('trustline', e.message));
  const balance = async () => { trust(); try { zecBalance = (await zec('balance', ZEC_WALLET)).zatoshi; } catch (e) { console.error('zec balance', e.message); } looked(); };
  await balance(); setInterval(balance, 60_000);
  for (;;) { await tick(); await new Promise(r => setTimeout(r, 6000)); }
}

/// Compact blocks after a height. The browser scans them itself, so the server does not learn which notes matter.
const cache = new Map();
export const tip = async () => (await zec('info')).height;
export async function blocks(from) {
  const { height } = await zec('info');
  if (!(from > height - 2500 && from <= height)) throw fail('height out of range');
  const key = `${from}-${height}`;
  if (!cache.has(key)) {
    if (cache.size > 12) cache.clear();
    cache.set(key, (async () => { const f = path.join(env.DATA_DIR, `blocks-${key}.bin`); await zec('fetch', from, f); const b = fs.readFileSync(f); fs.rmSync(f); return b; })().catch(e => { cache.delete(key); throw e; }));
  }
  return cache.get(key);
}
/// Test coins for a throwaway wallet, so anyone can try a swap without a Zcash wallet. Test network only.
const GIFT = 200_000, given = [];
export async function gift(address) {
  if (NET !== 'test') throw fail('only on the test network');
  if (typeof address !== 'string' || !/^utest1[a-z0-9]{50,300}$/.test(address)) throw fail('not a Zcash test address');
  while (given[0] < Date.now() - 86_400_000) given.shift();
  if (given.length >= 200 || zecBalance < 4 * GIFT) throw fail('no more test coins today');
  given.push(Date.now());
  pay(address, GIFT).catch(e => { given.pop(); console.error('gift', e.message); });
  return { zatoshi: GIFT };
}

export const broadcast = raw => { if (!/^([0-9a-f]{2}){100,60000}$/.test(raw ?? '')) throw fail('bad transaction'); return zec('broadcast', raw); };
