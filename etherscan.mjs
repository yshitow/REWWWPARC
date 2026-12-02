import { setTimeout as sleep } from 'node:timers/promises';
import { assets, evmAddress } from './assets.mjs';

const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pageSize = 100;
let lastRequest = 0;

export function usesEtherscan(network) {
  return network === 'eth' || (network === 'bsc' && process.env.BSC_PROVIDER === 'etherscan');
}

export function keyFor(network) {
  if (usesEtherscan(network)) return 'ETHERSCAN_API_KEY';
  return network === 'bsc' ? 'MORALIS_API_KEY' : null;
}

async function request(chainid, params) {
  const key = process.env.ETHERSCAN_API_KEY;
  if (!key) throw Error('Нужен ETHERSCAN_API_KEY');
  await sleep(Math.max(0, lastRequest + 550 - Date.now()));
  lastRequest = Date.now();
  const url = new URL('https://api.etherscan.io/v2/api');
  url.search = new URLSearchParams({ chainid, ...params, apikey: key });
  const response = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: 'error' });
  if (!response.ok) throw Error('Etherscan HTTP ' + response.status);
  const body = await response.json();
  if (body.status === '1' || (body.jsonrpc === '2.0' && body.result != null)) return body.result;
  if (Array.isArray(body.result) && body.result.length === 0 && /^no (transactions|records|logs) found/i.test(body.message)) return [];
  const detail = String(body.result || body.error?.message || body.message).replaceAll(key, '***').slice(0, 180);
  throw Error('Etherscan: ' + detail);
}

async function block(chain, params, cache, api) {
  const key = chain + ':' + JSON.stringify(params);
  if (!cache.has(key)) {
    const result = await api(chain, params);
    if (!/^(\d+|0x[\da-f]+)$/i.test(result) || !Number.isSafeInteger(Number(result))) throw Error('Etherscan: неверный номер блока');
    cache.set(key, Number(result));
  }
  return cache.get(key);
}

// Fix the block range for pagination. Split dense ranges before reaching the API result-window limit.
async function* records(chain, params, start, end, api) {
  const logs = params.module === 'logs';
  const range = logs ? { fromBlock: start, toBlock: end } : { startblock: start, endblock: end, sort: 'asc' };
  for (let page = 1; ; page++) {
    const rows = await api(chain, { ...params, ...range, page, offset: pageSize });
    if (!Array.isArray(rows)) throw Error('Etherscan: неполный ответ истории');
    if (page === 1 && rows.length === pageSize && start < end) {
      const mid = Math.floor((start + end) / 2);
      yield* records(chain, params, start, mid, api);
      yield* records(chain, params, mid + 1, end, api);
      return;
    }
    yield rows;
    if (rows.length < pageSize) return;
  }
}

export async function* etherscanHistory(w, since, until, cache, event, api = request) {
  const asset = assets[w.asset];
  const chain = asset.network === 'eth' ? '1' : '56';
  const start = await block(chain, { module: 'block', action: 'getblocknobytime',
    timestamp: Math.max(1, since - 120), closest: 'before' }, cache, api);
  const end = await block(chain, { module: 'proxy', action: 'eth_blockNumber' }, cache, api);
  if (end < start) throw Error('Etherscan: индекс блоков ещё не готов');
  const topic = '0x' + w.address.slice(2).padStart(64, '0');
  const sources = asset.contract
    ? [1, 2].map(n => ({ module: 'logs', action: 'getLogs', address: asset.contract, topic0: transferTopic,
        ['topic' + n]: topic, ['topic0_' + n + '_opr']: 'and' }))
    : ['txlist', 'txlistinternal'].map(action => ({ module: 'account', action, address: w.address }));
  const copies = new Map();
  for (const source of sources) {
    for await (const rows of records(chain, source, start, end, api)) {
      const hits = [];
      for (const row of rows) {
        const at = Number(row.timeStamp);
        if (!Number.isSafeInteger(at)) throw Error('Etherscan: некорректное время операции');
        if (at < since || at > until) continue;
        let movement;
        if (asset.contract) {
          if (evmAddress(row.address) !== asset.contract || row.topics?.[0] !== transferTopic || row.removed === true) continue;
          if (row.topics.length !== 3 || !row.topics.slice(1).every(t => /^0x0{24}[a-f0-9]{40}$/i.test(t)) ||
              !/^0x[0-9a-f]{64}$/i.test(row.data) || !/^0x[0-9a-f]*$/i.test(row.logIndex)) throw Error('Etherscan: неверный формат Transfer');
          const [from, to] = row.topics.slice(1).map(t => evmAddress('0x' + t.slice(-40)));
          const index = row.logIndex === '0x' ? 0 : BigInt(row.logIndex);
          movement = event(w, row.transactionHash, 'log:' + index, at, from, to, String(BigInt(row.data)));
        } else {
          if (row.isError !== '0' || row.txreceipt_status === '0' || row.errCode) continue;
          if (['delegatecall', 'callcode', 'staticcall'].includes(row.type?.toLowerCase())) continue;
          const from = evmAddress(row.from), to = evmAddress(row.to || row.contractAddress);
          const leg = [from, to, row.value].join(':');
          const key = row.hash + ':' + leg;
          const count = copies.get(key) || 0;
          copies.set(key, count + 1);
          // Keep the transfer IDs already used by the previous Moralis-based release.
          movement = event(w, row.hash, leg + ':' + count, at, from, to, row.value);
        }
        if (movement) hits.push(movement);
      }
      yield hits;
    }
  }
}
