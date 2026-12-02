import { setTimeout as sleep } from 'node:timers/promises';
import { assets, evmAddress, networks, tronAddress } from './assets.mjs';
import { escapeHtml, friendly, raw, short } from './wallets.mjs';
import { etherscanHistory, usesEtherscan } from './etherscan.mjs';

const overlap = 3600;
const clock = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow' });

export function formatUnits(value, decimals) {
  const units = BigInt(value);
  const divisor = 10n ** BigInt(decimals);
  const fraction = String(units % divisor).padStart(decimals, '0').replace(/0+$/, '');
  return (units / divisor).toLocaleString('ru-RU') + (fraction ? ',' + fraction : '');
}

function event(w, hash, index, at, from, to, units, refund = false) {
  if (!from || !to || from === to || (from !== w.address && to !== w.address)) return null;
  if (!/^\d+$/.test(String(units)) || BigInt(units) === 0n) return null;
  if (!/^(?:0x)?[0-9a-f]{64}$/i.test(hash) || !Number.isSafeInteger(at)) throw Error('Некорректная запись истории');
  return { id: hash + ':' + index, hash, at, incoming: to === w.address,
    peer: to === w.address ? from : to, units: String(units), refund };
}

export function notice(w, e) {
  const asset = assets[w.asset];
  const network = networks[asset.network];
  const title = e.incoming ? '🟢  Поступление' : '🟠  Списание';
  return {
    text: '<b>' + title + (e.refund ? ' · возврат' : '') + '</b>\n<b>' + (e.incoming ? '+' : '−') +
      formatUnits(e.units, asset.decimals) + ' ' + asset.symbol + '</b>\n\n' +
      'Кошелёк  ·  <b>' + escapeHtml(w.name) + '</b>  ·  <code>' + short(w.address) + '</code>\n' +
      (e.incoming ? 'Отправитель' : 'Получатель') + '\n<code>' + escapeHtml(e.peer) + '</code>\n\n' +
      network.name + '  ·  ' + clock.format(e.at * 1000) + ' МСК',
    reply_markup: { inline_keyboard: [[{ text: 'Посмотреть транзакцию ↗', url: network.tx + e.hash }]] }
  };
}

export function evmEvents(w, tx) {
  if (String(tx.receipt_status) !== '1' && tx.receipt_status !== '0x1') return [];
  const contract = assets[w.asset].contract;
  const movements = contract ? tx.erc20_transfers : tx.native_transfers;
  if (!Array.isArray(movements)) throw Error('Moralis вернул неполную историю');
  const at = Math.floor(Date.parse(tx.block_timestamp) / 1000);
  const hits = [];
  const copies = new Map();
  for (const t of movements) {
    if (contract && evmAddress(t.address) !== contract) continue;
    const from = evmAddress(t.from_address), to = evmAddress(t.to_address);
    const key = [from, to, t.value].join(':');
    const count = copies.get(key) || 0;
    copies.set(key, count + 1);
    const id = contract && t.log_index != null ? 'log:' + t.log_index : key + ':' + count;
    const movement = event(w, tx.hash, id, at, from, to, t.value);
    if (movement) hits.push(movement);
  }
  return hits;
}

export function tronEvents(w, endpoint, row, occurrences) {
  const at = Math.floor(row.block_timestamp / 1000);
  if (endpoint === 'transactions/trc20') {
    if (row.type !== 'Transfer' || row.token_info?.address !== assets['usdt-trx'].contract) return [];
    // TronGrid does not always return a log index. Count identical events within each transaction.
    const key = [row.transaction_id, row.from, row.to, row.value].join(':');
    const count = occurrences.get(key) || 0;
    occurrences.set(key, count + 1);
    return [event(w, row.transaction_id, row.event_index ?? key + ':' + count, at,
      tronAddress(row.from), tronAddress(row.to), row.value)].filter(Boolean);
  }
  if (endpoint === 'internal-transactions') {
    if (!row.data || row.data.rejected || !row.data.call_value?._) return [];
    return [event(w, row.tx_id, row.internal_tx_id, at, tronAddress(row.from_address),
      tronAddress(row.to_address), row.data.call_value._)].filter(Boolean);
  }
  const hits = [];
  for (const [i, c] of row.raw_data.contract.entries()) {
    if (row.ret?.[i]?.contractRet !== 'SUCCESS') continue;
    if (c.type !== 'TransferContract' && c.type !== 'TriggerSmartContract' && c.type !== 'CreateSmartContract') continue;
    const v = c.parameter.value;
    const to = v.to_address || v.contract_address || v.new_contract?.contract_address;
    const value = v.amount ?? v.call_value ?? v.new_contract?.call_value;
    const movement = event(w, row.txID, i, at, tronAddress(v.owner_address), tronAddress(to), value);
    if (movement) hits.push(movement);
  }
  return hits;
}

export function gramEvents(w, tx) {
  if (tx.emulated || raw(tx.account) !== raw(w.address)) return [];
  const hits = [];
  const returned = tx.description?.bounce?.type === 'ok';
  for (const m of [tx.in_msg, ...(tx.out_msgs ?? [])]) {
    if (!m?.source || !m.destination || !m.value) continue;
    // A rejected, bounced inbound message did not settle on this account.
    if (returned && (m === tx.in_msg || m.bounced)) continue;
    const source = raw(m.source), dest = raw(m.destination);
    if (!source || !dest) continue;
    const hash = Buffer.from(tx.hash, 'base64').toString('hex');
    const movement = event(w, hash, m.hash, tx.now, friendly(source), friendly(dest), m.value, m.bounced === true);
    if (movement) hits.push(movement);
  }
  return hits;
}

async function get(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw Error(url.host + ' HTTP ' + res.status);
  // Some providers encode on-chain integer amounts as bare JSON numbers.
  return JSON.parse(await res.text(), (_, v, ctx) =>
    typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v) ? ctx.source : v);
}

let lastTron = 0;
async function* tronHistory(w, since, until) {
  const endpoints = w.asset === 'trx' ? ['transactions', 'internal-transactions'] : ['transactions/trc20'];
  const headers = process.env.TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': process.env.TRONGRID_API_KEY } : {};
  for (const path of endpoints) {
    const url = new URL('https://api.trongrid.io/v1/accounts/' + w.address + '/' + path);
    url.search = new URLSearchParams({ only_confirmed: true, min_timestamp: since * 1000,
      max_timestamp: until * 1000 + 999, order_by: 'block_timestamp,asc', limit: 200 });
    if (w.asset === 'usdt-trx') url.searchParams.set('contract_address', assets[w.asset].contract);
    const occurrences = new Map();
    const cursors = new Set();
    for (;;) {
      await sleep(Math.max(0, lastTron + 1500 - Date.now()));
      lastTron = Date.now();
      const page = await get(url, headers);
      if (!page.success || !Array.isArray(page.data)) throw Error('TronGrid вернул неполную историю');
      yield page.data.flatMap(row => tronEvents(w, path, row, occurrences));
      const next = page.meta?.fingerprint;
      if (!next) break;
      if (cursors.has(next)) throw Error('TronGrid повторил страницу');
      cursors.add(next);
      url.searchParams.set('fingerprint', next);
    }
  }
}

async function* evmHistory(w, since, until, cache) {
  if (!process.env.MORALIS_API_KEY) throw Error('Нужен MORALIS_API_KEY');
  const url = new URL('https://deep-index.moralis.io/api/v2.2/wallets/' + w.address + '/history');
  url.search = new URLSearchParams({ chain: assets[w.asset].network, from_date: since, to_date: until,
    include_internal_transactions: true, order: 'ASC', limit: 100 });
  const cursors = new Set();
  for (;;) {
    const key = url.href;
    const page = cache.get(key) || await get(url, { 'X-API-Key': process.env.MORALIS_API_KEY });
    if (!Array.isArray(page.result)) throw Error('Moralis вернул неполную историю');
    if (cache.size < 100) cache.set(key, page);
    yield page.result.flatMap(tx => evmEvents(w, tx));
    if (!page.cursor) break;
    if (cursors.has(page.cursor)) throw Error('Moralis повторил страницу');
    cursors.add(page.cursor);
    url.searchParams.set('cursor', page.cursor);
  }
}

async function* gramHistory(w, since, until, ton) {
  for (let offset = 0; ; offset += 100) {
    const page = await ton('transactions', { account: w.address, start_utime: since, end_utime: until,
      sort: 'asc', limit: 100, offset });
    if (!Array.isArray(page.transactions)) throw Error('TON Center вернул неполную историю');
    yield page.transactions.flatMap(tx => gramEvents(w, tx));
    if (page.transactions.length < 100) break;
  }
}

export async function scanNetwork(w, save, until, ton, cache) {
  const since = Math.max(w.since, w.checked - overlap);
  const network = assets[w.asset].network;
  const pages = network === 'ton' ? gramHistory(w, since, until, ton) : network === 'tron'
    ? tronHistory(w, since, until) : usesEtherscan(network)
      ? etherscanHistory(w, since, until, cache, event) : evmHistory(w, since, until, cache);
  for await (const events of pages) {
    for (const e of events) {
      if (e.at < since || e.at > until || w.seen[e.id] || w.pending[e.id]) continue;
      w.pending[e.id] = e;
    }
    if (events.length) save();
  }
  w.checked = until;
  for (const [id, at] of Object.entries(w.seen)) if (at < until - overlap) delete w.seen[id];
  save();
}

export async function deliverNetwork(w, save, send) {
  for (const e of Object.values(w.pending).sort((a,b) => a.at - b.at)) {
    await send(notice(w, e));
    w.seen[e.id] = e.at;
    delete w.pending[e.id];
    save();
  }
}
