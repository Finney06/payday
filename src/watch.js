// On Vercel nothing runs between requests. So once someone has a QR code or a USDT order open, the app keeps
// looking for their payment for a few minutes more, even if they close the page. Later payments are found when
// anyone opens the invoice, or by the daily round (/api/watch, vercel.json).
import { background } from './background.js';
import { quotes } from './db.js';
import { checkPlainId, lookForPlain, watchingPlain, LATE } from './plain.js';
import { lookForBridge, watchingBridge } from './bridge.js';

const LOOK_FOR = 4.5 * 60 * 1000; // a function on Vercel's free plan may run for five minutes
let startedAt = 0;

export function keepLooking(events) {
  if (!process.env.VERCEL || Date.now() - startedAt < 2 * 60 * 1000) return;
  startedAt = Date.now();
  const end = startedAt + LOOK_FOR;
  background((async () => {
    for (let round = 0; Date.now() < end; round++) {
      await new Promise((r) => setTimeout(r, 12_000));
      await lookForPlain(events.onPaid);
      if (round % 3 === 0) await lookForBridge(events);
      if (!watchingPlain() && !watchingBridge()) return;
    }
  })());
}

/** One look at every payment still open. Returns how many were found. */
export async function lookOnce(events) {
  let found = 0;
  const onPaid = (inv) => { found++; events.onPaid?.(inv); };
  for (const q of await quotes.unpaidSince(Date.now() - LATE)) await checkPlainId(q.invoiceId, onPaid);
  await lookForBridge({ ...events, onPaid }, true);
  return found;
}
