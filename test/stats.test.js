// Run: npm test
process.env.DB_PATH = './data/test-stats.db';
process.env.BOT_TOKEN = 'test-token';
process.env.DEMO_ADDRESS = 'bitcoincash:zzhuv665eghtsamz4n4hhjjwkwutruu5s5zpqke8x0';
process.env.NODE_ENV = 'test';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
rmSync('./data/test-stats.db', { force: true });

const { invoices, bridgeOrders } = await import('../src/db.js');
const { getStats, statsKey, keyMatches, statsPage, statsText } = await import('../src/stats.js');
const { createWeb } = await import('../src/web.js');

const MINE = 'bitcoincash:zzhuv665eghtsamz4n4hhjjwkwutruu5s5zpqke8x0';
const OTHER = 'bitcoincash:qrcuqadqrzp2uztjl9wn5sthepkg22majyxw4gmv6p';
const make = (o) => invoices.create({ payeeName: 'Ada', payeeAddress: OTHER, client: 'Tom', description: 'Logo', amountCents: 5000, inputAmount: 50, inputCurrency: 'USD', ...o });

test('stats separate other freelancers from Finney\'s own payments and demos, and spot USDT payments', async () => {
  const demo = await make({ payeeName: 'Finney', payeeAddress: MINE, client: 'You', description: 'Payday demo payment', amountCents: 5 });
  const mine = await make({ payeeName: 'Finney', payeeAddress: MINE.replace('bitcoincash:z', 'bitcoincash:z'), amountCents: 500 });
  const other = await make({});
  const viaUsdt = await make({ amountCents: 2000 });
  await make({ amountCents: 999 }); // unpaid: not counted as a payment
  await invoices.markPaid(demo.id, 'a'.repeat(64), 'BCH');
  await invoices.markPaid(mine.id, 'b'.repeat(64), 'PUSD');
  await invoices.markPaid(other.id, 'c'.repeat(64), 'PUSD');
  await invoices.markPaid(viaUsdt.id, 'd'.repeat(64), 'PUSD');
  await bridgeOrders.create({ orderId: 'o1', invoiceId: viaUsdt.id, orderToken: 't', coin: 'USDT', sendAmount: '20.5', depositAddress: '0x1', refundAddress: '0x2', minOutCents: 2000, sinceHeight: 1, sendBy: Date.now() + 1e6, state: 'paid' });

  const s = await getStats();
  assert.equal(s.otherCount, 2);
  assert.equal(s.otherCents, 7000);
  assert.equal(s.otherFreelancers, 1);
  assert.equal(s.otherThisWeek, 2);
  assert.equal(s.otherUsdt, 1);
  assert.equal(s.ownCount, 1);
  assert.equal(s.demoCount, 1);
  assert.equal(s.demoCents, 5);
  assert.equal(s.invoicesSent, 4); // the 5¢ demo isn't counted as an invoice sent
  assert.equal(s.recent.length, 3); // others' and yours; the demo is summed up separately
  assert.ok(statsText(s).includes('Freelancers who got paid: <b>2</b> ($70)'));
  assert.match(statsText(s), /8 more to go public/);
  const html = statsPage(s);
  assert.match(html, /noindex/);
  assert.match(html, /explorer\.bch\.ninja\/tx\/c{64}/);
  assert.ok(html.includes('5¢ demos'));
  assert.ok(html.includes('<b>You</b> ← Tom'));
});

test('the page stays hidden without the right key', async () => {
  assert.equal(statsKey().length, 32);
  assert.ok(keyMatches(statsKey()));
  assert.ok(!keyMatches('nope'));
  assert.ok(!keyMatches(undefined));
  const app = createWeb({ getBotUsername: () => 'PaydayInvoiceBot' });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/stats`)).status, 404);
    assert.equal((await fetch(`${base}/stats?key=wrong`)).status, 404);
    const ok = await fetch(`${base}/stats?key=${statsKey()}`);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /Freelancers who got paid/);
  } finally { server.close(); }
});
