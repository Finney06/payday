// Storage. Uses Postgres when DATABASE_URL is set (production), otherwise a local SQLite file (development).
// Every function is async so both backends look the same to the rest of the app.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config.js';
import { SCHEMA } from './schema.js';

// --- backend: { all(sql, params), get(sql, params), run(sql, params) -> changes } ---
async function postgresBackend(url) {
  const { default: pg } = await import('pg');
  pg.types.setTypeParser(20, (v) => Number(v)); // BIGINT -> number (chat ids and ms timestamps fit safely)
  const pool = new pg.Pool({
    connectionString: url,
    ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false },
    max: 5,
    connectionTimeoutMillis: 15_000, // a free database that is asleep takes a moment to wake
  });
  // A database that goes to sleep closes its idle connections. Without this, that would stop the server.
  pool.on('error', (err) => console.error('Database connection closed:', err.message));
  const toPg = (sql) => { let n = 0; return sql.replace(/\?/g, () => `$${++n}`); };
  // The tables are made on first use, and tried again if that fails, so the website opens even when the
  // database can't be reached.
  let tables;
  const makeTables = async () => {
    for (const stmt of SCHEMA('BIGINT', 'DOUBLE PRECISION')) await pool.query(stmt);
    console.log('Database: Postgres');
  };
  const query = async (sql, p = []) => {
    tables ??= makeTables().catch((err) => { tables = undefined; throw err; });
    await tables;
    return pool.query(toPg(sql), p);
  };
  return {
    all: async (sql, p) => (await query(sql, p)).rows,
    get: async (sql, p) => (await query(sql, p)).rows[0],
    run: async (sql, p) => (await query(sql, p)).rowCount,
  };
}

async function sqliteBackend(path) {
  const { DatabaseSync } = await import('node:sqlite');
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  for (const stmt of SCHEMA('INTEGER', 'REAL')) db.exec(stmt);
  const plain = (row) => (row ? { ...row } : row);
  return {
    all: async (sql, p = []) => db.prepare(sql).all(...p).map(plain),
    get: async (sql, p = []) => plain(db.prepare(sql).get(...p)),
    run: async (sql, p = []) => db.prepare(sql).run(...p).changes,
  };
}

// Vercel has no disk for a SQLite file: without a database there, pages open and the rest says "try again".
const url = process.env.DATABASE_URL || (process.env.VERCEL ? 'postgres://database-url-is-not-set.invalid/none' : '');
const db = url ? await postgresBackend(url) : await sqliteBackend(config.dbPath);

// Short, unambiguous ids for links: no 0/O/1/l/I.
const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
function newId(len = 8) {
  return Array.from(randomBytes(len), (b) => ALPHABET[b % ALPHABET.length]).join('');
}
const now = () => Date.now();

export const freelancers = {
  get: (chatId) => db.get('SELECT * FROM freelancers WHERE chat_id = ?', [chatId]),
  save: (chatId, name, address) => db.run(
    `INSERT INTO freelancers (chat_id, name, address, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (chat_id) DO UPDATE SET name = excluded.name, address = excluded.address`,
    [chatId, name, address, now()]),
};

export const invoices = {
  async create({ chatId = null, payeeName, payeeAddress, client, description, amountCents, inputAmount, inputCurrency }) {
    const id = newId();
    await db.run(
      `INSERT INTO invoices (id, chat_id, payee_name, payee_address, client, description,
         amount_cents, input_amount, input_currency, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, chatId, payeeName, payeeAddress, client, description, amountCents, inputAmount, inputCurrency, now()]);
    return invoices.get(id);
  },
  get: (id) => db.get('SELECT * FROM invoices WHERE id = ?', [id]),
  listForChat: (chatId, limit = 15) =>
    db.all('SELECT * FROM invoices WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?', [chatId, limit]),
  async markPaid(id, txid, paidWith) {
    return (await db.run(
      `UPDATE invoices SET status = 'paid', txid = ?, paid_with = ?, paid_at = ? WHERE id = ? AND status = 'unpaid'`,
      [txid, paidWith, now(), id])) === 1;
  },
  async txidUsed(txid) { return !!(await db.get('SELECT 1 AS x FROM invoices WHERE txid = ?', [txid])); },
  async deleteUnpaid(id, chatId) {
    return (await db.run(`DELETE FROM invoices WHERE id = ? AND chat_id = ? AND status = 'unpaid'`, [id, chatId])) === 1;
  },
};

// Cash Bridge orders for "Pay with USDT or USDC" (see src/bridge.js).
export const bridgeOrders = {
  async create(o) {
    await db.run(
      `INSERT INTO bridge_orders (order_id, invoice_id, order_token, coin, send_amount, deposit_address,
         refund_address, min_out_cents, since_height, state, send_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [o.orderId, o.invoiceId, o.orderToken, o.coin, o.sendAmount, o.depositAddress, o.refundAddress,
        o.minOutCents, o.sinceHeight, o.state || 'awaiting_deposit', o.sendBy, now()]);
    return bridgeOrders.get(o.orderId);
  },
  get: (orderId) => db.get('SELECT * FROM bridge_orders WHERE order_id = ?', [orderId]),
  latestForInvoice: (invoiceId) =>
    db.get('SELECT * FROM bridge_orders WHERE invoice_id = ? ORDER BY created_at DESC LIMIT 1', [invoiceId]),
  // Orders still worth watching: opened since `sinceMs`, not finished, for an invoice that is still unpaid.
  watchable: (sinceMs) => db.all(
    `SELECT b.* FROM bridge_orders b JOIN invoices i ON i.id = b.invoice_id
     WHERE b.created_at >= ? AND i.status = 'unpaid' AND b.state NOT IN ('paid', 'refunded', 'failed')`, [sinceMs]),
  setState: (orderId, state) => db.run('UPDATE bridge_orders SET state = ? WHERE order_id = ?', [state, orderId]),
};

// The amounts asked for by "Pay with any wallet" QR codes (see src/plain.js).
const quoteFrom = (r) => r && { invoiceId: r.invoice_id, sats: Number(r.sats), scripthash: r.scripthash, payeeHex: r.payee_hex, address: r.address, sinceHeight: r.since_height == null ? null : Number(r.since_height), until: Number(r.valid_until) };
export const quotes = {
  get: async (id) => quoteFrom(await db.get('SELECT * FROM plain_quotes WHERE invoice_id = ?', [id])),
  save: (q) => db.run(
    `INSERT INTO plain_quotes (invoice_id, sats, scripthash, payee_hex, address, since_height, valid_until) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (invoice_id) DO UPDATE SET sats = excluded.sats, scripthash = excluded.scripthash, payee_hex = excluded.payee_hex,
       address = excluded.address, since_height = excluded.since_height, valid_until = excluded.valid_until`,
    [q.invoiceId, q.sats, q.scripthash, q.payeeHex, q.address, q.sinceHeight, q.until]),
  remove: (id) => db.run('DELETE FROM plain_quotes WHERE invoice_id = ?', [id]),
  amountsFor: async (payeeHex, since) => (await db.all('SELECT sats FROM plain_quotes WHERE payee_hex = ? AND valid_until > ?', [payeeHex, since])).map((r) => Number(r.sats)),
  unpaidSince: async (since, limit = 40) => (await db.all(
    `SELECT q.* FROM plain_quotes q JOIN invoices i ON i.id = q.invoice_id WHERE q.valid_until > ? AND i.status = 'unpaid' ORDER BY q.valid_until DESC LIMIT ?`, [since, limit])).map(quoteFrom),
};

// What a Telegram chat is in the middle of. Kept here because on Vercel the next message may reach another copy of the app.
export const chats = {
  async get(chatId) { const r = await db.get('SELECT state FROM chats WHERE chat_id = ?', [chatId]); return r ? JSON.parse(r.state) : null; },
  save: (chatId, state) => (state
    ? db.run('INSERT INTO chats (chat_id, state, updated_at) VALUES (?, ?, ?) ON CONFLICT (chat_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at', [chatId, JSON.stringify(state), now()])
    : db.run('DELETE FROM chats WHERE chat_id = ?', [chatId])),
};

export const updates = {
  /** True the first time a message is seen. */
  async claim(id) {
    if (Math.random() < 0.02) await db.run('DELETE FROM telegram_updates WHERE at < ?', [now() - 2 * 86400_000]);
    return (await db.run('INSERT INTO telegram_updates (update_id, at) VALUES (?, ?) ON CONFLICT (update_id) DO NOTHING', [id, now()])) === 1;
  },
};

// Read-only numbers for the private stats page (src/stats.js).
export const report = {
  paid: () => db.all(
    `SELECT i.*, (SELECT COUNT(*) FROM bridge_orders b WHERE b.invoice_id = i.id AND b.state = 'paid') AS via_bridge
     FROM invoices i WHERE i.status = 'paid' ORDER BY i.paid_at DESC`),
  async counts() {
    const one = async (sql) => Number((await db.get(sql))?.n || 0);
    const [inv, fl, bo, bp] = await Promise.all([
      one(`SELECT COUNT(*) AS n FROM invoices WHERE NOT (description = 'Payday demo payment' AND client = 'You')`),
      one('SELECT COUNT(*) AS n FROM freelancers'),
      one('SELECT COUNT(*) AS n FROM bridge_orders'),
      one(`SELECT COUNT(*) AS n FROM bridge_orders WHERE state = 'paid'`),
    ]);
    return { invoices: inv, freelancers: fl, bridgeOrders: bo, bridgePaid: bp };
  },
};
