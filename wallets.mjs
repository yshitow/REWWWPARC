import { assets, evmAddress, label, networks, tronAddress } from './assets.mjs';
export const wallet = 'UQBuy9S9ZPpLRjK-NJ90JavWKEZTcoUmgmIxFCz6kQv7cPV7';

function checksum(data) {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}

export function friendly(address) {
  const [chain, hex] = address.split(':');
  const data = Buffer.alloc(36);
  data[0] = 0x51;
  data.writeInt8(Number(chain), 1);
  Buffer.from(hex, 'hex').copy(data, 2);
  data.writeUInt16BE(checksum(data.subarray(0, 34)), 34);
  return data.toString('base64url');
}

export function raw(input) {
  if (/^(0|-1):[a-f\d]{64}$/i.test(input)) return input.toLowerCase();
  if (!/^[\w/+\-]{48}$/.test(input)) return null;
  const data = Buffer.from(input, 'base64url');
  if (![0x11, 0x51].includes(data[0]) || ![0, -1].includes(data.readInt8(1))) return null;
  if (checksum(data.subarray(0, 34)) !== data.readUInt16BE(34)) return null;
  return data.readInt8(1) + ':' + data.subarray(2, 34).toString('hex');
}

export function normalize(asset, input) {
  const network = assets[asset]?.network;
  if (network === 'eth' || network === 'bsc') return evmAddress(input);
  if (network === 'tron') return tronAddress(input);
  const value = network === 'ton' && raw(input);
  return value ? friendly(value) : null;
}

export function newWatch(address, name, since, asset = 'usdt-ton') {
  return { asset, address, name, since, checked: 0, pending: {}, seen: {} };
}

export function migrate(state) {
  if (!Object.hasOwn(state, 'watches')) {
    const { since, checked, seen, pending } = state;
    const first = newWatch(wallet, 'Основной', since || 0);
    Object.assign(first, { checked: checked || 0, seen: seen || {}, pending: pending || {} });
    state.watches = [first];
    for (const key of ['since', 'checked', 'seen', 'pending']) delete state[key];
  }
  if (!Array.isArray(state.watches)) throw new Error('Не удалось прочитать список кошельков.');
  if (!state.multiNetworkV1) {
    for (const w of state.watches) w.asset ??= 'usdt-ton';
    const since = state.chat ? Math.floor(Date.now() / 1000) : 0;
    for (const [asset, info] of Object.entries(assets)) {
      if (!info.seed) continue;
      const address = normalize(asset, info.seed);
      if (!address) throw new Error('Не удалось проверить адрес для ' + label(asset));
      if (!state.watches.some(w => w.asset === asset && w.address === address)) {
        state.watches.push(newWatch(address, short(address), since, asset));
      }
    }
    state.multiNetworkV1 = true;
  }
  if (!state.removedDefaultBnb) {
    const formerAddress = evmAddress(assets['usdt-bsc'].seed);
    state.watches = state.watches.filter(w => w.asset !== 'bnb' || evmAddress(w.address) !== formerAddress);
    state.removedDefaultBnb = true;
  }
  return state;
}

export const escapeHtml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const short = address => address.slice(0, 6) + '…' + address.slice(-5);
export const menu = { keyboard: [
  [{ text: '👛 Кошельки' }, { text: '📡 Статус' }],
  [{ text: '➕ Добавить' }, { text: '➖ Удалить' }]
], resize_keyboard: true };

// Return several Telegram messages for a long list, preserving whole wallet entries.
function walletList(watches) {
  const pages = [];
  let page = '<b>👛  Мои кошельки</b>  ·  ' + watches.length;
  if (!watches.length) page += '\n\nНажмите «➕ Добавить», чтобы начать.';
  for (const w of watches) {
    const network = networks[assets[w.asset].network];
    const entry = '\n\n<b>' + label(w.asset) + '</b>  ·  ' + escapeHtml(w.name) + '\n<code>' + w.address +
      '</code>  <a href="' + network.account + w.address + '">↗</a>';
    if (page.length + entry.length > 3700) { pages.push(page); page = '<b>👛  Мои кошельки</b>'; }
    page += entry;
  }
  return [...pages, page];
}

export function manage(state, input, time) {
  const [command, ...args] = input.split(/\s+/);
  if (['/wallet', '/wallets', '👛 Кошельки', '👛 Кошелёк'].includes(input)) {
    delete state.prompt;
    return walletList(state.watches);
  }
  if (input === '/cancel') { delete state.prompt; return ['Готово. Выберите действие в меню.']; }
  let action = state.prompt;
  let values = [command, ...args];
  if (['/add', '/remove'].includes(command) || ['➕ Добавить', '➖ Удалить'].includes(input)) {
    action = command === '/add' || input === '➕ Добавить' ? 'add' : 'remove';
    values = command.startsWith('/') ? args : [];
    state.prompt = action;
    delete state.assetChoice;
    if (!values.length) return ['Выберите актив и сеть кнопкой ниже.\n\nОтмена — /cancel'];
  }
  if (!action) return null;
  const button = Object.keys(assets).find(id => label(id) === input);
  const explicit = Object.hasOwn(assets, values[0]?.toLowerCase()) ? values[0].toLowerCase() : null;
  let asset = button || explicit || state.assetChoice;
  if (explicit) values.shift();
  if (button || (explicit && !values.length)) {
    state.assetChoice = asset;
    return ['Пришлите адрес для <b>' + label(asset) + '</b>.' +
      (action === 'add' ? ' Через пробел можно указать название.' : '') + '\n\nОтмена — /cancel'];
  }
  asset ||= raw(values[0] || '') ? 'usdt-ton' : null;
  if (!asset) return ['Выберите актив и сеть кнопкой ниже.'];
  const address = normalize(asset, values[0] || '');
  if (!address) return ['Проверьте адрес для ' + label(asset) + ' и отправьте его ещё раз.'];
  const existing = state.watches.find(w => w.asset === asset && w.address === address);
  if (action === 'add') {
    if (existing) { delete state.prompt; return ['Этот кошелёк уже в списке: <b>' + escapeHtml(existing.name) + '</b>.']; }
    const name = values.slice(1).join(' ') || short(address);
    if ([...name].length > 64) return ['Сократите название до 64 символов и пришлите адрес с названием ещё раз.'];
    state.watches.push(newWatch(address, name, time, asset));
    delete state.prompt;
    return ['🟢  <b>' + label(asset) + '</b>\n' + escapeHtml(name) + ' добавлен в список наблюдения.'];
  }
  if (!existing) return ['Этого адреса нет в списке. Проверьте адрес или нажмите /cancel.'];
  state.watches = state.watches.filter(w => w !== existing);
  delete state.prompt;
  return ['Наблюдение за <b>' + label(asset) + '</b> для ' + escapeHtml(existing.name) + ' остановлено.'];
}

export function keyboard(state) {
  if (!state.prompt || state.assetChoice) return menu;
  const buttons = Object.keys(assets).map(id => ({ text: label(id) }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return { keyboard: [...rows, [{ text: '/cancel' }]], resize_keyboard: true };
}
