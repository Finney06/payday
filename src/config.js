import { readFileSync, existsSync } from 'node:fs';

// Tiny .env loader so we don't need another dependency.
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// Treat placeholder values typed into a hosting dashboard as empty.
const opt = (v) => (!v || /^(none|-|n\/a|todo)$/i.test(v.trim()) ? '' : v.trim());

export const config = {
  botToken: process.env.BOT_TOKEN || '',
  botUsername: process.env.BOT_USERNAME || '',
  baseUrl: (process.env.BASE_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL && `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`) || 'http://localhost:3000').replace(/\/$/, ''),
  // A preview build on Vercel must not take the live bot over.
  live: !process.env.VERCEL || process.env.VERCEL_ENV === 'production',
  home: (process.env.HOME_URL || 'https://payday-bch.vercel.app').replace(/\/$/, ''),
  // Vercel without a database: the website runs as a demo. A sample invoice is made and paid on the page, and no money moves.
  demoOnly: Boolean(process.env.VERCEL) && !process.env.DATABASE_URL,
  port: Number(process.env.PORT || 3000),
  dbPath: process.env.DB_PATH || './data/payday.db',
  network: process.env.NETWORK || 'mainnet', // mainnet | chipnet
  // Hackathon banner + "Try it" demo invoice
  repoUrl: process.env.REPO_URL || 'https://github.com/Finney06/payday',
  slidesUrl: opt(process.env.SLIDES_URL),
  emberAddress: opt(process.env.EMBER_ADDRESS) || 'bitcoincash:zzhuv665eghtsamz4n4hhjjwkwutruu5s5zpqke8x0',
  demoName: process.env.DEMO_NAME || 'Finney Osajere',
  demoAddress: process.env.DEMO_ADDRESS || '',
  demoChatId: process.env.DEMO_CHAT_ID ? Number(process.env.DEMO_CHAT_ID) : null,
  demoCents: Number(process.env.DEMO_CENTS || 5),
  // Telegram chat that gets an alert when a payer hits an error (defaults to the demo freelancer's chat)
  alertChatId: process.env.ALERT_CHAT_ID ? Number(process.env.ALERT_CHAT_ID) : (process.env.DEMO_CHAT_ID ? Number(process.env.DEMO_CHAT_ID) : null),
  // ParyonUSD CashToken category on mainnet
  pusdCategory: '2469acc5afa4b10cb5b5c04afb89c3a3ffd61c5da9c01e26d00951cae2a02544',
};
