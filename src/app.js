// Payday, put together: the bot, the website and what connects them. src/index.js runs it as an ordinary
// server (a laptop); api/index.js runs it on Vercel, one request at a time.
import { config } from './config.js';
import { createBot, setBotProfile, notifyPaid, notifyDev } from './bot.js';
import { createWeb } from './web.js';
import { createTelegram } from './telegram.js';

export const bot = createBot();
export const telegram = bot && createTelegram(bot, config);
let botUsername = config.botUsername;

export const events = {
  onPaid(inv) {
    notifyPaid(bot, inv);
    const what = inv.chat_id === config.demoChatId && inv.client === 'You' ? 'the 5¢ demo' : 'an invoice';
    notifyDev(bot, `💰 Someone paid ${what} in ${inv.paid_with === 'PUSD' ? 'ParyonUSD' : 'BCH'}.\nProof: https://explorer.bch.ninja/tx/${inv.txid}`, `paid:${inv.id}`, 'activity');
  },
  onAlert: (text, key) => notifyDev(bot, text, key),
  onActivity: (text, key) => notifyDev(bot, text, key, 'activity'),
};

export const app = createWeb({ getBotUsername: () => botUsername, telegram, ...events });

/** Connects the Telegram bot, once per process. */
let starting;
export function startBot() {
  if (!telegram) return null;
  return (starting ??= telegram.start().then((username) => {
    if (botUsername !== username) botUsername = username;
    return username;
  }).catch((err) => {
    starting = undefined;
    console.error('Telegram bot is OFF:', err.description || err.message);
  }));
}
export const showProfile = () => bot && setBotProfile(bot);
