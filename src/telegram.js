// How the bot gets its messages. On the web, Telegram sends them to the site (a webhook), so nothing has to
// stay awake for them. On a laptop, which Telegram can't reach, the bot asks for them instead (long polling).
import { createHash, timingSafeEqual } from 'node:crypto';
import { updates } from './db.js';

const hash = (s) => createHash('sha256').update(s).digest('hex');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export function createTelegram(bot, { baseUrl, botToken, live = true }) {
  const isPublic = baseUrl.startsWith('https://');
  const path = '/telegram';
  // Telegram sends this back with every message, so nobody else can pose as Telegram.
  const secret = hash(`payday webhook ${botToken}`);
  const accepts = (header) => timingSafeEqual(Buffer.from(hash(String(header || ''))), Buffer.from(hash(secret)));

  const handled = new Set(); // Telegram repeats a message when it isn't sure it arrived
  let queue = Promise.resolve();
  let online;
  const ready = new Promise((resolve) => { online = resolve; });

  // Takes one message from Telegram: each is handled once, one at a time, in the order they came.
  function receive(update) {
    const id = update?.update_id;
    if (!Number.isInteger(id) || handled.has(id)) return queue;
    handled.add(id);
    if (handled.size > 1000) handled.delete(handled.values().next().value);
    queue = queue.then(async () => {
      await ready;
      try {
        // Another copy of the app may have had it already.
        if (isPublic && !(await updates.claim(id))) return;
        await bot.handleUpdate(update);
      } catch (err) {
        console.error('Bot error:', err.error?.message || err.message || err);
      }
    });
    return queue;
  }

  async function register() {
    const url = `${baseUrl}${path}`;
    for (;;) {
      try {
        if ((await bot.api.getWebhookInfo()).url === url) return;
        // One message at a time, so a chat's messages keep their order. Messages already waiting are kept.
        await bot.api.setWebhook(url, { secret_token: secret, allowed_updates: ['message', 'callback_query'], max_connections: 1 });
        return;
      } catch (err) {
        console.error(`Telegram webhook not set (${err.description || err.message}); retrying in 30s`);
        await pause(30_000);
      }
    }
  }

  async function poll() {
    // Asking for messages would switch the live site's webhook off, and its bot would go quiet.
    const { url } = await bot.api.getWebhookInfo();
    if (url) {
      console.warn(`This bot's messages go to ${new URL(url).host}, so it is off here. To try it locally, use another bot's token.`);
      return;
    }
    for (;;) {
      try {
        await bot.start({ drop_pending_updates: true });
        return; // stopped on purpose
      } catch (err) {
        console.error(`Bot polling stopped (${err.description || err.message}); retrying in 10s`);
        await pause(10_000);
      }
    }
  }

  return {
    path,
    secret,
    isPublic,
    accepts,
    receive,
    /** Connects the bot; returns its username. */
    async start() {
      await bot.init();
      online();
      if (isPublic) { if (live) await register(); }
      else poll().catch((err) => console.error('Bot is off:', err.description || err.message));
      console.log(`Telegram bot @${bot.botInfo.username} is live (${isPublic ? 'webhook' : 'polling'})`);
      return bot.botInfo.username;
    },
    /** Finishes the messages it has. The webhook stays: Telegram's next message has to find the way back. */
    async stop() {
      await bot.stop();
      await queue;
    },
  };
}
