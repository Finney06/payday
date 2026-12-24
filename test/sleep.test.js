// The database is left alone when there is nothing to watch: a free one has monthly hours. Run: npm test
process.env.NODE_ENV = 'test';
process.env.DB_PATH = './data/test-sleep.db';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
rmSync('./data/test-sleep.db', { force: true });

const { bridgeOrders } = await import('../src/db.js');
const { startBridgeWatcher, watchingBridge } = await import('../src/bridge.js');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('with no open order, the database is asked once and then left alone', async () => {
  const real = bridgeOrders.watchable;
  let asked = 0;
  bridgeOrders.watchable = (since) => { asked++; return real(since); };
  const timer = startBridgeWatcher({}, 10);
  timer.ref();
  await pause(120);
  clearInterval(timer);
  assert.equal(asked, 1);
  assert.equal(watchingBridge(), false);
  bridgeOrders.watchable = real;
});

test('a database that cannot be reached is asked again, and nothing counts as watched meanwhile', async () => {
  // Its own copy of the module, so it looks for orders as it does after a start.
  const fresh = await import('../src/bridge.js?again');
  const real = bridgeOrders.watchable;
  let asked = 0;
  bridgeOrders.watchable = async () => { asked++; throw new Error('no database'); };
  const quiet = console.error;
  console.error = () => {};
  const timer = fresh.startBridgeWatcher({}, 10);
  timer.ref();
  await pause(80);
  assert.ok(asked > 1);
  assert.equal(fresh.watchingBridge(), false);

  // It is back, with an order still open from before: that one is watched. (Its invoice is made up, so the
  // test asks nothing of the payment network.)
  bridgeOrders.watchable = async () => [{ order_id: 'o1', invoice_id: 'none', state: 'awaiting_deposit' }];
  await pause(60);
  clearInterval(timer);
  console.error = quiet;
  assert.equal(fresh.watchingBridge(), true);
  bridgeOrders.watchable = real;
});
