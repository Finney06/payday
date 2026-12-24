// The bot's messages by webhook. Run: npm test
process.env.NODE_ENV = 'test';
process.env.DB_PATH = './data/test-telegram.db';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
rmSync('./data/test-telegram.db', { force: true });

const { createTelegram } = await import('../src/telegram.js');
const { createWeb } = await import('../src/web.js');

// A stand-in for the bot: records what it is given and what it asks of Telegram.
function fakeBot({ webhook = '', slow = 0 } = {}) {
  const calls = [];
  const got = [];
  return {
    calls, got, botInfo: { username: 'TestBot' },
    init: async () => calls.push('init'),
    start: async () => calls.push('poll'),
    stop: async () => calls.push('stop'),
    api: {
      setWebhook: async (url, options) => calls.push(['setWebhook', url, options]),
      getWebhookInfo: async () => ({ url: webhook }),
    },
    handleUpdate: async (u) => {
      if (slow) await new Promise((r) => setTimeout(r, slow));
      if (u.broken) throw new Error('handler failed');
      got.push(u.update_id);
    },
  };
}

async function site(bot, baseUrl = 'https://payday.test') {
  const telegram = createTelegram(bot, { baseUrl, botToken: '1:abc' });
  const server = createWeb({ getBotUsername: () => 'TestBot', telegram }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const send = (update, secret = telegram.secret) => fetch(`http://127.0.0.1:${server.address().port}/telegram`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { 'x-telegram-bot-api-secret-token': secret } : {}) }, body: JSON.stringify(update),
  });
  return { telegram, send, close: () => { server.close(); server.closeAllConnections(); } };
}

test('on the web the bot registers its webhook and never polls', async () => {
  const bot = fakeBot();
  const { telegram, close } = await site(bot);
  assert.equal(await telegram.start(), 'TestBot');
  const [, url, options] = bot.calls.find((c) => c[0] === 'setWebhook');
  assert.equal(url, 'https://payday.test/telegram');
  assert.equal(options.secret_token, telegram.secret);
  assert.match(telegram.secret, /^[A-Za-z0-9_-]{1,256}$/); // what Telegram accepts
  assert.ok(!options.drop_pending_updates, 'the message that woke the server must not be thrown away');
  assert.ok(!bot.calls.includes('poll'));
  close();
});

test('only Telegram can post messages', async () => {
  const bot = fakeBot();
  const { telegram, send, close } = await site(bot);
  await telegram.start();
  assert.equal((await send({ update_id: 1 }, 'wrong')).status, 404);
  assert.equal((await send({ update_id: 1 }, '')).status, 404);
  assert.equal((await send({ update_id: 1 })).status, 200);
  await telegram.stop();
  assert.deepEqual(bot.got, [1]);
  close();
});

test('a repeated message is handled once, and messages keep their order', async () => {
  const bot = fakeBot({ slow: 15 });
  const { telegram, send, close } = await site(bot);
  await telegram.start();
  for (const id of [10, 11, 10, 12, 11]) assert.equal((await send({ update_id: id })).status, 200);
  await telegram.stop();
  assert.deepEqual(bot.got, [10, 11, 12]);
  close();
});

test('a message that arrives while the server is waking up waits for the bot', async () => {
  const bot = fakeBot();
  const { telegram, send, close } = await site(bot);
  assert.equal((await send({ update_id: 5 })).status, 200);
  assert.deepEqual(bot.got, []);
  await telegram.start();
  await telegram.stop();
  assert.deepEqual(bot.got, [5]);
  close();
});

test('a message another copy of the app has handled is left alone', async () => {
  const first = fakeBot(), second = fakeBot();
  const a = await site(first), b = await site(second);
  await Promise.all([a.telegram.start(), b.telegram.start()]);
  await a.send({ update_id: 77 });
  await a.telegram.stop();
  await b.send({ update_id: 77 });
  await b.send({ update_id: 78 });
  await b.telegram.stop();
  assert.deepEqual([first.got, second.got], [[77], [78]]);
  a.close(); b.close();
});

test('a preview build does not take the live bot over', async () => {
  const bot = fakeBot();
  await createTelegram(bot, { baseUrl: 'https://payday.test', botToken: '1:abc', live: false }).start();
  assert.ok(!bot.calls.some((c) => c[0] === 'setWebhook'));
});

test('one message that fails does not stop the next', async () => {
  const bot = fakeBot();
  const { telegram, close } = await site(bot);
  await telegram.start();
  telegram.receive({ update_id: 901, broken: true });
  await telegram.receive({ update_id: 902 });
  assert.deepEqual(bot.got, [902]);
  close();
});

test('a laptop polls, but never takes over the live bot', async () => {
  const own = fakeBot();
  await createTelegram(own, { baseUrl: 'http://localhost:3000', botToken: '1:abc' }).start();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(own.calls.includes('poll'));
  assert.ok(!own.calls.some((c) => c[0] === 'setWebhook'));

  const live = fakeBot({ webhook: 'https://payday.test/telegram' });
  await createTelegram(live, { baseUrl: 'http://localhost:3000', botToken: '1:abc' }).start();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(!live.calls.includes('poll'));
});
