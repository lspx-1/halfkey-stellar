// Everything that talks to Stellar, shared by the desk and the browser.
import { Account, Address, Asset, BASE_FEE, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder, contract as C, rpc, scValToNative } from '@stellar/stellar-sdk';

export { Keypair, StrKey };
export const NETS = {
  main: {
    passphrase: Networks.PUBLIC, explorer: 'https://stellar.expert/explorer/public', usdc: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    rpcs: ['https://mainnet.sorobanrpc.com', 'https://rpc.lightsail.network', 'https://soroban-rpc.mainnet.stellar.gateway.fm'],
  },
  test: { passphrase: Networks.TESTNET, explorer: 'https://stellar.expert/explorer/testnet', usdc: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5', rpcs: ['https://soroban-testnet.stellar.org'] },
};
export const STATES = ['none', 'open', 'ready', 'claimed', 'refunded'], UNIT = 10_000_000;
export const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join(''), bytes = h => Buffer.from(h.replace(/^0x/, ''), 'hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
/// 12345678n -> "1.2345678"
export const text = v => { const s = BigInt(v).toString().padStart(8, '0'); return (s.slice(0, -7) + '.' + s.slice(-7)).replace(/\.?0+$/, ''); };

export class Stellar {
  constructor(net, { address, spec }) {
    Object.assign(this, NETS[net], { address, spec: new C.Spec(spec) });
    this.nodes = this.rpcs.map(u => new rpc.Server(u));
    this.assets = { XLM: Asset.native(), USDC: new Asset('USDC', this.usdc) };
    this.tokens = Object.fromEntries(Object.entries(this.assets).map(([k, a]) => [k, a.contractId(this.passphrase)]));
  }
  symbol(token) { return Object.keys(this.tokens).find(k => this.tokens[k] === token); }
  /// Terms travel as plain JSON; the contract wants typed values.
  native(t) { return { funder: t.funder, payout: t.payout, token: t.token, amount: BigInt(t.amount), claim_point: bytes(t.claimPoint), refund_point: bytes(t.refundPoint), ready_by: BigInt(t.readyBy), refund_after: BigInt(t.refundAfter), salt: bytes(t.salt) }; }
  plain(s) { return { funder: s.funder, payout: s.payout, token: s.token, amount: String(s.amount), claimPoint: hex(s.claim_point), refundPoint: hex(s.refund_point), readyBy: Number(s.ready_by), refundAfter: Number(s.refund_after), salt: hex(s.salt) }; }
  same(a, b) { const n = x => JSON.stringify(this.plain(this.native(x))); return n(a) === n(b); }

  async simulate(op, node = this.nodes[0]) {
    const tx = new TransactionBuilder(new Account(this.usdc, '0'), { fee: BASE_FEE, networkPassphrase: this.passphrase }).addOperation(op).setTimeout(60).build();
    const r = await node.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(r)) throw explain(r.error);
    return r.result.retval;
  }
  op(fn, args) { return new Contract(this.address).call(fn, ...this.spec.funcArgsToScVals(fn, args)); }
  async read(fn, args, node) { const r = this.spec.funcResToNative(fn, await this.simulate(this.op(fn, args), node)); return r?.unwrap ? r.unwrap() : r; }
  async idOf(t, node) { return hex(await this.read('id_of', { swap: this.native(t) }, node)); }
  /// { state, terms, secret } or state "none"
  async get(id, node) {
    const r = await this.read('get', { id: bytes(id) }, node);
    return r ? { state: STATES[r.state], terms: this.plain(r.swap), secret: r.secret ? hex(r.secret) : null } : { state: 'none', terms: null, secret: null };
  }
  async balance(symbol, who) {
    try { return BigInt(scValToNative(await this.simulate(new Contract(this.tokens[symbol]).call('balance', new Address(who).toScVal())))); }
    catch (e) { if (/trustline|does not exist/i.test(e.message)) return 0n; throw e; }
  }

  /// Builds a transaction. Contract calls are simulated first, so a call that would fail never gets signed.
  async build(source, ops, { fee = 20_000, node = this.nodes[0], timeout = 120 } = {}) {
    const b = new TransactionBuilder(await node.getAccount(source), { fee: String(fee), networkPassphrase: this.passphrase });
    for (const o of [ops].flat()) b.addOperation(o);
    const tx = b.setTimeout(timeout).build();
    if (Array.isArray(ops)) return tx;
    const r = await node.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(r)) throw explain(r.error);
    return rpc.assembleTransaction(tx, r).build();
  }
  call(source, fn, args, o) {
    const a = { ...args }; if (a.id) a.id = bytes(a.id); if (a.secret) a.secret = bytes(a.secret); if (a.swap) a.swap = this.native(a.swap);
    return this.build(source, this.op(fn, a), o);
  }
  parse(xdr) { return TransactionBuilder.fromXDR(xdr, this.passphrase); }
  /// Sends the same signed transaction to every node until one of them reports it in a ledger.
  async send(tx) {
    const hash = hex(tx.hash()), end = Date.now() + 130_000; let last;
    const push = () => Promise.allSettled(this.nodes.map(n => n.sendTransaction(tx)));
    const first = await push(), bad = first.filter(x => x.status === 'fulfilled' && x.value.status === 'ERROR');
    if (bad.length === first.length) throw Error(`Stellar rejected the transaction: ${bad[0].value.errorResult?.result().switch().name ?? 'unknown reason'}`);
    if (first.every(x => x.status === 'rejected')) throw Error('No Stellar node accepted the transaction.');
    for (let i = 1; Date.now() < end; i++) {
      await sleep(1500);
      for (const n of this.nodes) {
        const r = await n.getTransaction(hash).catch(e => { last = e; });
        if (r?.status === 'SUCCESS') return hash;
        if (r?.status === 'FAILED') throw Error(`The Stellar transaction failed: ${hash}`);
      }
      if (i % 6 === 0) await push();
    }
    throw Error(`The transaction did not arrive in a ledger. ${last?.message ?? ''}`);
  }
  async exists(who) { try { await this.nodes[0].getAccount(who); return true; } catch (e) { if (/not found/i.test(e.message)) return false; throw e; } }

  /// A one-off account that pays the fee of the user's own claim. The desk owns it and adds the user's
  /// key as a signer, so the desk gets the reserve back later. If the desk interferes, the claim can
  /// still be sent from any other account.
  claimAccount(desk, account, user, xlm = '1.8') {
    return this.build(desk, [Operation.createAccount({ destination: account, startingBalance: xlm }), Operation.setOptions({ source: account, signer: { ed25519PublicKey: user, weight: 1 } })]);
  }
  closeAccount(account, desk, user) {
    return this.build(account, [Operation.setOptions({ signer: { ed25519PublicKey: user, weight: 0 } }), Operation.accountMerge({ destination: desk })]);
  }
  trust(who, symbol) { return this.build(who, [Operation.changeTrust({ asset: this.assets[symbol] })]); }
}
const REASONS = { 1: 'the terms are not valid', 2: 'the swap is not in the right state', 3: 'this is not possible at this time', 4: 'the secret does not match' };
function explain(e) {
  const m = String(e), c = m.match(/Error\(Contract, #(\d+)\)/)?.[1];
  if (/balance is not sufficient|resulting balance is not within|InsufficientBalance/i.test(m) || c === '10') return Error('The balance is too low for this.');
  if (/trustline/i.test(m) || c === '13') return Error('This account cannot hold the asset yet. Add a trustline first.');
  if (c === '6') return Error('This account does not exist on Stellar yet.');
  return Error(REASONS[c] ? `The contract refused: ${REASONS[c]}.` : m.split('\n')[0].slice(0, 200));
}
