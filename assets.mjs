import { createHash } from 'node:crypto';

const evm = '0xC2831AcfcE6C4F20973e620ACe4154D1f258BC87';
const tron = 'TQG4XJvyyKazfQNG7cg2C1HCyNEwhhyLcc';
const gram = 'UQBCw9nybXmnFTLOz0vLsJOnkyijHPyxa9SuaYG0AVxzxPWT';
export const networks = {
  eth: { name: 'Ethereum', account: 'https://etherscan.io/address/', tx: 'https://etherscan.io/tx/' },
  bsc: { name: 'BNB Smart Chain', account: 'https://bscscan.com/address/', tx: 'https://bscscan.com/tx/' },
  tron: { name: 'TRON', account: 'https://tronscan.org/#/address/', tx: 'https://tronscan.org/#/transaction/' },
  ton: { name: 'TON', account: 'https://tonviewer.com/', tx: 'https://tonviewer.com/transaction/' }
};
export const assets = {
  'usdt-eth': { network: 'eth', symbol: 'USDT', decimals: 6, seed: evm, contract: '0xdac17f958d2ee523a2206206994597c13d831ec7' },
  'usdt-bsc': { network: 'bsc', symbol: 'USDT', decimals: 18, seed: evm, contract: '0x55d398326f99059ff775485246999027b3197955' },
  'usdt-trx': { network: 'tron', symbol: 'USDT', decimals: 6, seed: tron, contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
  trx: { network: 'tron', symbol: 'TRX', decimals: 6, seed: tron },
  ton: { network: 'ton', symbol: 'GRAM', decimals: 9, seed: gram },
  eth: { network: 'eth', symbol: 'ETH', decimals: 18, seed: evm },
  bnb: { network: 'bsc', symbol: 'BNB', decimals: 18 },
  'usdt-ton': { network: 'ton', symbol: 'USDT', decimals: 6 }
};
export const label = id => assets[id].symbol + ' · ' + networks[assets[id].network].name;
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const sha = bytes => createHash('sha256').update(bytes).digest();
const check = bytes => sha(sha(bytes)).subarray(0, 4);

export function tronAddress(input) {
  if (typeof input !== 'string') return null;
  if (/^41[0-9a-f]{40}$/i.test(input)) {
    const body = Buffer.from(input, 'hex');
    let n = BigInt('0x' + Buffer.concat([body, check(body)]).toString('hex'));
    let out = '';
    while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
    return out;
  }
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(input)) return null;
  let n = 0n;
  for (const c of input) n = n * 58n + BigInt(alphabet.indexOf(c));
  const bytes = Buffer.from(n.toString(16), 'hex');
  if (bytes.length !== 25 || bytes[0] !== 65 || !check(bytes.subarray(0,21)).equals(bytes.subarray(21))) return null;
  return input;
}

export function evmAddress(input) {
  return typeof input === 'string' && /^0x[0-9a-f]{40}$/i.test(input) ? input.toLowerCase() : null;
}
