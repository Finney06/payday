// Payday as an ordinary server, for a laptop or any host that keeps a process running. The live site runs on
// Vercel (api/index.js), where nothing has to stay awake.
import express from 'express';
import { config } from './config.js';

// The first address, payday-gumx.onrender.com, is in the film, the hackathon entry and old pay links.
// Render only has to pass its visitors on.
if (process.env.RENDER && config.home) {
  const old = express();
  old.get('/health', (_req, res) => res.json({ ok: true }));
  old.use((req, res) => res.redirect(req.method === 'GET' ? 302 : 307, config.home + req.originalUrl));
  old.listen(config.port, () => console.log(`Passing visitors on to ${config.home}`));
} else {
  const { app, telegram, events, startBot, showProfile } = await import('./app.js');
  const { startPlainWatcher } = await import('./plain.js');
  const { startBridgeWatcher } = await import('./bridge.js');
  const { notifyDev } = await import('./bot.js');
  startPlainWatcher(events.onPaid);
  startBridgeWatcher(events);
  const server = app.listen(config.port, () => console.log(`Payday web running on ${config.baseUrl} (port ${config.port}, ${config.network})`));
  startBot()?.then((username) => username && showProfile());

  const shutdown = async (signal) => {
    console.log(`${signal}: shutting down`);
    setTimeout(() => process.exit(0), 5000).unref();
    try { await telegram?.stop(); } catch { /* ignore */ }
    server.close(() => process.exit(0));
  };
  process.on('unhandledRejection', (err) => {
    console.error('unhandled', err);
    events.onAlert(`Server error: ${err?.message || err}`, 'server:' + (err?.message || err));
  });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
