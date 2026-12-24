// With the database out of reach, the website still opens and says what is wrong. Run: npm test
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgres://nobody:nothing@127.0.0.1:1/none';
process.env.DEMO_ADDRESS = 'bitcoincash:zzhuv665eghtsamz4n4hhjjwkwutruu5s5zpqke8x0';

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { createWeb } = await import('../src/web.js');

test('pages open, and anything that needs the records says so plainly', async () => {
  const quiet = console.error;
  console.error = () => {};
  const server = createWeb({ getBotUsername: () => '' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const get = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { redirect: 'manual', ...options });

  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/health')).status, 200);
  assert.equal((await get('/pay.html')).status, 200);

  const api = await get('/api/invoice/abcd2345');
  assert.equal(api.status, 503); // not 404: the invoice may well exist
  assert.match((await api.json()).error, /reach its records/);

  for (const path of ['/try', '/pay/abcd2345']) {
    const page = await get(path);
    const text = await page.text();
    assert.equal(page.status, 503, path);
    assert.match(text, /reach its records/);
    assert.doesNotMatch(text, /ECONNREFUSED|at .*\.js/); // no internals on the page
  }

  const broken = await get('/api/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
  assert.equal(broken.status, 400);
  server.close();
  server.closeAllConnections();
  console.error = quiet;
});
