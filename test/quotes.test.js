// "Pay with any wallet" survives a change of server: the QR code's exact amount is in the database. Run: npm test
process.env.NODE_ENV = 'test';
process.env.DB_PATH = './data/test-quotes.db';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
rmSync('./data/test-quotes.db', { force: true });

const { invoices, quotes } = await import('../src/db.js');
const { chain } = await import('../src/chain.js');
const { checkPlain, checkPlainId, watchingPlain, LATE } = await import('../src/plain.js');

const PAYEE = 'bitcoincash:qrcuqadqrzp2uztjl9wn5sthepkg22majyxw4gmv6p';
const make = () => invoices.create({ payeeName: 'Ada', payeeAddress: PAYEE, client: 'Tom', description: 'Logo', amountCents: 5000, inputAmount: 50, inputCurrency: 'USD' });
const quoteFor = (inv, sats, until) => quotes.save({ invoiceId: inv.id, sats, scripthash: 'aa', payeeHex: 'bb', address: PAYEE, sinceHeight: 900, until });
chain.listUnspent = async () => [{ tx_hash: 'paid1', value: 25123, height: 901 }, { tx_hash: 'old', value: 26000, height: 10 }];

test('a payment is recognised by a copy of the app that never showed the QR code', async () => {
  const inv = await make();
  await quoteFor(inv, 25123, Date.now() + 1000);
  assert.equal(watchingPlain(), false); // nothing is known in this process
  const paid = await checkPlain(inv);
  assert.equal(paid.status, 'paid');
  assert.equal(paid.txid, 'paid1');
  assert.equal(await quotes.get(inv.id), undefined); // done with
});

test('the same coin never pays a second invoice, and an older coin pays none', async () => {
  const again = await make();
  await quoteFor(again, 25123, Date.now() + 1000);
  assert.equal(await checkPlain(again), null);
  const older = await make();
  await quoteFor(older, 26000, Date.now() + 1000);
  assert.equal(await checkPlain(older), null);
});

test('a payment made after the page was closed is found for a week, then no longer', async () => {
  chain.listUnspent = async () => [{ tx_hash: 'late', value: 31000, height: 905 }];
  const gone = await make();
  await quoteFor(gone, 31000, Date.now() - LATE - 1000);
  assert.equal(await checkPlain(gone), null);
  const late = await make();
  await quoteFor(late, 31000, Date.now() - 86400_000);
  assert.deepEqual((await quotes.unpaidSince(Date.now() - LATE)).map((q) => q.invoiceId).includes(late.id), true);
  const told = [];
  await checkPlainId(late.id, (inv) => told.push(inv.id));
  assert.deepEqual(told, [late.id]);
});

test('open invoices to the same wallet know each other\'s amounts', async () => {
  const a = await make();
  await quoteFor(a, 40001, Date.now() + 1000);
  assert.ok((await quotes.amountsFor('bb', Date.now() - LATE)).includes(40001));
});
