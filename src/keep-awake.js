// Render gives an account 750 free running hours a month, shared by all its free apps, and suspends every one
// of them when they are used up. Two apps kept awake day and night get there in 16 days (December 2026).
// So Payday may sleep: Render stops it after 15 minutes without a request, and the next visitor or Telegram
// message starts it again. It only holds itself awake, by requesting its own public address, while it is
// watching for a payment, because people close the page after they pay.
export function startKeepAwake(baseUrl, isWatching, everyMs = 10 * 60 * 1000) {
  if (!baseUrl.startsWith('https://')) return null; // local development: nothing to keep awake
  const ping = async () => {
    if (!isWatching()) return;
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) console.error(`Keep-awake ping returned ${res.status}`);
    } catch (err) {
      console.error(`Keep-awake ping failed: ${err.message}`);
    }
  };
  const timer = setInterval(ping, everyMs);
  timer.unref();
  return timer;
}
