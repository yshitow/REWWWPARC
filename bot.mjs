import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { escapeHtml, friendly, keyboard, manage, menu, migrate, raw, short, wallet } from './wallets.mjs';
import { assets, networks } from './assets.mjs';
import { scanNetwork, deliverNetwork, formatUnits } from './history.mjs';
import { keyFor } from './etherscan.mjs';
export { wallet };
export const master = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
const interval = 20_000;
const overlap = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const clock = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow'
});

const masterRaw = raw(master);

export function amount(units) {
  return formatUnits(units, 6);
}

export function card(row, watch = { address: wallet, name: 'Основной' }) {
  const ownerRaw = raw(watch.address);
  if (row.transaction_aborted !== false || row.jetton_master?.toLowerCase() !== masterRaw) return null;
  const source = row.source?.toLowerCase();
  const destination = row.destination?.toLowerCase();
  if (source !== ownerRaw && destination !== ownerRaw) return null;
  if (source === destination || !/^\d+$/.test(row.amount) || BigInt(row.amount) === 0n) return null;
  const incoming = destination === ownerRaw;
  const peer = incoming ? source : destination;
  if (!/^-?\d+:[a-f0-9]{64}$/.test(peer)) throw new Error('TON Center вернул некорректный адрес');
  const peerAddress = friendly(peer);
  const title = incoming ? '🟢  Поступление' : '🟠  Списание';
  const sum = (incoming ? '+' : '−') + amount(row.amount);
  const hash = Buffer.from(row.transaction_hash, 'base64').toString('hex');
  if (hash.length !== 64) throw new Error('TON Center вернул некорректный хеш');
  return {
    text: '<b>' + title + '</b>\n<b>' + sum + ' USDT</b>\n\n' +
      'Кошелёк  ·  <b>' + escapeHtml(watch.name) + '</b>  ·  <code>' + short(watch.address) + '</code>\n' +
      (incoming ? 'Отправитель' : 'Получатель') + '\n<code>' + peerAddress + '</code>\n\n' +
      'TON  ·  ' + clock.format(row.transaction_now * 1000) + ' МСК',
    reply_markup: { inline_keyboard: [[{ text: 'Посмотреть транзакцию ↗', url: 'https://tonviewer.com/transaction/' + hash }]] }
  };
}

export function credited(row, trace) {
  if (!trace || trace.is_incomplete || trace.trace_info?.trace_state !== 'complete') return undefined;
  const transfer = trace.transactions?.[row.transaction_hash];
  if (!transfer || typeof transfer.description?.aborted !== 'boolean') return undefined;
  if (transfer.description.aborted) return false;
  const message = transfer.out_msgs?.find(m => m.opcode === '0x178d4519');
  if (!message) return false;
  const receipt = Object.values(trace.transactions).find(tx => tx.in_msg?.hash === message.hash);
  if (typeof receipt?.description?.aborted !== 'boolean') return undefined;
  return !receipt.description.aborted && !receipt.in_msg.bounced;
}

let lastTonRequest = 0;
export async function ton(endpoint, params) {
  await sleep(Math.max(0, lastTonRequest + 1200 - Date.now()));
  lastTonRequest = Date.now();
  const url = new URL('https://toncenter.com/api/v3/' + endpoint);
  url.search = new URLSearchParams(params);
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error('TON Center HTTP ' + res.status);
  return res.json();
}

// Keep a rolling overlap for late indexing and an independent durable delivery queue.
export async function scan(state, save, query = ton, until = now()) {
  const since = Math.max(state.since, state.checked - overlap);
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const page = await query('jetton/transfers', {
      owner_address: state.address || wallet, jetton_master: master, start_utime: since, end_utime: until,
      sort: 'asc', limit, offset
    });
    if (!Array.isArray(page.jetton_transfers)) throw new Error('TON Center вернул неполную историю');
    for (const row of page.jetton_transfers) {
      const id = row.transaction_hash;
      if (state.seen[id] || state.pending[id] || row.transaction_now < state.since || !card(row, state.address ? state : undefined)) continue;
      state.pending[id] = row;
    }
    save();
    if (page.jetton_transfers.length < limit) break;
  }
  state.checked = until;
  for (const [id, stamp] of Object.entries(state.seen)) {
    if (stamp < until - overlap) delete state.seen[id];
  }
  save();
}

export async function deliver(state, save, send, query = ton) {
  const rows = Object.values(state.pending).sort((a, b) => a.transaction_now - b.transaction_now);
  for (const row of rows) {
    const result = await query('traces', { trace_id: row.trace_id, limit: 1 });
    const ok = credited(row, result.traces?.[0]);
    if (ok === undefined) continue;
    if (ok) await send(card(row, state.address ? state : undefined));
    delete state.pending[row.transaction_hash];
    state.seen[row.transaction_hash] = row.transaction_now;
    save();
  }
}

async function main() {
  const token = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
  if (!/^\d+:[\w-]{25,}$/.test(token || '')) throw new Error('Проверьте токен Telegram-бота.');
  const botId = token.split(':')[0];
  const dataDir = join(process.env.TON_WATCH_DATA_DIR || process.env.DATA_DIR || '/app/data', botId);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lock = createServer(socket => socket.end());
  const lockName = process.platform === 'win32' ? '\\\\.\\pipe\\ton-watch-' + botId :
    process.platform === 'linux' ? '\0ton-watch-' + botId : join(tmpdir(), 'ton-watch-' + botId + '.sock');
  await new Promise((ok, fail) => {
    lock.once('error', () => fail(new Error('Уже открыто другое окно бота или недоступна локальная блокировка.')));
    lock.listen(lockName, ok);
  });
  const file = join(dataDir, 'state.json');
  const state = migrate(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { chat: null, offset: 0 });
  function save() {
    writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600, flush: true });
    renameSync(file + '.tmp', file);
  }
  save();
  async function telegram(method, payload = {}) {
    const res = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(40_000)
    });
    const data = await res.json();
    if (!data.ok) {
      if (data.parameters?.retry_after) await sleep(data.parameters.retry_after * 1000);
      throw new Error('Telegram ' + method + ' · ' + (data.error_code || res.status));
    }
    return data.result;
  }
  const me = await telegram('getMe');
  const pairing = randomBytes(18).toString('base64url');
  console.log('\nWallet Watch  /  Telegram\n');
  if (!state.chat) console.log('Откройте личную ссылку и нажмите «Старт».\nhttps://t.me/' + me.username + '?start=' + pairing + '\n');
  else console.log('Личный чат подключён. Бот запущен.');
  const send = payload => telegram('sendMessage', {
    chat_id: state.chat, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...payload
  });
  const welcome = () => send({
    text: '<b>Мои переводы</b>\nEthereum · BNB Smart Chain · TRON · TON\n\n🟢  Поступления\n🟠  Списания\n\nОткройте «👛 Кошельки» для списка подписок.' +
      '\n\nИсточник истории Ethereum — Etherscan. Настройки сетей доступны в «📡 Статус».',
    reply_markup: menu
  });
  async function handle(message) {
    if (message?.chat?.type !== 'private' || message.from?.id !== message.chat.id) return;
    const input = (message.text || '').trim();
    if (!state.chat) {
      if (input !== '/start ' + pairing) return;
      state.chat = message.chat.id;
      for (const w of state.watches) w.since = now();
      save();
      console.log('Личный чат подключён.');
    }
    if (state.chat !== message.chat.id) return;
    if (/^\/start(?: |$)/.test(input)) { delete state.prompt; return welcome(); }
    if (!input) return;
    if (input === '/status' || input === '📡 Статус') {
      delete state.prompt;
      const lines = Object.entries(networks).flatMap(([id, network]) => {
        const group = state.watches.filter(w => assets[w.asset].network === id);
        if (!group.length) return [];
        const oldest = Math.min(...group.map(w => w.checked));
        const error = group.find(w => w.error)?.error;
        const key = keyFor(id);
        const status = key && !process.env[key] ? 'нужен ' + key : error ? escapeHtml(error) :
          oldest ? clock.format(oldest * 1000) + ' МСК' : 'ожидается';
        return [network.name + '  ·  ' + status];
      });
      const waiting = state.watches.reduce((n, w) => n + Object.keys(w.pending).length, 0);
      return send({ text: '<b>📡  Статус наблюдения</b>\nПодписок  ·  ' +
        state.watches.length + '\n\n' + lines.join('\n') + '\n\nВ очереди  ·  ' + waiting, reply_markup: menu });
    }
    const replies = manage(state, input, now()) || ['Выберите действие в меню.'];
    save();
    for (const text of replies) await send({ text, reply_markup: keyboard(state) });
  }
  async function listen() {
    for (;;) {
      try {
        const updates = await telegram('getUpdates', { offset: state.offset, timeout: 25, allowed_updates: ['message'] });
        for (const update of updates) {
          await handle(update.message);
          state.offset = update.update_id + 1;
          save();
        }
      } catch (e) { console.error('Получение команд:', e.message); await sleep(5000); }
    }
  }
  async function monitor() {
    const nextPoll = new WeakMap();
    for (;;) {
      if (state.chat) {
        const until = now();
        const cache = new Map();
        for (const watch of [...state.watches]) {
          if (!state.watches.includes(watch)) continue;
          const network = assets[watch.asset].network;
          const evm = network === 'eth' || network === 'bsc';
          const jetton = watch.asset === 'usdt-ton';
          const sendIfActive = payload => state.watches.includes(watch) ? send(payload) : undefined;
          if (until >= (nextPoll.get(watch) || 0)) {
            const delay = evm ? 300 : network === 'tron' ? 60 : 20;
            nextPoll.set(watch, until + delay);
            try {
              if (jetton) await scan(watch, save, ton, until);
              else await scanNetwork(watch, save, until, ton, cache);
              if (watch.error) { delete watch.error; save(); }
            } catch (e) {
              console.error(network, short(watch.address), e.message);
              watch.error = e.message;
              nextPoll.set(watch, until + Math.max(delay, 60));
              save();
            }
          }
          try {
            if (jetton) await deliver(watch, save, sendIfActive);
            else await deliverNetwork(watch, save, sendIfActive);
          } catch (e) { console.error('Очередь уведомлений:', short(watch.address), e.message); }
        }
      }
      await sleep(interval);
    }
  }
  await Promise.all([listen(), monitor()]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
