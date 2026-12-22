// node make-contract.mjs <wasm> <network> <contract id>: writes contract.json with the interface taken from the program itself
import fs from 'node:fs'; import { contract as C } from '@stellar/stellar-sdk';
const [, , wasm, net, address] = process.argv, spec = C.Spec.fromWasm(fs.readFileSync(wasm)).entries.map(e => e.toXDR('base64'));
fs.writeFileSync(new URL('./contract.json', import.meta.url), JSON.stringify({ net, address, spec }, null, 1));
