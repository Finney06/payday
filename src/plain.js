// "Pay with any wallet": a plain BCH QR code (BIP21) for wallets without WizardConnect.
// A plain payment can't carry Payday's invoice tag, so each invoice gets its own exact amount
// (a few extra satoshis), and Payday watches the freelancer's address for that amount.
import { createHash } from 'node:crypto';
import { invoices, quotes } from './db.js';
import { normalizeAddress, scripthashOf } from './address.js';
import { chain } from './chain.js';
import { quoteBch } from './payments.js';

const WATCH_FOR = 60 * 60 * 1000;            // how long a QR code's amount holds
export const LATE = 7 * 24 * 60 * 60 * 1000; // a payment seen later than that is still recognised for a week
const watching = new Set(); // the invoices this process looks out for by itself

/** True while a QR code someone may still pay is being watched. */
export const watchingPlain = () => watching.size > 0;

// The invoice's exact amount: the quote plus 1-999 sats (at most a fraction of a cent) picked from the
// invoice id. `taken` holds amounts other open invoices to the same address already use.
export function uniqueSats(baseSats, invoiceId, taken = new Set()) {
  const start = Math.ceil(baseSats);
  let offset = (createHash('sha256').update(String(invoiceId)).digest().readUInt16BE(0) % 999) + 1;
  for (let i = 0; i < 999 && taken.has(start + offset); i++) offset = (offset % 999) + 1;
  return start + offset;
}

// The coin that pays this invoice: exactly the amount, plain BCH, not already used by another invoice, and
// new: still unconfirmed, or confirmed no earlier than the block the QR code was shown in.
export function findPayment(utxos, sats, isUsed = () => false, sinceHeight = null) {
  const fresh = (u) => sinceHeight == null || !(u.height > 0) || u.height >= sinceHeight;
  return utxos.find((u) => Number(u.value) === sats && !u.token_data && fresh(u) && !isUsed(u.tx_hash)) || null;
}

export async function plainQuote(inv) {
  const now = Date.now();
  watching.add(inv.id);
  const have = await quotes.get(inv.id);
  if (have && now < have.until) return have;
  const payee = normalizeAddress(inv.payee_address);
  const { sats: base } = await quoteBch(inv);
  const taken = new Set(await quotes.amountsFor(payee.lockingBytecodeHex, now - LATE));
  const q = {
    invoiceId: inv.id,
    sats: uniqueSats(base, inv.id, taken),
    scripthash: scripthashOf(inv.payee_address),
    payeeHex: payee.lockingBytecodeHex,
    address: payee.address,
    sinceHeight: await chain.tipHeight(),
    until: now + WATCH_FOR,
  };
  await quotes.save(q);
  return q;
}

export function bip21(q) {
  return `${q.address}?amount=${(q.sats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '')}`;
}

// Looks once for the plain payment. Returns the updated invoice when it was just paid, else null.
export async function checkPlain(inv) {
  if (inv.status === 'paid') { watching.delete(inv.id); return null; }
  const q = await quotes.get(inv.id);
  if (!q || Date.now() > q.until + LATE) return null;
  const utxos = await chain.listUnspent(q.scripthash);
  const used = new Set();
  for (const u of utxos) if (Number(u.value) === q.sats && await invoices.txidUsed(u.tx_hash)) used.add(u.tx_hash);
  const coin = findPayment(utxos, q.sats, (txid) => used.has(txid), q.sinceHeight);
  if (!coin) return null;
  if (!(await invoices.markPaid(inv.id, coin.tx_hash, 'BCH'))) return null;
  await quotes.remove(inv.id);
  watching.delete(inv.id);
  return invoices.get(inv.id);
}

export async function checkPlainId(id, onPaid) {
  try {
    const inv = await invoices.get(id);
    const paid = inv && await checkPlain(inv);
    if (!inv) watching.delete(id);
    if (paid) onPaid?.(paid);
  } catch (e) { console.error('plain watch', id, e.message); }
}

/** One look at every QR code this process has shown, so a payer can close the page after paying. */
export async function lookForPlain(onPaid) {
  for (const id of [...watching]) {
    const q = await quotes.get(id).catch(() => null);
    if (q && Date.now() > q.until) watching.delete(id);
    else await checkPlainId(id, onPaid);
  }
}

export function startPlainWatcher(onPaid, every = 15_000) {
  const timer = setInterval(() => lookForPlain(onPaid), every);
  timer.unref?.();
  return timer;
}
