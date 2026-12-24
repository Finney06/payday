import { config } from './config.js';
import { createBot, setBotProfile, notifyPaid, notifyDev } from './bot.js';
import { createWeb } from './web.js';
import { startKeepAwake } from './keep-awake.js';
import { createTelegram } from './telegram.js';
import { watchingPlain } from './plain.js';
import { watchingBridge } from './bridge.js';

const bot = createBot();
const telegram = bot && createTelegram(bot, config);
let botUsername = config.botUsername;

const app = createWeb({ getBotUsername: () => botUsername, telegram, onPaid, onAlert: (text, key) => notifyDev(bot, text, key), onActivity: (text, key) => notifyDev(bot, text, key, 'activity') });

function onPaid(inv) {
  notifyPaid(bot, inv);
  const what = inv.chat_id === config.demoChatId && inv.client === 'You' ? 'the 5¢ demo' : 'an invoice';
  notifyDev(bot, `💰 Someone paid ${what} in ${inv.paid_with === 'PUSD' ? 'ParyonUSD' : 'BCH'}.\nProof: https://explorer.bch.ninja/tx/${inv.txid}`, `paid:${inv.id}`, 'activity');
}
const server = app.listen(config.port, () => console.log(`Payday web running on ${config.baseUrl} (port ${config.port}, ${config.network})`));
startKeepAwake(config.baseUrl, () => watchingPlain() || watchingBridge());

if (telegram) {
  try {
    botUsername = await telegram.start();
    setBotProfile(bot);
  } catch (err) {
    console.error('Telegram bot is OFF:', err.description || err.message);
  }
}

async function shutdown(signal) {
  console.log(`${signal}: shutting down`);
  setTimeout(() => process.exit(0), 5000).unref();
  try { await telegram?.stop(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
}
process.on('unhandledRejection', (err) => {
  console.error('unhandled', err);
  notifyDev(bot, `Server error: ${err?.message || err}`, 'server:' + (err?.message || err));
});
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
