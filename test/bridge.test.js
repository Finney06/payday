// Run: npm test
process.env.DB_PATH = './data/test-bridge.db';
process.env.BOT_TOKEN = '';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
rmSync('./data/test-bridge.db', { force: true });

const { invoices } = await import('../src/db.js');
const { chain } = await import('../src/chain.js');
const { normalizeAddress } = await import('../src/address.js');
const { openOrder, checkOrder, clearStatusCache, readNearStatus, sendAmountFor, toCents, parseMcpReply, findPusdPayment, BridgeError } = await import('../src/bridge.js');
const { bridgeOrders } = await import('../src/db.js');

const PUSD = '2469acc5afa4b10cb5b5c04afb89c3a3ffd61c5da9c01e26d00951cae2a02544';
const PAYEE = normalizeAddress('bitcoincash:zzhuv665eghtsamz4n4hhjjwkwutruu5s5zpqke8x0');
const OTHER_BCH = 'bitcoincash:qrcuqadqrzp2uztjl9wn5sthepkg22majyxw4gmv6p';
const REFUND = '0xb03d4919e6eba80bc1f6d1a9f6d18b2f467b933f';
const BSC_USDT = 'BSC.USDT-0X55D398326F99059FF775485246999027B3197955';

chain.tipHeight = async () => 979400;

const newInvoice = (amountCents = 5000) => invoices.create({
  payeeName: 'Ada', payeeAddress: PAYEE.tokenAddress, client: 'Tom', description: 'Logo',
  amountCents, inputAmount: amountCents / 100, inputCurrency: 'USD',
});

// A fake Cash Bridge: ~1% worse than 1:1 expected, ~3% worse minimum, like the live quotes.
function fakeBridge({ recipient = PAYEE.tokenAddress, routerMinFactor = 0.97, state = 'awaiting_deposit', noRoute = false } = {}) {
  const calls = [];
  let n = 0;
  const tools = async (name, args) => {
    calls.push({ name, args });
    const amount = parseFloat(args.amount);
    if (name === 'get_bridge_quote') {
      if (noRoute) return { routes: [], unavailable: [{ route: 'near_intents', reason: 'NEAR Intents: Temporary swap limits: minimum swap amount is $100' }] };
      return { routes: [{ route: 'near_intents', expected_output: (amount * 0.99).toFixed(2), minimum_output: (amount * 0.97).toFixed(2) }] };
    }
    if (name === 'prepare_bridge') {
      n++;
      return {
        deposit: { asset: args.from_asset, amount: args.amount, deposit_address: `0xdep${n}`, expires_at: new Date(Date.now() + 2 * 3600e3).toISOString() },
        order: { id: `order-${n}-${Math.random()}`, token: 'tok', recipient, minimum_output: `${(Math.floor(amount * routerMinFactor * 100) / 100).toFixed(2)} PUSD` },
      };
    }
    if (name === 'get_bridge_status') return { state, meaning: `state ${state}` };
    throw new Error(`unexpected tool ${name}`);
  };
  return { tools, calls };
}

test('toCents and sendAmountFor: the guaranteed minimum always covers the invoice', () => {
  assert.equal(toCents('9.69 PUSD'), 969);
  assert.equal(toCents('10'), 1000);
  // Quote: send $10.40, minimum 10.09 PUSD -> to get 50.00 PUSD, send a bit over $50 x 1.03
  const send = sendAmountFor(5000, 1040, 1009);
  assert.ok(send * 1009 / 1040 >= 5000, `sending ${send} cents covers 5000`);
  assert.ok(send < 5250, 'and does not overcharge the payer by more than about 5%');
  assert.throws(() => sendAmountFor(5000, 1040, 0), BridgeError);
});

test('parseMcpReply reads plain JSON, an event stream, and tool errors', () => {
  const body = { jsonrpc: '2.0', id: 1, result: { structuredContent: { state: 'awaiting_deposit' } } };
  assert.deepEqual(parseMcpReply(JSON.stringify(body)), { state: 'awaiting_deposit' });
  assert.deepEqual(parseMcpReply(`event: message\ndata: ${JSON.stringify(body)}\n\n`), { state: 'awaiting_deposit' });
  assert.deepEqual(parseMcpReply(JSON.stringify({ result: { content: [{ type: 'text', text: '{"a":1}' }] } })), { a: 1 });
  // Cash Bridge's technical words go to the developer (detail), the payer gets plain English.
  assert.throws(() => parseMcpReply(JSON.stringify({ result: { isError: true, content: [{ text: 'NEAR Intents: refundTo is not valid' }] } })),
    (e) => /refund address doesn't look right/.test(e.message) && /refundTo is not valid/.test(e.detail));
  assert.throws(() => parseMcpReply(JSON.stringify({ result: { isError: true, content: [{ text: "Cauldron: Cauldron's pool list is behind the chain; try again shortly" }] } })),
    (e) => /busy for a moment/.test(e.message) && e.status === 503 && /pool list/.test(e.detail));
});

test('openOrder: sends to the freelancer, sized so the minimum covers the invoice', async () => {
  const inv = await newInvoice(5000);
  const { tools, calls } = fakeBridge();
  const o = await openOrder(inv, 'usdt-bsc', REFUND, tools);
  const prep = calls.find((c) => c.name === 'prepare_bridge');
  assert.equal(prep.args.destination_address, PAYEE.tokenAddress);
  assert.equal(prep.args.from_asset, BSC_USDT);
  assert.equal(prep.args.to_asset, 'PUSD');
  assert.equal(prep.args.source_address, REFUND);
  assert.equal(prep.args.route, 'near_intents');
  assert.ok(Math.floor(parseFloat(o.sendAmount) * 0.97 * 100) >= 5000, `minimum of ${o.sendAmount} covers $50`);
  assert.equal(o.coin.symbol, 'USDT');
  assert.ok(o.sendBy <= Date.now() + 30 * 60e3 + 1000, 'send within 30 minutes');
  const row = await bridgeOrders.get(o.orderId);
  assert.ok(row.min_out_cents >= 5000);
});

test('openOrder: the same payer reloading gets the same order, not a new one', async () => {
  const inv = await newInvoice(2000);
  const { tools, calls } = fakeBridge();
  const a = await openOrder(inv, 'usdc-base', REFUND, tools);
  const b = await openOrder(inv, 'usdc-base', REFUND, tools);
  assert.equal(a.orderId, b.orderId);
  assert.equal(calls.filter((c) => c.name === 'prepare_bridge').length, 1);
});

test('openOrder: retries once when the Router minimum comes back short', async () => {
  const inv = await newInvoice(5000);
  const { tools, calls } = fakeBridge({ routerMinFactor: 0.955 }); // the Router is stricter than the quote
  const o = await openOrder(inv, 'usdt-bsc', REFUND, tools);
  assert.equal(calls.filter((c) => c.name === 'prepare_bridge').length, 2);
  assert.ok((await bridgeOrders.get(o.orderId)).min_out_cents >= 5000);
});

test('openOrder: refuses a deposit that would pay someone else', async () => {
  const inv = await newInvoice(5000);
  const { tools } = fakeBridge({ recipient: OTHER_BCH });
  await assert.rejects(openOrder(inv, 'usdt-bsc', REFUND, tools), /different receiving address/);
  assert.equal(await bridgeOrders.latestForInvoice(inv.id), undefined);
});

test('openOrder: checks the refund address, the Tron minimum, paid invoices and missing routes', async () => {
  const inv = await newInvoice(5000);
  await assert.rejects(openOrder(inv, 'usdt-bsc', 'bitcoincash:qabc', fakeBridge().tools), /doesn't look like a BNB Chain/);
  await assert.rejects(openOrder(inv, 'usdt-tron', 'TJYeasTPa6gpEEfYjD5ZQaPJcjpaKpKgh7', fakeBridge().tools), /\$100 or more/);
  await assert.rejects(openOrder(inv, 'nope', REFUND, fakeBridge().tools), /Pick which coin/);
  await assert.rejects(openOrder(inv, 'usdc-base', REFUND, fakeBridge({ noRoute: true }).tools), /isn't available right now \(Temporary swap limits/);
  await invoices.markPaid(inv.id, 'f'.repeat(64), 'BCH');
  await assert.rejects(openOrder(await invoices.get(inv.id), 'usdt-bsc', REFUND, fakeBridge().tools), /already paid/);
});

test('findPusdPayment: at least the amount, new, ParyonUSD only, not used elsewhere', () => {
  const u = (tx, amount, height = 0, category = PUSD, nft = undefined) => ({ tx_hash: tx, height, value: 1000, token_data: { category, amount: String(amount), nft } });
  const opts = { category: PUSD, minUnits: 5000, sinceHeight: 979400 };
  assert.equal(findPusdPayment([u('a', 4999)], opts), null, 'too little');
  assert.equal(findPusdPayment([u('b', 6000, 979000)], opts), null, 'too old');
  assert.equal(findPusdPayment([u('c', 6000, 0, 'aa'.repeat(32))], opts), null, 'other token');
  assert.equal(findPusdPayment([u('d', 5000)], opts, (t) => t === 'd'), null, 'already used');
  assert.equal(findPusdPayment([u('e', 5012, 979401)], opts).tx_hash, 'e');
});

test('checkOrder: waits while nothing is sent, then marks paid when the ParyonUSD lands', async () => {
  const inv = await newInvoice(3000);
  const waiting = fakeBridge({ state: 'awaiting_deposit' });
  const o = await openOrder(inv, 'usdt-bsc', REFUND, waiting.tools);
  let listed = 0;
  chain.listUnspent = async () => { listed++; return [{ tx_hash: 'b'.repeat(64), height: 0, value: 800, token_data: { category: PUSD, amount: '3007' } }]; };

  const r1 = await checkOrder(await bridgeOrders.get(o.orderId), waiting.tools);
  assert.equal(r1.paid, null);
  assert.equal(listed, 0, "doesn't look on chain before Cash Bridge has the deposit");

  clearStatusCache();
  const done = fakeBridge({ state: 'second_leg_signed' });
  const r2 = await checkOrder({ ...(await bridgeOrders.get(o.orderId)), state: 'second_leg_signed' }, done.tools);
  assert.equal(r2.paid?.status, 'paid');
  assert.equal(r2.paid.txid, 'b'.repeat(64));
  assert.equal(r2.paid.paid_with, 'PUSD');
  assert.equal((await bridgeOrders.get(o.orderId)).state, 'paid');
});

test('openOrder: refuses invoices so small that fees would add more than 10%', async () => {
  const inv = await newInvoice(5);
  // Like the live quotes: a fixed part of the fee swamps a 5-cent invoice.
  const tools = async (name, args) => {
    if (name === 'get_bridge_quote') return { routes: [{ route: 'near_intents', minimum_output: Math.max(0, parseFloat(args.amount) - 0.06).toFixed(2) }] };
    throw new Error('should not open an order');
  };
  await assert.rejects(openOrder(inv, 'usdt-bsc', REFUND, tools), /too small to pay with USDT/);
});

test('readNearStatus: tells how much arrived, how much is needed, and when it is refunded', () => {
  // NEAR's real reply for the 29 Nov test, when Breet's fee made the first send 0.10 short.
  const n = readNearStatus({ status: 'INCOMPLETE_DEPOSIT',
    swapDetails: { depositedAmountFormatted: '5.09', refundedAmountFormatted: '0' },
    quoteResponse: { quoteRequest: { deadline: '2026-11-29T15:51:19.667Z' }, quote: { amountInFormatted: '5.19' } } });
  assert.deepEqual(n, { status: 'INCOMPLETE_DEPOSIT', deposited: '5.09', needed: '5.19', refunded: null, refundAt: Date.parse('2026-11-29T15:51:19.667Z') });
  assert.equal(readNearStatus({ status: 'REFUNDED', swapDetails: { refundedAmountFormatted: '8.16' } }).refunded, '8.16');
});

test('openOrder: a normal invoice with a bad price says prices are bad, not "too small"', async () => {
  const inv = await newInvoice(500);
  const tools = async (name, args) => {
    if (name === 'get_bridge_quote') return { routes: [{ route: 'near_intents', minimum_output: (parseFloat(args.amount) * 0.85).toFixed(2) }] };
    throw new Error('should not open an order');
  };
  await assert.rejects(openOrder(inv, 'usdt-bsc', REFUND, tools), (e) => /Prices are bad right now/.test(e.message) && e.status === 503);
});
