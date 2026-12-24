// Payday on Vercel. Files in /public are served as they are; everything else comes here (vercel.json).
import { app, startBot } from '../src/app.js';
import { background } from '../src/background.js';

export default function handler(req, res) {
  background(startBot()); // the first request of each copy connects the bot
  return app(req, res);
}
