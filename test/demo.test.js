// On Vercel with no database, Payday runs as a demo: nothing on the website leads to an error. Run: npm test
process.env.NODE_ENV = 'test';
process.env.VERCEL = '1';
process.env.DATABASE_URL = '';
process.env.BASE_URL = 'http://localhost';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { createWeb } = await import('../src/web.js');

test('without a database the website is a demo', async () => {
  const server = createWeb({ getBotUsername: () => '' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const get = (path) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { redirect: 'manual' });

  assert.equal((await (await get('/api/config')).json()).demo, true);
  for (const path of ['/try', '/try?connect=1']) {
    const res = await get(path);
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get('location'), '/?demo=1#make');
  }
  server.close();
  server.closeAllConnections();
});

test('in the demo, no button on the home page opens the bot', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const bot = html.match(/<a [^>]*t\.me\/PaydayInvoiceBot[^>]*>/g);
  assert.ok(bot.length >= 4);
  for (const link of bot) assert.match(link, /data-demo-href="https:\/\/youtu\.be\//);
});
