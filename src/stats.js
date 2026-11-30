// Private stats: how much has moved through Payday. Only Finney gets the link (the bot's /stats command).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { report } from './db.js';
import { normalizeAddress } from './address.js';

// The page key: STATS_KEY if set, otherwise derived from the bot token, so there's nothing extra to configure.
export function statsKey() {
  if (process.env.STATS_KEY) return process.env.STATS_KEY;
  if (!config.botToken) return '';
  return createHmac('sha256', config.botToken).update('payday-stats').digest('hex').slice(0, 32);
}

export function keyMatches(given) {
  const want = statsKey();
  if (!want || typeof given !== 'string' || given.length !== want.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

export const statsUrl = () => `${config.baseUrl}/stats?key=${statsKey()}`;

const DAY = 86400000;

// demo = a 5¢ "Try it" invoice; own = paid to Finney (his tests and his own clients); other = another freelancer got paid.
export function kindOf(inv, ownToken = normalizeAddress(config.demoAddress)?.tokenAddress) {
  if (inv.description === 'Payday demo payment' && inv.client === 'You') return 'demo';
  const payee = normalizeAddress(inv.payee_address)?.tokenAddress;
  if ((ownToken && payee === ownToken) || (config.demoChatId && Number(inv.chat_id) === config.demoChatId)) return 'own';
  return 'other';
}

export function methodOf(inv) {
  if (inv.via_bridge && Number(inv.via_bridge) !== 0) return 'USDT/USDC';
  return inv.paid_with === 'PUSD' ? 'ParyonUSD' : 'BCH';
}

export function summarize(paid, counts, nowMs = Date.now()) {
  const rows = paid.map((inv) => ({ ...inv, kind: kindOf(inv), method: methodOf(inv) }));
  const sum = (list) => list.reduce((t, r) => t + Number(r.amount_cents), 0);
  const thisWeek = (list) => list.filter((r) => Number(r.paid_at) >= nowMs - 7 * DAY);
  const other = rows.filter((r) => r.kind === 'other');
  const demos = rows.filter((r) => r.kind === 'demo');
  return {
    otherCount: other.length,
    otherCents: sum(other),
    otherFreelancers: new Set(other.map((r) => normalizeAddress(r.payee_address)?.tokenAddress || r.payee_address)).size,
    otherThisWeek: thisWeek(other).length,
    otherUsdt: other.filter((r) => r.method === 'USDT/USDC').length,
    ownCount: rows.filter((r) => r.kind === 'own').length,
    demoCount: demos.length,
    demoThisWeek: thisWeek(demos).length,
    demoCents: sum(demos),
    invoicesSent: Number(counts.invoices || 0),
    freelancersSignedUp: Number(counts.freelancers || 0),
    // The list: real payments (others' and yours), newest first. Demos are summed up in one line instead.
    recent: rows.filter((r) => r.kind !== 'demo').slice(0, 20),
  };
}

export async function getStats() {
  const [paid, counts] = await Promise.all([report.paid(), report.counts()]);
  return summarize(paid, counts);
}

// Whole dollars drop the cents ($70), small amounts keep them ($5.13, 15¢).
export function short(cents) {
  const c = Number(cents);
  if (c < 100) return `${c}¢`;
  const opts = c % 100 === 0 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  return `$${(c / 100).toLocaleString('en-US', opts)}`;
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function ago(ms, nowMs = Date.now()) {
  const d = Math.max(0, nowMs - Number(ms));
  if (d < 3600000) return 'just now';
  if (d < DAY) return `${plural(Math.floor(d / 3600000), 'hour')} ago`;
  if (d < 2 * DAY) return 'yesterday';
  if (d < 60 * DAY) return `${plural(Math.floor(d / DAY), 'day')} ago`;
  return new Date(Number(ms)).toLocaleDateString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric' });
}

const toGo = (s) => Math.max(0, 10 - s.otherCount);
const goalLine = (s) => (toGo(s) ? `${toGo(s)} more to go public.` : 'You hit 10: time to share these numbers in public 🎉');

export function statsText(s) {
  return [
    '📊 <b>Payday stats</b>',
    '',
    `Freelancers who got paid: <b>${s.otherCount}</b> (${short(s.otherCents)}). Not counting you.`,
    `This week: ${plural(s.otherThisWeek, 'payment')} · paid with USDT: ${s.otherUsdt}`,
    `Set up the bot: ${s.freelancersSignedUp} · invoices sent: ${s.invoicesSent}`,
    goalLine(s),
  ].join('\n');
}

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function statsPage(s, nowMs = Date.now()) {
  const pct = Math.min(100, s.otherCount * 10);
  const proof = (r) => (r.txid ? ` · <a href="https://explorer.bch.ninja/tx/${esc(r.txid)}" target="_blank" rel="noopener">proof</a>` : '');
  const row = (r) => (r.kind === 'own'
    ? `<div class="pay mine"><div><b>You</b> ← ${esc(r.client)}<small>${ago(r.paid_at, nowMs)} · ${r.method} · not counted${proof(r)}</small></div><div class="amt">${short(r.amount_cents)}</div></div>`
    : `<div class="pay"><div><b>${esc(r.payee_name)}</b> ← ${esc(r.client)}<small>${ago(r.paid_at, nowMs)} · ${r.method}${proof(r)}</small></div><div class="amt">${short(r.amount_cents)}</div></div>`);
  const demoRow = s.demoCount
    ? `<div class="pay mine"><div><b>5¢ demos</b><small>${s.demoThisWeek} this week · ${s.demoCount} all time · not counted</small></div><div class="amt">${short(s.demoCents)}</div></div>`
    : '';
  const list = s.recent.map(row).join('') + demoRow || '<div class="pay mine"><div>No payments yet.</div></div>';
  const updated = new Date(nowMs).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>Payday stats</title>
<link rel="icon" href="/icon.svg"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Outfit:wght@400..800&display=swap">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #f1ede5; color: #24212a; font-family: Outfit, system-ui, sans-serif; }
  main { max-width: 520px; margin: 0 auto; padding: 22px 16px 40px; }
  .top { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 16px; color: #5e5862; margin-bottom: 18px; }
  .top img { width: 28px; height: 28px; border-radius: 8px; }
  .top .lock { margin-left: auto; font-weight: 500; font-size: 12px; background: #fff; padding: 4px 10px; border-radius: 99px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .t { border-radius: 22px; padding: 16px; min-height: 122px; display: flex; flex-direction: column; justify-content: space-between; }
  .t small { font-size: 14px; font-weight: 600; } .t b { font-size: 34px; font-weight: 800; line-height: 1.05; } .t span { font-size: 13px; }
  .big { grid-column: span 2; background: #5b37e6; color: #fff; min-height: 172px; }
  .big b { font-size: 54px; } .big span { color: #ddd4ff; font-size: 14px; }
  .bar { height: 9px; background: rgba(255,255,255,.25); border-radius: 9px; overflow: hidden; margin-top: 8px; }
  .bar i { display: block; height: 100%; width: ${pct}%; background: #ffd75e; }
  .y { background: #ffd75e; } .o { background: #ff8a3d; } .k { background: #24212a; color: #fff; } .k span { color: #cfc9d4; } .g { background: #dcf3e2; color: #087443; }
  h3 { font-size: 16px; margin: 22px 4px 8px; }
  .pay { display: flex; justify-content: space-between; align-items: center; gap: 10px; background: #fff; border-radius: 16px; padding: 12px 14px; margin-bottom: 8px; font-size: 15px; }
  .pay small { display: block; color: #5e5862; font-size: 13px; margin-top: 2px; }
  .amt { font-weight: 800; font-size: 18px; white-space: nowrap; }
  .mine { opacity: .55; }
  a { color: #5b37e6; }
  footer { color: #5e5862; font-size: 13px; text-align: center; margin-top: 18px; }
  /* Desktop: the big tile on the left half, the four small tiles in a 2x2 beside it, payments in two columns below */
  @media (min-width: 900px) {
    main { max-width: 1120px; padding: 40px 32px 56px; }
    .top { font-size: 20px; margin-bottom: 24px; } .top img { width: 36px; height: 36px; border-radius: 10px; }
    .top .lock { font-size: 13px; padding: 6px 14px; }
    .grid { grid-template-columns: repeat(4, 1fr); grid-template-rows: repeat(2, minmax(150px, auto)); gap: 14px; }
    .t { border-radius: 26px; padding: 22px; } .t small { font-size: 15px; } .t b { font-size: 44px; } .t span { font-size: 14px; }
    .big { grid-column: 1 / span 2; grid-row: 1 / span 2; padding: 30px; }
    .big small { font-size: 18px; } .big b { font-size: 88px; } .big span { font-size: 16px; }
    .bar { height: 12px; margin-top: 12px; }
    h3 { font-size: 19px; margin: 34px 4px 12px; }
    .list { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; } .list .pay { margin-bottom: 0; padding: 16px 18px; }
    footer { margin-top: 28px; }
  }
</style></head><body><main>
  <div class="top"><img src="/icon.svg" alt="">Payday stats<span class="lock">🔒 Only you</span></div>
  <div class="grid">
    <div class="t big"><small>Freelancers who got paid</small><b>${s.otherCount} · ${short(s.otherCents)}</b><div><span>Not counting you. ${goalLine(s)}</span><div class="bar"><i></i></div></div></div>
    <div class="t y"><small>This week</small><b>${s.otherThisWeek}</b><span>${s.otherThisWeek === 1 ? 'payment' : 'payments'}</span></div>
    <div class="t o"><small>Paid with USDT</small><b>${s.otherUsdt}</b><span>of ${plural(s.otherCount, 'payment')}</span></div>
    <div class="t k"><small>Set up the bot</small><b>${s.freelancersSignedUp}</b><span>freelancers, incl. you</span></div>
    <div class="t g"><small>Invoices sent</small><b>${s.invoicesSent}</b><span>all time, not counting demos</span></div>
  </div>
  <h3>Latest payments</h3>
  <div class="list">${list}</div>
  <footer>Updated ${esc(updated)} (Lagos) · 🔒 Don't share this link</footer>
</main></body></html>`;
}
