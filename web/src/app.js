import { StellarWalletsKit } from '@creit.tech/stellar-wallets-kit/sdk';
import { VarialModule } from '@creit.tech/stellar-wallets-kit/modules/varial';
import { xBullModule } from '@creit.tech/stellar-wallets-kit/modules/xbull';
import { LobstrModule } from '@creit.tech/stellar-wallets-kit/modules/lobstr';
import { AlbedoModule } from '@creit.tech/stellar-wallets-kit/modules/albedo';
import { HanaModule } from '@creit.tech/stellar-wallets-kit/modules/hana';
import { RabetModule } from '@creit.tech/stellar-wallets-kit/modules/rabet';
import { Stellar, Keypair, StrKey, UNIT, text, hex } from '../../server/stellar.mjs';
import { NoirZcashWalletAdapter } from '@rhea-finance/zcash-wallet-adapter';
import QRCode from 'qrcode';
import deployment from '../../server/contract.json';
import runs from './runs.json';
import { hidden, hide, net } from './net.js';

const NET = deployment.net, CONTRACT = deployment.address, stellar = new Stellar(deployment.net, deployment);
const $ = id => document.getElementById(id), now = () => Date.now() / 1000;
const xlmTx = h => `${stellar.explorer}/tx/${h}`, zecTx = h => NET === 'main' ? `https://blockchair.com/zcash/transaction/${h}` : `https://testnet.zecblock.com/tx/${h}`;
const money = t => `${(+text(t.amount)).toFixed(stellar.symbol(t.token) === 'USDC' ? 4 : 3)} ${stellar.symbol(t.token)}`;
const zecText = z => (z / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');

// --- worker, server ---
const worker = new Worker(WORKER, { type: 'module' }), waiting = new Map(); let calls = 0;
worker.onmessage = ({ data }) => { const w = waiting.get(data.id); waiting.delete(data.id); data.error ? w[1](Error(data.error)) : w[0](data.ok); };
const core = (fn, ...args) => new Promise((ok, no) => { waiting.set(++calls, [ok, no]); worker.postMessage({ id: calls, fn, args }); });
async function api(p, body) {
  const r = await net('/api/' + p, body && { method: 'POST', body: JSON.stringify(body) }), j = await r.json();
  if (!r.ok) throw Error(j.error); return j;
}
const blocks = async from => { const r = await net('/api/blocks?from=' + from); if (!r.ok) throw Error('Zcash blocks are not available right now'); return new Uint8Array(await r.arrayBuffer()); };

// --- storage: a swap must survive a closed tab ---
const KEY = 'halfkey-stellar.swaps', all = () => JSON.parse(localStorage.getItem(KEY) ?? '{}');
const store = s => localStorage.setItem(KEY, JSON.stringify({ ...all(), [s.id]: s }));

const noir = new NoirZcashWalletAdapter({ network: NET === 'main' ? 'mainnet' : 'testnet' });
async function noirConnect() { if (!window.noirwallet?.zcash) throw Error('Noir Wallet was not found in this browser. Any wallet that sends shielded ZEC works too.'); if (!noir.isConnected) await noir.connect(); if (!noir.shieldedAddress) throw Error('Noir Wallet did not share a shielded address.'); return noir; }
StellarWalletsKit.init({ network: stellar.passphrase, modules: [new VarialModule(), new xBullModule(), new LobstrModule(), new AlbedoModule(), new HanaModule(), new RabetModule()] });
let account = null;
/// The user's Stellar wallet. The address is only asked for once per visit.
async function wallet() { account ??= (await StellarWalletsKit.authModal()).address; return account; }
/// Builds, lets the wallet sign and sends. `before` stores the hash first, so a closed tab forgets nothing.
async function viaWallet(fn, args, before = () => {}) {
  const from = await wallet(), tx = await stellar.call(from, fn, args);
  const { signedTxXdr } = await StellarWalletsKit.signTransaction(tx.toXDR(), { networkPassphrase: stellar.passphrase, address: from }), signed = stellar.parse(signedTxXdr);
  const hash = hex(tx.hash());
  if (hex(signed.hash()) !== hash) throw Error('The wallet changed the transaction. Nothing was sent.');
  before(hash); message = 'Waiting for the ledger…'; if (current) draw();
  return stellar.send(signed);
}

// --- test wallet ---
/// On the test network the page can hold a throwaway Zcash wallet, so nobody needs to install one to try a swap.
async function testWallet() {
  const key = 'halfkey-stellar.testwallet', { tip } = await api('zcash/tip'), old = JSON.parse(localStorage.getItem(key) ?? 'null');
  if (old && tip - JSON.parse(old.wallet).birthday < 1500) return old;
  const w = await core('wallet_new', NET, tip - 1); localStorage.setItem(key, JSON.stringify(w)); return w;
}
async function payFromTestWallet(to, zat) {
  const say = t => { message = t; if (current) draw(); }, need = zat + 20_000, w = await testWallet(), from = JSON.parse(w.wallet).birthday;
  const data = async () => { const b = await blocks(from); return [b, +await core('wallet_balance', w.wallet, b)]; };
  let [b, have] = await data();
  if (have < need) {
    say('Asking the desk for free test ZEC…'); await api('zcash/gift', { address: w.address });
    say('Free test ZEC is on its way. This usually takes one or two minutes, longer if others are waiting too.');
    for (const end = now() + 600; have < need; [b, have] = await data()) { if (now() > end) throw Error('The test ZEC did not arrive. Try again.'); await new Promise(r => setTimeout(r, 6000)); }
  }
  say('Computing the shielded payment in your browser. This takes about half a minute.');
  const r = await core('wallet_send', NET, w.wallet, b, to, zat); await api('zcash/broadcast', { raw: r.raw }); return r.txid;
}

// --- form ---
let dir = 'sell', asset = 'XLM', cfg = null, offline = false, current = null;
const zatoshi = () => { const t = $('amount').value.trim().replace(',', '.'); return /^\d+(\.\d{1,8})?$/.test(t) ? Math.round(+t * 1e8) : NaN; };
function form() {
  const sell = dir === 'sell', z = zatoshi();
  document.querySelectorAll('[data-dir]').forEach(b => b.setAttribute('aria-selected', b.dataset.dir === dir));
  $('amountLabel').textContent = sell ? 'You send' : 'You receive'; $('otherLabel').textContent = sell ? 'You receive about' : 'You send about';
  $('targetLabel').textContent = sell ? 'Your Stellar address' : 'Your shielded Zcash address'; $('target').placeholder = sell ? 'G…' : NET === 'main' ? 'u1…' : 'utest1…';
  $('fill').textContent = sell ? 'Use my wallet' : 'Use my Noir Wallet';
  $('targetHint').textContent = sell ? (asset === 'XLM' ? 'A new, empty address works from 1 XLM. You need no XLM for fees.' : 'The address needs a USDC trustline. You need no XLM for fees.') : `You pay with a Stellar wallet in the next step. About 0.0002 ZEC network fee comes off the amount.`;
  $('fillTest').hidden = sell || !cfg?.gift; $('mark').textContent = asset === 'USDC' ? '$' : 'X';
  $('pair').className = sell ? 'pair' : 'pair buy'; $('other').className = cfg && z ? '' : 'wait';
  $('order').textContent = sell ? 'The desk is the other side of your swap. It locks its XLM or USDC before you pay. If one side walks away, each side can take its own money back. You need no wallet to try it: any Stellar address and the test ZEC in this page are enough.' : 'The desk is the other side of your swap. You lock your XLM or USDC first and release it once the ZEC is at the shared address. If one side walks away, each side can take its own money back.';
  if (!cfg) { $('other').textContent = offline ? 'Price not available' : 'Loading price…'; $('go').disabled = true; return; }
  const open = sell ? cfg.sellOpen[asset] : cfg.buyOpen;
  $('other').textContent = z ? `${(z / 1e8 * cfg.rate[asset] * (sell ? 1 - cfg.spread : 1 + cfg.spread)).toFixed(asset === 'USDC' ? 4 : 3)}` : 'Enter an amount';
  $('go').disabled = !open || offline; $('go').textContent = open ? 'Start swap' : 'Not available right now';
  $('paused').hidden = open; $('paused').textContent = `This direction is paused. The desk has no ${sell ? asset : 'ZEC'} left right now.`;
}
const clear = () => ['amount', 'target'].forEach(i => { $(i).closest('.field, .sum').classList.remove('bad'); $(i).removeAttribute('aria-invalid'); $(i + 'Error').textContent = ''; });
const wrong = (i, t) => { $(i).closest('.field, .sum').classList.add('bad'); $(i).setAttribute('aria-invalid', 'true'); $(i + 'Error').textContent = t; $(i).focus(); };
document.querySelectorAll('[data-dir]').forEach(b => b.onclick = () => { dir = b.dataset.dir; $('target').value = ''; $('formError').textContent = ''; clear(); form(); });
$('amount').oninput = () => { clear(); form(); }; $('target').oninput = clear; $('asset').onchange = () => { asset = $('asset').value; form(); };
const guard = (btn, out, f) => async e => { e?.preventDefault?.(); btn.disabled = true; out().textContent = ''; try { await f(); } catch (x) { console.error(x); out().textContent = x.message ?? String(x); } finally { btn.disabled = false; if (btn.id === 'go') form(); } };
$('fill').onclick = guard($('fill'), () => $('formError'), async () => { $('target').value = dir === 'sell' ? await wallet() : (await noirConnect()).shieldedAddress; });
$('fillTest').onclick = guard($('fillTest'), () => $('formError'), async () => { $('target').value = (await testWallet()).address; });
$('form').onsubmit = guard($('go'), () => $('formError'), async () => {
  const z = zatoshi(), target = $('target').value.trim(), sell = dir === 'sell'; clear();
  if (!cfg) throw Error('The price is not loaded yet. No swap was started.');
  if (!(z >= cfg.limits.min && z <= cfg.limits.max)) return wrong('amount', `Enter between ${zecText(cfg.limits.min)} and ${zecText(cfg.limits.max)} ZEC.`);
  if (sell ? !StrKey.isValidEd25519PublicKey(target) : !(await core('check_address', NET, target).then(() => true, () => false))) return wrong('target', sell ? 'Enter a Stellar address. It starts with G and has 56 characters.' : `Enter a shielded Zcash address. It starts with ${NET === 'main' ? 'u1' : 'utest1'}.`);
  const funder = sell ? undefined : await wallet(), claimer = sell ? Keypair.random() : null;
  $('go').textContent = sell ? `The desk is locking the ${asset}…` : 'Preparing…';
  try {
    const session = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join(''), mine = await core('create', sell ? 'seller' : 'buyer', session);
    const s = { id: session, direction: dir, asset, zatoshi: z, target, mine: mine.private, claimKey: claimer?.secret(), created: Date.now(), done: {} };
    const r = await api('swaps', { direction: dir, asset, zatoshi: z, hello: mine.hello, payout: sell ? target : undefined, claimer: claimer?.publicKey(), funder });
    Object.assign(s, { hello: r.hello, terms: r.terms, birthday: r.birthday, claimAccount: r.claimAccount });
    await verify(s, sell);
    store(s); show(s.id);
  } finally { form(); }
});

/// Nothing here is taken on trust: the proof, the shared address, every term and the lock itself are checked.
async function verify(s, opened = false) {
  const t = s.terms, sell = s.direction === 'sell', lock = await core('lock', NET, JSON.stringify(s.mine), JSON.stringify(s.hello)), same = (a, b) => a.toLowerCase() === b.toLowerCase().replace('0x', '');
  s.shared = lock.address;
  const [mine, theirs] = sell ? [t.claimPoint, t.refundPoint] : [t.refundPoint, t.claimPoint];
  if (!same(mine, lock.myPoint) || !same(theirs, lock.theirPoint)) throw Error('The offered terms use other keys. Nothing was sent.');
  if (sell && !same(t.payout, s.target)) throw Error('The offered terms pay someone else. Nothing was sent.');
  if (t.token !== stellar.tokens[s.asset]) throw Error('The offered terms use another asset. Nothing was sent.');
  if (!sell && t.funder !== account) throw Error('The offered terms name another account. Nothing was sent.');
  const fair = s.zatoshi / 1e8 * cfg.rate[s.asset], pays = +text(t.amount);
  if (sell ? pays < fair * 0.97 : pays > fair * 1.03) throw Error('The price changed too much. Nothing was sent.');
  if (t.readyBy - now() < 1500 || t.refundAfter - t.readyBy < 3600) throw Error('The offered deadlines are too short. Nothing was sent.');
  // Without an upper limit, a dishonest desk could lock the money for years.
  if (t.refundAfter - now() > 86_400) throw Error('The offered deadlines are too far away. Nothing was sent.');
  s.swapId = await stellar.idOf(t);
  if (opened) {
    // Two independent nodes must show the same lock, with exactly these terms.
    const seen = await Promise.allSettled(stellar.nodes.map(async n => {
      for (let i = 0; ; i++) { const r = await stellar.get(s.swapId, n); if (r.state === 'open') return stellar.same(r.terms, t); if (i === 6) return false; await new Promise(ok => setTimeout(ok, 2000)); }
    }));
    if (seen.some(r => r.status === 'fulfilled' && !r.value) || seen.filter(r => r.value).length < Math.min(2, stellar.nodes.length)) throw Error(`The ${s.asset} is not locked as promised. Nothing was sent.`);
  }
}

// --- one swap ---
const past = t => [['You send', 'You sent'], ['You receive', 'You received'], ['You lock', 'You locked'], ['You release', 'You released'], ['desk confirms', 'desk confirmed'], ['desk sends', 'desk sent'], ['ZEC arrives', 'ZEC arrived'], ['ZEC comes', 'ZEC came']].reduce((x, [a, b]) => x.replace(a + ' ', b + ' ').replace(new RegExp(a + '$'), b), t);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const link = (text, href) => el('a', { href, textContent: text, target: '_blank', rel: 'noopener' });
let busy = false, asking = false, problem = '', lastPoll = 0, info = {}, message = '';
function show(id) { current = id; info = {}; message = problem = ''; history.replaceState(null, '', id ? '#swap-' + id : '#'); $('form').hidden = !!id; $('swap').hidden = !id; if (id) { draw(); poll(); } list(); }

function draw() {
  const s = all()[current]; if (!s) return;
  const sell = s.direction === 'sell', st = info.state ?? 'none', d = s.done, sum = money(s.terms), z = zecText(s.zatoshi), T = s.terms;
  const at = x => new Date(x * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const back = st === 'refunded', got = info.seen ?? { value: 0, confirmations: 0 }, paid = got.value >= s.zatoshi, NEED = cfg?.confirmations ?? 3;
  const rows = sell ? [
    [`The desk locked ${sum} for you`, true, info.openTx && link('Transaction', xlmTx(info.openTx))],
    [`You send ${z} ZEC`, paid || ['ready', 'claimed'].includes(st) || !!d.reclaim, got.txid && link('Shielded transaction', zecTx(got.txid))],
    ['The desk confirms the ZEC', ['ready', 'claimed'].includes(st), paid && st === 'open' ? `${Math.min(got.confirmations, NEED)} of ${NEED} confirmations` : null],
    [`You receive ${sum}`, st === 'claimed', d.claim && link('Transaction', xlmTx(d.claim))],
  ] : [
    [`You lock ${sum}`, st !== 'none', d.open && link('Transaction', xlmTx(d.open))],
    [`The desk sends ${z} ZEC`, paid || !!d.sweep, got.txid && link('Shielded transaction', zecTx(got.txid))],
    [`You release the ${s.asset}`, ['ready', 'claimed'].includes(st), paid && st === 'open' ? `${Math.min(got.confirmations, NEED)} of ${NEED} confirmations` : null],
    ['Your ZEC arrives', !!d.sweep, d.sweep && link('Shielded transaction', zecTx(d.sweep))],
  ];
  if (back) rows.splice(2, 9, ['The swap was called off', true, `The ${s.asset} went back to its owner.`], ...(sell && (paid || d.reclaim) ? [['Your ZEC comes back', !!d.reclaim, d.reclaim && link('Shielded transaction', zecTx(d.reclaim))]] : []));
  const first = rows.findIndex(r => !r[1]), over = first < 0;
  const ol = el('ol', { className: 'progress' }, ...rows.map(([t, ok, more], i) => el('li', { className: ok ? 'done' : i === first ? 'now' : '' }, ok ? past(t) : t, ...(more ? [el('small', {}, more)] : []))));
  const box = el('div');
  const btn = (text, f, cls = 'main') => { const b = el('button', { type: 'button', className: cls, textContent: text }); b.onclick = guard(b, () => ({ set textContent(t) { problem = t; if ($('swapError')) $('swapError').textContent = t; } }), f); return b; };
  // The page redraws while a wallet window is open. The button must stay locked, or people pay twice.
  const ask = (text, f, cls = 'main', wait = 'Confirm in your wallet…') => { const b = btn(asking === text ? wait : text, async () => { asking = text; draw(); try { await f(); } finally { asking = false; draw(); } }, cls); b.disabled = !!asking; return b; };
  const file = () => btn('Save recovery file', async () => { const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(s, null, 2)], { type: 'application/json' })), download: `halfkey-${s.id.slice(0, 8)}.json` }); a.click(); }, 'plain');
  if (sell && st === 'open' && !paid && !d.paid) {
    const late = T.readyBy - now() < 20 * 60;
    if (s.restored) box.append(el('p', {}, 'This swap was opened from a file and no payment has been seen. Paying is switched off here. If you have not paid, start a new swap. If you have, leave this page open.'));
    else if (late) box.append(el('p', {}, 'The time to pay is over. Do not send ZEC to this swap any more. The desk takes its money back and you owe nothing.'));
    else {
      const uri = `zcash:${s.shared}?amount=${z}`, img = el('img', { alt: 'Payment QR code' }); QRCode.toDataURL(uri, { margin: 1, width: 264, errorCorrectionLevel: 'L' }).then(u => img.src = u);
      const copy = (text, what, value) => btn(text, async () => { await navigator.clipboard.writeText(value); message = what + ' copied.'; draw(); }, 'plain');
      box.append(el('div', { className: 'pay' },
        el('h3', {}, 'Save the recovery file first'), el('p', { className: 'hint' }, 'You need it if this browser loses its data. Anyone who has it can act for you in this swap, so keep it private.'), file(),
        el('h3', {}, `Send exactly ${z} ZEC`), el('p', { className: 'hint' }, `From a shielded balance, before ${at(T.readyBy - 20 * 60)}.`),
        el('div', { className: 'qr' }, img, el('div', {}, el('div', { className: 'mono' }, s.shared), copy('Copy address', 'Address', s.shared), copy('Copy amount', 'Amount', z))),
        ...(cfg?.gift ? [ask('Pay with free test ZEC', async () => { const tx = await payFromTestWallet(s.shared, s.zatoshi); update(s.id, x => { x.done.paid = tx; }); message = 'Payment sent.'; }, 'main', 'Paying with test ZEC…')] : []),
        ask('Pay with Noir Wallet', async () => { const w = await noirConnect(); const tx = await w.signAndSendTransaction({ to: s.shared, amount: z, fundingSource: 'shielded' }); update(s.id, x => { x.done.paid = String(tx?.txid ?? tx); }); message = 'Payment sent.'; }, cfg?.gift ? 'plain' : 'main')));
    }
  }
  if (!sell && st === 'none' && (!d.open || now() - (d.openAt ?? 0) > 180)) {
    if (T.readyBy - now() < 20 * 60) box.append(el('p', {}, 'This offer has expired. Nothing was sent.'));
    else if (s.restored) box.append(el('p', {}, 'This swap was opened from a file and nothing is locked yet. Start a new swap instead.'));
    else box.append(ask(`Lock ${sum}`, async () => { if (await wallet() !== T.funder) { account = null; throw Error(`Switch your wallet to ${T.funder}.`); } await verify(s); await viaWallet('open', { swap: T }, h => update(s.id, x => { x.done.open = h; x.done.openAt = now(); })); message = ''; await poll(); }));
  }
  if (!sell && st === 'open') {
    if (paid && got.confirmations >= NEED) box.append(el('p', {}, 'Your browser has seen the ZEC at the shared address. Once you release the money, the desk collects it and your browser moves the ZEC to you.'), ask(`Release the ${s.asset}`, async () => { await viaWallet('set_ready', { id: s.swapId }); await poll(); }));
    if (now() < T.readyBy - 60) box.append(ask(`Call off and take my ${s.asset} back`, () => takeBack(s), 'plain'));
  }
  if (!sell && ['open', 'ready'].includes(st) && now() > T.refundAfter + 30) box.append(ask(`Take my ${s.asset} back`, () => takeBack(s)));
  // The claim needs no permission, so any wallet can send it if the one-off account is unusable.
  if (sell && info.noAccount && !d.claim && ['open', 'ready'].includes(st)) box.append(ask('Collect with my own wallet', async () => { const h = await viaWallet('claim', { id: s.swapId, secret: s.mine.secret }); update(s.id, x => { x.done.claim = h; }); await poll(); }));
  const save = el('div', { className: 'actions' }, ...(over || box.querySelector('.pay') ? [] : [file()]), btn(over ? 'New swap' : 'Leave this swap', async () => show(null), over ? 'main' : 'link leave'));
  $('swap').replaceChildren(el('h2', { textContent: over ? (back ? 'Swap called off' : 'Swap complete') : sell ? `ZEC to ${s.asset}` : `${s.asset} to ZEC` }), ...(over && !back ? [el('p', { className: 'got' }, sell ? 'You received ' + sum : `You received ${z} ZEC, minus the network fee`), el('p', { className: 'mono' }, s.target)] : []), ol, box,
    ...(message ? [el('p', { className: 'hint', role: 'status' }, message)] : []), el('p', { className: 'error', id: 'swapError', role: 'alert', textContent: problem }),
    ...(over ? [] : [el('p', { className: 'hint' }, 'You can close this page and come back in this browser. Your half of the key exists only here, so save the recovery file as well.')]), save);
}
const update = (id, f) => { const s = all()[id]; f(s); store(s); return s; };
async function takeBack(s) { await viaWallet('refund', { id: s.swapId, secret: s.mine.secret }); await poll(); }

async function takeZec(s, to) {
  message = 'Computing the shielded transaction. This takes about half a minute.'; draw();
  const r = await core('sweep', NET, JSON.stringify(s.mine), JSON.stringify(s.hello), await blocks(s.birthday), (await stellar.get(s.swapId)).secret, to);
  await api('zcash/broadcast', { raw: r.raw }); message = ''; return r.txid;
}

async function poll() {
  if (!current || busy) return; busy = true; lastPoll = Date.now(); const id = current; let s = all()[id];
  try {
    const sell = s.direction === 'sell', T = s.terms, state = (await stellar.get(s.swapId)).state;
    const mine = async () => { const r = await core('scan', JSON.stringify(s.mine), JSON.stringify(s.hello), await blocks(s.birthday)), n = r.notes.filter(x => !x.spentIn); return { value: n.reduce((a, x) => a + x.value, 0), confirmations: n.length ? Math.min(...n.map(x => x.confirmations)) : 0, txid: (n[0] ?? r.notes[0])?.txid, tip: r.tip }; };
    const finished = sell ? s.done.claim || s.done.reclaim : s.done.sweep;
    if (id !== current) return;
    info = { ...info, state };
    if (info.last !== state) { info.last = state; message = ''; }
    // A lagging node may answer with an older tip. Never step back.
    if (state !== 'none' && !finished) { const m = await mine(); if (m.tip >= (info.seen?.tip ?? 0)) info.seen = m; }
    info.openTx ??= (await api('swaps/' + id).catch(() => null))?.tx?.open;
    if (id !== current) return; draw();
    if (sell && !s.done.claim && (state === 'ready' || (state === 'open' && now() > T.readyBy + 5 && info.seen.value >= s.zatoshi)) && now() < T.refundAfter - 300) {
      // Signed here and sent straight to public nodes. The desk learns the secret from the chain, like everyone else.
      const tx = await stellar.call(s.claimAccount, 'claim', { id: s.swapId, secret: s.mine.secret }).catch(e => { if (/not found/i.test(e.message)) { info.noAccount = true; } throw e; });
      tx.sign(Keypair.fromSecret(s.claimKey)); const h = await stellar.send(tx).catch(e => { if (/txInsufficientBalance/.test(e.message)) { info.noAccount = true; throw Error('The fee account of this swap ran out of XLM. Collect with your own wallet instead.'); } throw e; });
      s = update(id, x => { x.done.claim = h; }); info.state = 'claimed';
    } else if (!sell && state === 'claimed' && !s.done.sweep) { const tx = await takeZec(s, s.target); update(id, x => { x.done.sweep = tx; }); }
    else if (sell && state === 'refunded' && info.seen?.value && info.seen.confirmations && !s.done.reclaim) {
      const to = s.returnTo ?? prompt('The swap was called off. Enter a shielded Zcash address (u1…) for your ZEC:')?.trim();
      if (to) { await core('check_address', NET, to); update(id, x => { x.returnTo = to; }); const tx = await takeZec(s, to); update(id, x => { x.done.reclaim = tx; }); }
    }
    if (id === current) { draw(); list(); }
  } catch (e) { console.error(e); if ($('swapError')) $('swapError').textContent = e.message; }
  finally { busy = false; }
}
setInterval(() => { if (!hidden() || Date.now() - lastPoll > 20_000) poll(); }, 7000);

function list() {
  const rows = Object.values(all()).filter(s => s.id !== current).sort((a, b) => b.created - a.created); $('mine').hidden = !rows.length;
  $('list').replaceChildren(...rows.map(s => el('li', {}, el('span', {}, `${zecText(s.zatoshi)} ZEC ${s.direction === 'sell' ? 'to' : 'from'} ${money(s.terms)}, ${new Date(s.created).toLocaleString()}`), el('button', { type: 'button', className: 'plain', textContent: 'Open', onclick: () => { show(s.id); scrollTo(0, 0); } }))));
}

// --- hide the IP address ---
form(); $('hide').checked = hidden();
const nymText = t => { $('nymState').textContent = t; };
$('hide').onchange = async () => { await hide($('hide').checked, nymText).catch(() => {}); await load(); };
if (hidden()) await hide(true, nymText).catch(() => {});

$('contract').href = `${stellar.explorer}/contract/${CONTRACT}`;
const short = h => h.slice(0, 6) + '…' + h.slice(-4);
const groups = Map.groupBy(runs, r => r[0].split(': ')[0]);
$('txs').append(...[...groups].map(([title, txs]) => el('div', { className: 'run' }, el('h3', {}, title), el('ul', {}, ...txs.map(([what, net, h]) => el('li', {}, what.split(': ')[1], el('div', {}, net === 'zec' ? 'Zcash' : 'Stellar', el('span', { className: 'mono' }, link(short(h), (net === 'zec' ? zecTx : xlmTx)(h))))))))));
const OFFLINE = 'The desk cannot be reached right now. No swap was started. This page keeps trying.';
const load = async () => {
  try { const c = await api('config'); if (c.contract !== CONTRACT) throw Error('The desk uses another contract.'); cfg = c; offline = false; if ($('formError').textContent === OFFLINE) $('formError').textContent = ''; }
  catch (e) { console.error(e); offline = true; $('formError').textContent = OFFLINE; }
  document.body.classList.toggle('test', cfg?.net === 'test');
  if ($('go').textContent.endsWith('…')) return; // a swap is being set up
  form();
};
// A file from someone else could name their address, so a restored swap never asks for money.
$('restore').onclick = () => $('restoreFile').click();
$('restoreFile').onchange = guard($('restore'), () => $('formError'), async () => {
  const file = $('restoreFile').files[0]; $('restoreFile').value = ''; if (!file) return;
  const s = await file.text().then(JSON.parse).catch(() => null);
  if (!/^[0-9a-f]{32}$/.test(s?.id ?? '') || !['sell', 'buy'].includes(s.direction) || !s.mine?.secret || !s.hello || !s.terms || !s.swapId || !Number.isInteger(s.zatoshi)) throw Error('This is not a Halfkey recovery file.');
  if (!all()[s.id]) store({ ...s, done: s.done ?? {}, restored: true });
  show(s.id);
});
await load(); setInterval(load, 60_000); setInterval(() => { if (offline) load(); }, 10_000);
const open = location.hash.match(/^#swap-([0-9a-f]{32})$/)?.[1]; if (open && all()[open]) show(open); else list();
