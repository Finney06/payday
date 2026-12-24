// "Pay with USDT or USDC": the client pays a dollar stablecoin on another network (BNB Chain, Base,
// Solana, Ethereum, Tron), and Cash Bridge (cashbridge.space) turns it into ParyonUSD and delivers it
// straight to the freelancer's wallet. Payday never holds the money: it asks Cash Bridge for a one-time
// deposit address, then watches the freelancer's address until the ParyonUSD lands.
//
// Cash Bridge only guarantees a minimum output, not an exact one, so Payday sizes the deposit from
// Cash Bridge's own quoted minimum and only shows it once that minimum covers the whole invoice.
import { config } from './config.js';
import { invoices, bridgeOrders } from './db.js';
import { normalizeAddress, scripthashOf } from './address.js';
import { chain } from './chain.js';

const MCP_URL = process.env.CASHBRIDGE_MCP_URL || 'https://www.cashbridge.space/mcp';
const SEND_WITHIN = 30 * 60 * 1000;       // Cash Bridge's Router waits 30 minutes for a deposit
const WATCH_FOR = 4 * 60 * 60 * 1000;     // refunds settle within about 3 hours
const STATUS_TTL = 45 * 1000;             // Cash Bridge allows 60 requests per 10 minutes
const IDLE_STATUS_TTL = 5 * 60 * 1000;    // for orders past their send-by time with nothing sent yet
const NOT_STARTED = new Set(['awaiting_deposit', 'not_started']);
const MAX_FEE_SHARE = 0.10;               // never ask a payer for more than 10% on top of the invoice

const EVM = /^0x[0-9a-fA-F]{40}$/;
const TRON = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const SOLANA = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// What a payer can send. `minUsd`: the smallest invoice the route takes right now.
export const COINS = [
  { id: 'usdt-bsc', symbol: 'USDT', network: 'BNB Chain (BEP-20)', asset: 'BSC.USDT-0X55D398326F99059FF775485246999027B3197955', address: EVM },
  { id: 'usdc-base', symbol: 'USDC', network: 'Base', asset: 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', address: EVM },
  { id: 'usdc-sol', symbol: 'USDC', network: 'Solana', asset: 'SOL.USDC-EPJFWDD5AUFQSSQEM2QN1XZYBAPC8G4WEGGKZWYTDT1V', address: SOLANA },
  { id: 'usdt-tron', symbol: 'USDT', network: 'Tron (TRC-20)', asset: 'TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T', address: TRON, minUsd: 100 },
  { id: 'usdc-eth', symbol: 'USDC', network: 'Ethereum (ERC-20)', asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', address: EVM },
  { id: 'usdt-eth', symbol: 'USDT', network: 'Ethereum (ERC-20)', asset: 'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7', address: EVM },
];
export const publicCoins = () => COINS.map(({ id, symbol, network, minUsd }) => ({ id, symbol, network, minUsd: minUsd ?? null }));

export class BridgeError extends Error {
  // `message` is shown to the payer; `detail` (Cash Bridge's own words) only goes to the developer alert.
  constructor(message, status = 400, detail = '') { super(message); this.status = status; this.detail = detail; }
}
const BUSY = 'The currency exchange is busy for a moment, so nothing was set up and nothing was sent. Please try again in a minute, or pay with Bitcoin Cash.';
// Cash Bridge's own error text is technical ("Cauldron's pool list is behind the chain"): say it plainly.
function bridgeRefused(text) {
  if (/refund|refundTo|source_address/i.test(text)) return new BridgeError("That refund address doesn't look right for this network. Please check it and try again.", 400, text);
  return new BridgeError(BUSY, 503, text);
}

// ---------- talking to Cash Bridge (its MCP server: JSON-RPC over HTTP, no key) ----------
let rpcId = 0;
export function parseMcpReply(text) {
  const body = text.trim();
  // Streamable HTTP may answer as a one-event stream ("data: {...}") instead of plain JSON.
  const json = body.startsWith('{') ? JSON.parse(body)
    : JSON.parse(body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join(''));
  if (json.error) throw bridgeRefused(String(json.error.message || 'error'));
  const r = json.result;
  if (r?.isError) throw bridgeRefused(String(r.content?.[0]?.text || 'refused the request'));
  return r?.structuredContent ?? JSON.parse(r?.content?.[0]?.text ?? '{}');
}

export async function callTool(name, args, fetchImpl = fetch) {
  const res = await fetchImpl(MCP_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(25_000),
  });
  if (res.status === 429) throw new BridgeError(BUSY, 503, 'HTTP 429 rate limit');
  if (!res.ok) throw new BridgeError(BUSY, 502, `HTTP ${res.status}`);
  return parseMcpReply(await res.text());
}

// "9.69 PUSD" -> 969
export const toCents = (s) => Math.round(parseFloat(String(s)) * 100);

// How many dollars to send so that Cash Bridge's guaranteed minimum covers the invoice: scale up from
// a quote's minimum, plus a small cushion for price moves, rounded up to the cent.
export function sendAmountFor(targetCents, quotedSendCents, quotedMinCents, cushion = 0.005) {
  if (!(quotedMinCents > 0)) throw new BridgeError('Cash Bridge gave an unusable quote. Please try again.', 502);
  return Math.ceil((targetCents * quotedSendCents / quotedMinCents) * (1 + cushion));
}

const sameAddress = (a, b) => {
  const x = normalizeAddress(a); const y = normalizeAddress(b);
  return !!x && !!y && x.lockingBytecodeHex === y.lockingBytecodeHex;
};

function view(row) {
  const coin = COINS.find((c) => c.id === row.coin);
  return {
    orderId: row.order_id,
    coin: { id: coin.id, symbol: coin.symbol, network: coin.network },
    sendAmount: row.send_amount,
    depositAddress: row.deposit_address,
    refundAddress: row.refund_address,
    sendBy: row.send_by,
    state: row.state,
    track: `https://explorer.near-intents.org/transactions/${row.deposit_address}`,
  };
}

// ---------- opening an order ----------
export async function openOrder(inv, coinId, refundInput, tools = callTool) {
  if (inv.status === 'paid') throw new BridgeError('This invoice is already paid.', 409);
  const coin = COINS.find((c) => c.id === coinId);
  if (!coin) throw new BridgeError('Pick which coin and network you are paying with.');
  const refund = String(refundInput || '').trim();
  if (!coin.address.test(refund)) throw new BridgeError(`That doesn't look like a ${coin.network} address. Paste your own ${coin.symbol} address on ${coin.network}.`);
  if (coin.minUsd && inv.amount_cents < coin.minUsd * 100) {
    throw new BridgeError(`${coin.symbol} on ${coin.network} only works for invoices of $${coin.minUsd} or more right now. Please pick another network.`);
  }

  // Same payer coming back (page reload, second device): show the order they already have.
  const last = await bridgeOrders.latestForInvoice(inv.id);
  if (last && last.coin === coin.id && last.refund_address === refund && NOT_STARTED.has(last.state)
      && last.send_by - Date.now() > 10 * 60 * 1000) return view(last);

  const payee = normalizeAddress(inv.payee_address);
  if (!payee) throw new BridgeError('This invoice has an invalid payment address.', 500);
  const target = inv.amount_cents;

  // 1. Quote a little over the invoice to learn Cash Bridge's rate and minimum right now.
  const probeCents = Math.ceil(target * 1.04);
  const q = await tools('get_bridge_quote', { from_asset: coin.asset, to_asset: 'PUSD', amount: (probeCents / 100).toFixed(2) });
  const route = q.routes?.find((r) => r.route === 'near_intents');
  if (!route) {
    const why = q.unavailable?.find((u) => u.route === 'near_intents')?.reason || 'no route';
    throw new BridgeError(`${coin.symbol} on ${coin.network} isn't available right now (${why.replace(/^NEAR Intents:\s*/, '')}). Please pick another network.`, 503);
  }
  // Network fees are partly fixed, so on a tiny invoice they can be bigger than the invoice itself.
  const quotedMin = toCents(route.minimum_output);
  let sendCents = quotedMin > 0 ? sendAmountFor(target, probeCents, quotedMin) : Infinity;
  const feeShare = (sendCents - target) / target;
  if (feeShare > MAX_FEE_SHARE) {
    if (!Number.isFinite(feeShare)) throw new BridgeError(`This invoice is too small to pay with ${coin.symbol}: network fees would be more than the invoice. Please pay with Bitcoin Cash instead.`);
    const pct = Math.round(feeShare * 100);
    // A few dollars normally costs 3-5%, so a big number on a normal invoice means prices are off for a moment.
    if (target >= 300) throw new BridgeError(`Prices are bad right now: paying with ${coin.symbol} would cost ${pct}% extra. Please try again in a few minutes, or pay with Bitcoin Cash.`, 503, `fee share ${pct}%`);
    throw new BridgeError(`This invoice is too small to pay with ${coin.symbol}: network fees would add ${pct}%. Please pay with Bitcoin Cash instead.`);
  }

  // 2. Open the order. The Router sets its own minimum from a fresh price, so check it covers the invoice.
  let p, minOut = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    p = await tools('prepare_bridge', {
      from_asset: coin.asset, to_asset: 'PUSD', amount: (sendCents / 100).toFixed(2),
      source_address: refund, destination_address: payee.tokenAddress, route: 'near_intents',
    });
    if (!p?.order?.id || !p?.deposit?.deposit_address) throw new BridgeError('Cash Bridge could not open a payment right now. Please try again.', 502);
    minOut = toCents(p.order.minimum_output);
    if (minOut >= target) break;
    sendCents = sendAmountFor(target, sendCents, minOut);
  }
  if (minOut < target) throw new BridgeError('Prices are moving fast right now. Please try again in a minute.', 503);

  // 3. Never show a deposit that wouldn't pay this freelancer, or asks for a different amount.
  if (!sameAddress(p.order.recipient, payee.tokenAddress)) throw new BridgeError('Cash Bridge returned a different receiving address, so Payday stopped. Nothing was sent.', 502);
  if (p.deposit.asset !== coin.asset || toCents(p.deposit.amount) !== sendCents) throw new BridgeError('Cash Bridge returned a different amount, so Payday stopped. Nothing was sent.', 502);

  const expires = Date.parse(p.deposit.expires_at);
  const row = await bridgeOrders.create({
    orderId: p.order.id, invoiceId: inv.id, orderToken: p.order.token, coin: coin.id,
    sendAmount: (sendCents / 100).toFixed(2), depositAddress: p.deposit.deposit_address, refundAddress: refund,
    minOutCents: minOut, sinceHeight: await chain.tipHeight(),
    sendBy: Math.min(Date.now() + SEND_WITHIN, Number.isFinite(expires) ? expires : Infinity),
  });
  look = true;
  return view(row);
}

// ---------- following an order ----------
const statusCache = new Map(); // order_id -> { at, data }
export const clearStatusCache = () => statusCache.clear(); // tests

async function bridgeStatus(order, tools) {
  const have = statusCache.get(order.order_id);
  const idle = NOT_STARTED.has(order.state) && Date.now() > order.send_by;
  if (have && Date.now() - have.at < (idle ? IDLE_STATUS_TTL : STATUS_TTL)) return have.data;
  try {
    const data = await tools('get_bridge_status', { order_id: order.order_id, order_token: order.order_token });
    statusCache.set(order.order_id, { at: Date.now(), data });
    return data;
  } catch (e) {
    if (have) return have.data; // busy or offline for a moment: keep the last answer
    throw e;
  }
}

// The ParyonUSD coin that pays this invoice: at least the invoice amount, new since the order opened,
// and not already counted for another invoice.
export function findPusdPayment(utxos, { category, minUnits, sinceHeight }, isUsed = () => false) {
  const fresh = (u) => sinceHeight == null || !(u.height > 0) || u.height >= sinceHeight;
  return utxos.find((u) => u.token_data?.category === category && !u.token_data.nft
    && BigInt(u.token_data.amount ?? 0) >= BigInt(minUnits) && fresh(u) && !isUsed(u.tx_hash)) || null;
}

// Looks once. Returns { order, status, paid } where `paid` is the invoice if this call marked it paid.
export async function checkOrder(order, tools = callTool) {
  const inv = await invoices.get(order.invoice_id);
  if (!inv || inv.status === 'paid') return { order, status: null, paid: null };
  const status = await bridgeStatus(order, tools);
  const state = String(status?.state || order.state);
  if (state !== order.state) {
    await bridgeOrders.setState(order.order_id, state === 'source_refunded' ? 'refunded' : state);
    order = { ...order, state };
  }
  if (NOT_STARTED.has(state) || state === 'source_refunded') return { order, status, paid: null };

  // Money is on its way: look for the ParyonUSD at the freelancer's address.
  const utxos = await chain.listUnspent(scripthashOf(inv.payee_address));
  const used = new Set();
  for (const u of utxos) if (u.token_data?.category === config.pusdCategory && await invoices.txidUsed(u.tx_hash)) used.add(u.tx_hash);
  const coin = findPusdPayment(utxos, { category: config.pusdCategory, minUnits: inv.amount_cents, sinceHeight: order.since_height }, (t) => used.has(t));
  if (!coin || !(await invoices.markPaid(inv.id, coin.tx_hash, 'PUSD'))) return { order, status, paid: null };
  await bridgeOrders.setState(order.order_id, 'paid');
  statusCache.delete(order.order_id);
  return { order: { ...order, state: 'paid' }, status, paid: await invoices.get(inv.id) };
}

// ---------- what NEAR Intents has received at the deposit address ----------
const NEAR_STATUS_URL = 'https://1click.chaindefuser.com/v0/status';
const nearCache = new Map(); // deposit address -> { at, data }
export function readNearStatus(j) {
  const s = j?.swapDetails || {};
  const deadline = Date.parse(j?.quoteResponse?.quoteRequest?.deadline || '');
  return {
    status: String(j?.status || ''),
    deposited: s.depositedAmountFormatted || null,
    needed: j?.quoteResponse?.quote?.amountInFormatted || null,
    refunded: s.refundedAmountFormatted && s.refundedAmountFormatted !== '0' ? s.refundedAmountFormatted : null,
    refundAt: Number.isFinite(deadline) ? deadline : null,
  };
}
export async function nearDeposit(depositAddress, fetchImpl = fetch) {
  const have = nearCache.get(depositAddress);
  if (have && Date.now() - have.at < STATUS_TTL) return have.data;
  try {
    const res = await fetchImpl(`${NEAR_STATUS_URL}?depositAddress=${encodeURIComponent(depositAddress)}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return have?.data ?? null;
    const data = readNearStatus(await res.json());
    nearCache.set(depositAddress, { at: Date.now(), data });
    return data;
  } catch { return have?.data ?? null; }
}

export async function orderForInvoice(invoiceId, tools = callTool) {
  const order = await bridgeOrders.latestForInvoice(invoiceId);
  if (!order) return null;
  const r = await checkOrder(order, tools);
  const near = r.order.state === 'paid' ? null : await nearDeposit(r.order.deposit_address);
  return { ...r, view: view(r.order), meaning: r.status?.meaning || '', near };
}

// The database is only asked about open orders while there may be some: after a start, after an order is
// opened, and until the last one is done. A free database has monthly hours too, so it has to get some sleep.
let look = true;
let open = 0;
/** True while an order is being watched. */
export const watchingBridge = () => open > 0;

// One look at every open order, so the payer can close the page after sending. Unusual states (a BCH fallback,
// a manual review) are sent to the developer once each.
const told = new Set();
export async function lookForBridge({ onPaid, onAlert } = {}, always = false) {
  if (!look && !open && !always) return;
  look = false;
  let orders = [];
  try { orders = await bridgeOrders.watchable(Date.now() - WATCH_FOR); } catch (e) { look = true; console.error('bridge watch', e.message); return; }
  open = orders.length;
  for (const order of orders) {
    try {
      const r = await checkOrder(order);
      if (r.paid) onPaid?.(r.paid);
      const st = r.order.state;
      if (/kept_bch|fallback|manual_review|unknown/.test(st) && !told.has(`${order.order_id}:${st}`)) {
        told.add(`${order.order_id}:${st}`);
        onAlert?.(`Cash Bridge order needs a look\nInvoice: ${order.invoice_id} (${config.baseUrl}/pay/${order.invoice_id})\nState: ${st}\n${r.status?.meaning || ''}`, `bridge:${order.order_id}:${st}`);
      }
    } catch (e) { console.error('bridge watch', order.order_id, e.message); }
  }
}

export function startBridgeWatcher(events, every = 30_000) {
  const timer = setInterval(() => lookForBridge(events), every);
  timer.unref?.();
  return timer;
}
