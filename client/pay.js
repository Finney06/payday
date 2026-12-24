import QRCode from 'qrcode';
import { cashAddressToLockingBytecode } from '@bitauth/libauth';
import { WalletSession, loadPairing, forgetPairing } from './wallet.js';

const $ = (id) => document.getElementById(id);
const invoiceId = location.pathname.split('/').pop();

const usd = (cents) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (v, cur) => ({ USD: '$', GBP: '£', NGN: '₦' }[cur]) +
  v.toLocaleString('en-US', { minimumFractionDigits: cur === 'NGN' ? 0 : 2, maximumFractionDigits: cur === 'NGN' ? 0 : 2 });
const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

let invoice, rates, cfg, method = 'PUSD', session = null, busy = false, lastStep = '';

// ---------- rendering ----------
function renderSendAmount() {
  if (method === 'PUSD') {
    $('send-amount').textContent = `${(invoice.amountCents / 100).toFixed(2)} ParyonUSD`;
  } else {
    const b = rates ? (invoice.amountCents / 100) / rates.bchUsd : null;
    $('send-amount').textContent = b ? `≈ ${b.toFixed(8).replace(/0+$/, '')} BCH` : '… BCH';
  }
}

function render() {
  $('pdf-invoice').href = `/i/${invoiceId}.pdf`;
  document.title = `Pay ${usd(invoice.amountCents)} to ${invoice.payeeName} · Payday`;
  $('payee').textContent = invoice.payeeName;
  $('amount').textContent = usd(invoice.amountCents);
  let sub = '';
  if (invoice.inputCurrency !== 'USD') sub = `${money(invoice.inputAmount, invoice.inputCurrency)} at today's rate`;
  else if (rates) sub = `≈ ${money((invoice.amountCents / 100) * rates.usdNgn, 'NGN')} · ${money((invoice.amountCents / 100) * rates.usdGbp, 'GBP')}`;
  $('amount-sub').textContent = sub;
  $('desc').textContent = invoice.description;
  $('client').textContent = invoice.client;
  $('inv-id').textContent = invoice.id;
  $('date').textContent = new Date(invoice.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

  const paid = invoice.status === 'paid';
  $('status').className = `pill ${paid ? 'paid' : 'unpaid'}`;
  $('status').textContent = paid ? 'Paid' : 'Unpaid';
  $('pay-box').classList.toggle('hidden', paid);
  $('paid-box').classList.toggle('hidden', !paid);
  if (paid) {
    $('paid-line').textContent = `${usd(invoice.amountCents)} paid in ${invoice.paidWith === 'PUSD' ? 'ParyonUSD' : 'BCH'} · ${new Date(invoice.paidAt).toLocaleString()}`;
    $('proof').href = `https://explorer.bch.ninja/tx/${invoice.txid}`;
  } else {
    renderSendAmount();
  }
}

function setStep(step, message = '') {
  // step: idle | pairing | working | error
  if (step !== 'error') lastStep = message || step;
  $('alt-btn').classList.add('hidden');
  $('pay-btn').classList.toggle('hidden', step !== 'idle' && step !== 'error');
  $('pay-btn').textContent = step === 'error' ? 'Try again' : 'Connect wallet & pay';
  $('plain-btn').classList.toggle('hidden', step !== 'idle' && step !== 'error');
  $('bch-back').classList.toggle('hidden', (step !== 'idle' && step !== 'error') || isSmall());
  $('wallet-panel').classList.toggle('hidden', step !== 'pairing' && step !== 'working');
  $('qr-wrap').classList.toggle('hidden', step !== 'pairing');
  $('cancel-btn').classList.toggle('hidden', step !== 'pairing' && step !== 'working');
  $('seg').querySelectorAll('button').forEach((b) => { b.disabled = step === 'pairing' || step === 'working'; });
  const msg = $('pay-msg');
  msg.textContent = message;
  msg.className = `center small ${step === 'error' ? 'error' : 'muted'}`;
}

// ---------- paying ----------
function resumeSignature(approveMessage) {
  setStep('working', approveMessage);
  return session.waitForSignature();
}

async function requestSignature(walletName, approveMessage) {
  setStep('working', `Connected to ${walletName} ✓ Checking your balance…`);
  const utxos = await session.scan();
  const payee = cashAddressToLockingBytecode(invoice.payeeAddress);
  if (typeof payee === 'string') throw new Error('This invoice has an invalid payment address.');

  const q = await (await fetch(`/api/invoice/${invoiceId}/quote`)).json();
  if (!q.sats) throw new Error(q.error || "Could not get today's Bitcoin Cash price. Please try again in a minute.");
  const amountSats = BigInt(q.sats);

  // Does the wallet have enough of the chosen currency? If not, offer the other one.
  const FEE_ROOM = 3000n; // generous room for network fee + token dust
  const pusdHave = utxos.filter((u) => u.token?.category === cfg.pusdCategory && !u.token.nft).reduce((s, u) => s + u.token.amount, 0n);
  const bchHave = utxos.filter((u) => !u.token).reduce((s, u) => s + u.value, 0n);
  const canPusd = pusdHave >= BigInt(invoice.amountCents) && bchHave >= FEE_ROOM;
  const canBch = bchHave >= amountSats + FEE_ROOM;
  const bchText = `${(Number(amountSats) / 1e8).toFixed(8).replace(/0+$/, '')} BCH`;
  if (method === 'PUSD' && !canPusd && canBch) {
    await offerSwitch(`Your wallet doesn't have enough ParyonUSD, but it has BCH.`, `Pay ${bchText} instead`);
    selectMethod('BCH');
  } else if (method === 'BCH' && !canBch && canPusd) {
    await offerSwitch(`Your wallet doesn't have enough BCH, but it has ParyonUSD.`, `Pay ${(invoice.amountCents / 100).toFixed(2)} ParyonUSD instead`);
    selectMethod('PUSD');
  } else if (!canPusd && !canBch) {
    throw new Error(bchHave === 0n && pusdHave === 0n
      ? `This wallet is empty. Add a little BCH (about ${bchText}) or ParyonUSD and try again.`
      : `Not enough funds: this invoice needs ${(invoice.amountCents / 100).toFixed(2)} ParyonUSD or about ${bchText} (plus a tiny network fee).`);
  }
  setStep('working', approveMessage);
  return session.signPayment({
    utxos, method,
    payeeLockingBytecode: payee.bytecode,
    amountSats,
    tokenAmount: BigInt(invoice.amountCents),
    tokenCategory: cfg.pusdCategory,
    invoiceId,
    prompt: `Pay ${usd(invoice.amountCents)} to ${invoice.payeeName} for ${invoice.description}`,
  });
}

async function startPayment() {
  if (busy) return;
  busy = true;
  try {
    session = new WalletSession({
      prefix: cfg.network === 'mainnet' ? 'bitcoincash' : 'bchtest',
      invoiceId,
      method,
      onDisconnect: () => { if (busy) fail(new Error('The wallet disconnected before the payment finished. Nothing was sent. Please try again.')); },
    });
    // Highest error correction, so the code still scans with the WizardConnect logo over its centre.
    const qrSvg = await QRCode.toString(session.qrUri, { type: 'svg', margin: 1, errorCorrectionLevel: 'H' });
    $('qr').innerHTML = `${qrSvg}<img class="qr-logo" src="/wizardconnect-logo.png" alt="">`;
    $('open-wallet').href = session.uri;
    $('open-wallet').classList.toggle('hidden', !isMobile);
    $('copy-link').classList.remove('hidden');
    $('copy-link').textContent = session.linkCopied ? 'Link copied ✓' : 'Copy wallet link';
    $('qr-wrap').classList.toggle('on-phone', isMobile);
    if (isMobile) $('qr-help').textContent = 'On this phone: copy the link, then in Paytaca open Apps → WizardConnect → Paste URL → Connect. Come back here after connecting.';
    const waiting = session.resumed ? 'Reconnecting to your wallet…' : 'Waiting for your wallet to connect…';
    setStep('pairing', isMobile || session.resumed ? waiting : 'Scan with Paytaca, Selene, Cashonize or any WizardConnect wallet.');

    const walletName = await session.waitForWallet();
    connectedWallet = walletName;
    if (!busy) return;
    const approveMessage = isMobile ? `Open ${walletName} and approve the payment, then come back here.` : `Confirm the payment in ${walletName}…`;
    const signedHex = session.hasPendingSignature
      ? await resumeSignature(approveMessage)
      : await requestSignature(walletName, approveMessage);

    setStep('working', 'Sending payment…');
    const res = await fetch(`/api/invoice/${invoiceId}/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txHex: signedHex, method }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'The payment could not be sent. Nothing left your wallet. Please try again.');
    invoice = data;
    busy = false;
    session.close();
    render();
  } catch (e) {
    fail(e);
  }
}

function selectMethod(m) {
  method = m;
  document.querySelectorAll('#seg button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.method === m)));
  renderSendAmount();
}

// Pauses the payment and shows one button to continue with the other currency.
let resolveSwitch = null;
function offerSwitch(message, label) {
  setStep('working', message);
  $('wallet-panel').classList.add('hidden');
  $('alt-btn').textContent = label;
  $('alt-btn').classList.remove('hidden');
  return new Promise((resolve) => { resolveSwitch = resolve; });
}
$('alt-btn').addEventListener('click', () => {
  $('alt-btn').classList.add('hidden');
  $('wallet-panel').classList.remove('hidden');
  resolveSwitch?.(); resolveSwitch = null;
});

// Sends the error to Payday so the developer gets an alert. Never blocks or breaks the page.
let connectedWallet = '';
function report(e, cancelled) {
  if (cancelled) return;
  try {
    const body = JSON.stringify({
      invoiceId, method, wallet: connectedWallet, step: lastStep,
      error: (e?.message || String(e)) + (e?.detail ? ` (${e.detail})` : ''), device: `${isMobile ? 'phone' : 'computer'} · ${navigator.userAgent}`,
    });
    fetch('/api/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: true }).catch(() => {});
  } catch { /* reporting is best effort */ }
}

function fail(e) {
  console.error(e);
  busy = false;
  const cancelled = /reject|cancel|denied|declin/i.test(e.message);
  report(e, cancelled);
  const raw = String(e?.message || e);
  const msg = cancelled ? 'Payment cancelled in the wallet. Nothing was sent.'
    : /failed to fetch|networkerror|load failed|websocket|timed out|timeout/i.test(raw) ? 'Connection problem. Check your internet and try again.' : raw;
  setStep('error', msg);
  session?.close();
  session = null;
}

function cancel() {
  busy = false;
  resolveSwitch = null;
  $('alt-btn').classList.add('hidden');
  session?.close();
  session = null;
  setStep('idle', 'Works with Paytaca, Selene, Cashonize and other WizardConnect wallets.');
}

// ---------- pay with any wallet (plain BCH QR) ----------
let plainTimer = null, plainInfo = null;
// "0.00024860" -> "0.0002486" (drop trailing zeros only, and a bare trailing dot)
const trimBch = (s) => String(s).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
function showPlain(on) {
  $('plain-panel').classList.toggle('hidden', !on);
  for (const id of ['pay-btn', 'plain-btn', 'pay-msg']) $(id).classList.toggle('hidden', on);
  $('bch-back').classList.toggle('hidden', on || isSmall());
  $('send-amount').parentElement.classList.toggle('hidden', on);
  $('seg-hint').classList.toggle('hidden', on);
  $('seg').querySelectorAll('button').forEach((b) => { b.disabled = on; });
}
function stopPlain() {
  clearInterval(plainTimer);
  plainTimer = null;
}
async function copyText(text, btn, label) {
  try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied ✓'; } catch { btn.textContent = 'Copy failed'; }
  setTimeout(() => { btn.textContent = label; }, 1800);
}
async function startPlain() {
  if (busy) return;
  selectMethod('BCH');
  showPlain(true);
  $('plain-msg').textContent = 'Getting the exact amount…';
  try {
    const r = await fetch(`/api/invoice/${invoiceId}/plain`);
    const p = await r.json();
    if (!r.ok) throw new Error(p.error || 'Could not get the BCH amount. Please try again.');
    plainInfo = p;
    const uri = p.uri.startsWith('bitcoincash:') || p.uri.startsWith('bchtest:') ? p.uri : `bitcoincash:${p.uri}`;
    $('plain-qr').innerHTML = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    $('plain-amount').textContent = `${trimBch(p.bch)} BCH`;
    $('plain-address').textContent = p.address;
    $('plain-open').href = uri;
    $('plain-open').textContent = isMobile ? 'Open in my wallet' : 'Open my wallet app';
    $('plain-web').classList.toggle('hidden', isMobile);
    $('plain-msg').textContent = 'Waiting for your payment… This page updates by itself.';
    stopPlain();
    plainTimer = setInterval(checkPlainNow, 4000);
  } catch (e) {
    report(e, false);
    $('plain-msg').textContent = e.message;
  }
}
async function checkPlainNow() {
  try {
    const r = await fetch(`/api/invoice/${invoiceId}/check`, { method: 'POST' });
    if (!r.ok) return;
    const fresh = await r.json();
    if (fresh.status === 'paid') { stopPlain(); showPlain(false); invoice = fresh; render(); }
  } catch { /* offline for a moment: keep waiting */ }
}
$('plain-btn').addEventListener('click', startPlain);

// ---------- step 1: how would you like to pay? ----------
// Under $1, USDT/USDC fees would be more than 10%, so small invoices (the 5¢ demo) go straight to Bitcoin Cash.
const isSmall = () => !!invoice && invoice.amountCents < 100;
function showChooser() {
  if (isSmall()) return showBch();
  $('choose-box').classList.remove('hidden');
  $('bch-box').classList.add('hidden');
  $('bridge-panel').classList.add('hidden');
}
function showBch() {
  $('choose-box').classList.add('hidden');
  $('bridge-panel').classList.add('hidden');
  $('bch-box').classList.remove('hidden');
  $('bch-back').classList.toggle('hidden', isSmall());
}
$('choose-bch').addEventListener('click', showBch);
$('bch-back').addEventListener('click', () => { cancel(); showChooser(); });

// ---------- pay with USDT or USDC (Cash Bridge changes it into ParyonUSD) ----------
let coins = null, bridgeCoin = null, bridgeOrder = null, bridgeTimer = null, bridgeClock = null, lastNear = null;
// Exchanges take their withdrawal fee out of what the payer types, so the payer says where they send from
// and gets the exact number to type. Remembered per invoice, so a reload shows the same advice.
const FROM_KEY = `payday-bridge-from-${invoiceId}`;
let bridgeFrom = localStorage.getItem(FROM_KEY) || '';
const GAS = { 'BNB Chain (BEP-20)': 'BNB', Base: 'ETH on Base', Solana: 'SOL', 'Tron (TRC-20)': 'TRX', 'Ethereum (ERC-20)': 'ETH' };
const coinsText = (n) => Number(n).toFixed(2);
function pickFrom(from) {
  bridgeFrom = from;
  localStorage.setItem(FROM_KEY, from);
  $('bridge-from').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.from === from)));
  $('bridge-error').textContent = '';
}
$('bridge-from').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => pickFrom(b.dataset.from)));
if (bridgeFrom) pickFrom(bridgeFrom);
function renderHowTo(order) {
  const amt = coinsText(order.sendAmount), sym = order.coin.symbol;
  const box = $('bridge-howto');
  if (bridgeFrom === 'wallet') {
    box.innerHTML = 'Send exactly <b></b>. Your wallet takes its network fee separately in <b></b>, so keep a little in it.';
    const b = box.querySelectorAll('b'); b[0].textContent = `${amt} ${sym}`; b[1].textContent = GAS[order.coin.network] || 'the network coin';
  } else {
    box.innerHTML = "<b>From an exchange?</b> It takes its fee out of what you type. Type <b></b> plus the exchange's fee. For example, if the fee is 0.10, type <b></b>. On its last screen, the amount received must be <b></b> or a little more.";
    const b = box.querySelectorAll('b'); b[1].textContent = amt; b[2].textContent = coinsText(Number(order.sendAmount) + 0.1); b[3].textContent = amt;
  }
}
const REFUND_HINT = { 'Tron (TRC-20)': 'T…', Solana: 'Your Solana address' };
const bridgeWaiting = (state) => state === 'awaiting_deposit' || state === 'not_started';
function showBridge(on) {
  if (busy) return;
  $('bridge-panel').classList.toggle('hidden', !on);
  $('choose-box').classList.toggle('hidden', on);
  $('bch-box').classList.add('hidden');
  if (!on) stopBridge();
}
function stopBridge() {
  clearInterval(bridgeTimer); clearInterval(bridgeClock);
  bridgeTimer = bridgeClock = null;
}
function pickCoin(c) {
  bridgeCoin = c;
  $('bridge-coins').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.coin === c.id)));
  $('bridge-refund-coin').textContent = `${c.symbol} (${c.network})`;
  $('bridge-refund').placeholder = REFUND_HINT[c.network] || '0x…';
  $('bridge-error').textContent = '';
}
async function openBridge() {
  showBridge(true);
  $('bridge-payee').textContent = invoice.payeeName;
  $('bridge-pick').classList.remove('hidden');
  $('bridge-send').classList.add('hidden');
  if (coins) return;
  try { coins = await (await fetch('/api/bridge/coins')).json(); } catch {
    $('bridge-error').textContent = 'Could not load the payment options. Check your internet and try again.';
    return;
  }
  $('bridge-coins').innerHTML = '';
  const tooSmall = (c) => c.minUsd && invoice.amountCents < c.minUsd * 100;
  for (const c of coins) {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.coin = c.id; b.disabled = !!tooSmall(c); b.setAttribute('aria-pressed', 'false');
    b.innerHTML = '<span class="seg-title"></span><span class="seg-sub"></span>';
    b.querySelector('.seg-title').textContent = c.symbol;
    b.querySelector('.seg-sub').textContent = tooSmall(c) ? `${c.network} · from $${c.minUsd}` : c.network;
    b.addEventListener('click', () => pickCoin(c));
    $('bridge-coins').append(b);
  }
  const first = coins.find((c) => !tooSmall(c));
  if (first) pickCoin(first);
}
async function startBridge() {
  if (!bridgeCoin) { $('bridge-error').textContent = 'Pick what you are sending.'; return; }
  const refund = $('bridge-refund').value.trim();
  if (!refund) {
    $('bridge-error').textContent = `Paste your ${bridgeCoin.symbol} address on ${bridgeCoin.network}, so a refund can reach you.`;
    $('bridge-refund').focus();
    return;
  }
  if (!bridgeFrom) { $('bridge-error').textContent = 'Say where you are sending from, so Payday can tell you the exact amount to type.'; return; }
  const btn = $('bridge-go');
  btn.disabled = true; btn.textContent = 'Getting your payment address…';
  $('bridge-error').textContent = '';
  try {
    const r = await fetch(`/api/invoice/${invoiceId}/bridge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ coin: bridgeCoin.id, refund }) });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Could not get a payment address. Please try again.');
    await showBridgeOrder(data);
  } catch (e) {
    report(e, false);
    $('bridge-error').textContent = /failed to fetch|networkerror|load failed/i.test(e.message) ? 'Connection problem. Check your internet and try again.' : e.message;
  } finally {
    btn.disabled = false; btn.textContent = 'Get payment address';
  }
}
async function showBridgeOrder(order, meaning = '') {
  bridgeOrder = order;
  if ($('bridge-panel').classList.contains('hidden')) showBridge(true);
  $('bridge-pick').classList.add('hidden');
  $('bridge-send').classList.remove('hidden');
  $('bridge-amount').textContent = `${order.sendAmount} ${order.coin.symbol}`;
  $('bridge-network').textContent = order.coin.network;
  const feeCents = Math.round(parseFloat(order.sendAmount) * 100) - invoice.amountCents;
  $('bridge-fee').textContent = feeCents > 0 ? usd(invoice.amountCents) + ' for the invoice, plus about ' + usd(feeCents) + ' in network fees.' : '';
  $('bridge-address').textContent = order.depositAddress;
  $('bridge-qr').innerHTML = await QRCode.toString(order.depositAddress, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  $('bridge-track').href = order.track;
  renderHowTo(order);
  renderBridgeState(order.state, meaning);
  stopBridge();
  bridgeTimer = setInterval(pollBridge, 8000);
  bridgeClock = setInterval(() => renderBridgeState(bridgeOrder.state), 15000);
}
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function renderBridgeState(state, meaning = '') {
  const near = lastNear;
  const sym = bridgeOrder.coin.symbol;
  const short = near?.status === 'INCOMPLETE_DEPOSIT' && near.deposited && near.needed;
  const waiting = bridgeWaiting(state) && !short;
  const left = bridgeOrder.sendBy - Date.now();
  const expired = waiting && left <= 0 && !near?.deposited;
  $('bridge-left').textContent = left > 120000 ? `${Math.floor(left / 60000)} minutes` : 'a minute or two';
  $('bridge-spin').classList.toggle('hidden', expired || state === 'refunded');
  let msg;
  const extra = near?.deposited && near?.needed ? Number(near.deposited) - Number(near.needed) : 0;
  if (state === 'refunded' || near?.status === 'REFUNDED') msg = `Your money went back to your refund address${near?.refunded ? ` (${near.refunded} ${sym})` : ''}. Nothing was paid. Tap Back to try again.`;
  else if (short) {
    const missing = coinsText(Number(near.needed) - Number(near.deposited));
    const by = near.refundAt ? clock(near.refundAt) : 'the deadline';
    msg = `We received ${near.deposited} of ${near.needed} ${sym}, so it's not paid yet. Send ${missing} ${sym} more to the same address before ${by}. Can't send that little? Do nothing: the ${near.deposited} ${sym} goes back to your refund address automatically after ${by}.`;
  }
  else if (expired) msg = "This address has expired. Don't send anything to it. Tap Back to get a new one.";
  else if (waiting) msg = 'Waiting for your payment… This page updates by itself.';
  else msg = `Cash Bridge has your payment and is changing it into dollars for ${invoice.payeeName}. This takes about a minute, and you can close this page.` + (extra > 0.009 ? ` You sent ${coinsText(extra)} ${sym} more than needed: that extra goes back to your refund address.` : '');
  $('bridge-msg').textContent = msg;
  for (const id of ['bridge-copy-amount', 'bridge-copy-address']) $(id).disabled = expired;
  $('bridge-qr').classList.toggle('hidden', expired);
}
async function pollBridge() {
  try {
    const r = await fetch(`/api/invoice/${invoiceId}/bridge`);
    if (!r.ok) return;
    const data = await r.json();
    bridgeOrder = data.order;
    lastNear = data.near || null;
    if (data.invoice?.status === 'paid') { stopBridge(); showBridge(false); invoice = data.invoice; render(); return; }
    renderBridgeState(data.order.state, data.meaning);
  } catch { /* offline for a moment: keep waiting */ }
}
// A payer who reloads (or comes back on another device) while a USDT/USDC payment is open sees it again.
async function resumeBridge() {
  try {
    const r = await fetch(`/api/invoice/${invoiceId}/bridge`);
    if (!r.ok) return;
    const data = await r.json();
    if (data.invoice?.status === 'paid') { invoice = data.invoice; render(); return; }
    const o = data.order;
    if (o.state === 'refunded' || (bridgeWaiting(o.state) && o.sendBy < Date.now())) return;
    $('bridge-payee').textContent = invoice.payeeName;
    lastNear = data.near || null;
    await showBridgeOrder(o, data.meaning);
  } catch { /* no open payment */ }
}
$('bridge-btn').addEventListener('click', openBridge);
$('bridge-go').addEventListener('click', startBridge);
$('bridge-back').addEventListener('click', () => {
  const sending = !$('bridge-send').classList.contains('hidden');
  if (sending && bridgeOrder && !bridgeWaiting(bridgeOrder.state) && bridgeOrder.state !== 'refunded') {
    $('bridge-msg').textContent = 'Your payment is on its way, so this page is staying here until it lands.';
    return;
  }
  showBridge(false);
  showChooser();
});
$('bridge-copy-amount').addEventListener('click', (e) => bridgeOrder && copyText(bridgeOrder.sendAmount, e.currentTarget, 'Copy amount'));
$('bridge-copy-address').addEventListener('click', (e) => bridgeOrder && copyText(bridgeOrder.depositAddress, e.currentTarget, 'Copy address'));

// ---------- share the receipt (image or PDF) ----------
$('share-receipt').addEventListener('click', () => {
  const open = $('share-options').classList.toggle('hidden') === false;
  $('share-receipt').setAttribute('aria-expanded', String(open));
});
// Phones open the share sheet (WhatsApp, email…); elsewhere the file downloads.
async function shareReceipt(kind, btn) {
  const url = kind === 'pdf' ? `/i/${invoiceId}.pdf` : `/i/${invoiceId}.png`;
  const name = `payday-receipt-${invoiceId}.${kind}`;
  const label = btn.textContent;
  btn.textContent = 'Preparing…';
  try {
    const blob = await (await fetch(url)).blob();
    const file = new File([blob], name, { type: kind === 'pdf' ? 'application/pdf' : 'image/png' });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: 'Payment receipt', text: `Receipt for ${invoice.description}, paid with Payday` });
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.append(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    }
  } catch (e) {
    if (e?.name !== 'AbortError') { const a = document.createElement('a'); a.href = url; a.download = name; a.click(); }
  } finally {
    btn.textContent = label;
  }
}
$('share-png').addEventListener('click', (e) => shareReceipt('png', e.currentTarget));
$('share-pdf').addEventListener('click', (e) => shareReceipt('pdf', e.currentTarget));
$('plain-back').addEventListener('click', () => { stopPlain(); showPlain(false); setStep('idle', 'Works with Paytaca, Selene, Cashonize and other WizardConnect wallets.'); });
$('plain-copy-amount').addEventListener('click', (e) => plainInfo && copyText(trimBch(plainInfo.bch), e.currentTarget, 'Copy amount'));
$('plain-copy-address').addEventListener('click', (e) => plainInfo && copyText(plainInfo.address, e.currentTarget, 'Copy address'));

// ---------- events ----------
document.querySelectorAll('#seg button').forEach((b) => b.addEventListener('click', () => {
  method = b.dataset.method;
  document.querySelectorAll('#seg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  renderSendAmount();
}));
$('pay-btn').addEventListener('click', startPayment);
async function copyWalletLink() {
  if (!session) return;
  let copied = false;
  try {
    await navigator.clipboard.writeText(session.uri);
    copied = true;
  } catch {
    const box = document.createElement('textarea');
    box.value = session.uri;
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.append(box);
    box.select();
    try { copied = document.execCommand('copy'); } catch { /* handled below */ }
    box.remove();
  }
  if (copied) session.markCopied();
  $('copy-link').textContent = copied ? 'Link copied ✓' : 'Copy failed: scan the code instead';
}
$('copy-link').addEventListener('click', copyWalletLink);
$('qr').addEventListener('click', copyWalletLink);
$('cancel-btn').addEventListener('click', cancel);

// If it gets paid from another device, update this page too.
setInterval(async () => {
  if (!invoice || invoice.status === 'paid' || busy) return;
  try {
    const r = await fetch(`/api/invoice/${invoiceId}`);
    if (r.ok) { const fresh = await r.json(); if (fresh.status === 'paid') { invoice = fresh; render(); } }
  } catch { /* offline: ignore */ }
}, 10000);

async function load() {
  const [invRes, cfgRes] = await Promise.all([fetch(`/api/invoice/${encodeURIComponent(invoiceId)}`), fetch('/api/config')]);
  cfg = await cfgRes.json();
  $('loading').classList.add('hidden');
  if (!invRes.ok) {
    if (invRes.status >= 500) { // the invoice may be fine: Payday just can't look it up now
      $('notfound').querySelector('h1').textContent = 'This invoice can\'t be opened right now';
      $('notfound').querySelector('p').textContent = 'Your link is fine. Payday can\'t reach its records at the moment, so please try again in a few minutes.';
    }
    $('notfound').classList.remove('hidden');
    return;
  }
  invoice = await invRes.json();
  fetch('/api/seen', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invoiceId, referrer: document.referrer }) }).catch(() => {});
  $('invoice').classList.remove('hidden');
  render();
  // A phone may have reloaded this page while the payer was in their wallet: carry on where they left off.
  const pairing = loadPairing(invoiceId);
  // Came from the home page's "Try it" button: show the wallet QR straight away.
  const autoConnect = new URLSearchParams(location.search).get('connect') === '1';
  if (autoConnect) history.replaceState(null, '', location.pathname);
  if (pairing && invoice.status === 'paid') forgetPairing(invoiceId);
  else if (pairing) {
    showBch();
    if (pairing.method) selectMethod(pairing.method);
    startPayment();
  } else if (autoConnect && invoice.status !== 'paid') { showBch(); startPayment(); }
  else if (invoice.status !== 'paid') { showChooser(); resumeBridge(); }
  try { rates = await (await fetch('/api/rates')).json(); render(); } catch { /* optional */ }
}
load();
