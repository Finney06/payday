// Copies every freelancer and invoice from one Postgres database to another.
// Used to move off Render's free Postgres (it expires) to a database that doesn't.
//
//   OLD_DB_URL="postgres://..." NEW_DB_URL="postgres://..." node scripts/copy-db.mjs
//
// Safe to run more than once: rows that are already in the new database are skipped,
// and the old database is only read, never changed.
import pg from 'pg';
import { SCHEMA } from '../src/schema.js';

const { OLD_DB_URL, NEW_DB_URL } = process.env;
if (!OLD_DB_URL || !NEW_DB_URL) {
  console.error('Set OLD_DB_URL and NEW_DB_URL first.');
  process.exit(1);
}
if (OLD_DB_URL === NEW_DB_URL) {
  console.error('OLD_DB_URL and NEW_DB_URL are the same database.');
  process.exit(1);
}

const connect = (url) => new pg.Pool({ connectionString: url, ssl: { rejectUnauthorized: false }, max: 2 });
const from = connect(OLD_DB_URL);
const to = connect(NEW_DB_URL);

const TABLES = [
  { name: 'freelancers', key: 'chat_id' },
  { name: 'invoices', key: 'id' },
  { name: 'bridge_orders', key: 'order_id' },
];

try {
  for (const stmt of SCHEMA('BIGINT', 'DOUBLE PRECISION')) await to.query(stmt);

  for (const { name, key } of TABLES) {
    const { rows } = await from.query(`SELECT * FROM ${name}`);
    let added = 0;
    for (const row of rows) {
      const cols = Object.keys(row);
      const sql = `INSERT INTO ${name} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ON CONFLICT (${key}) DO NOTHING`;
      added += (await to.query(sql, cols.map((c) => row[c]))).rowCount;
    }
    const { rows: [{ n }] } = await to.query(`SELECT count(*)::int AS n FROM ${name}`);
    console.log(`${name}: ${rows.length} in old, ${added} copied now, ${n} in new`);
    if (n < rows.length) throw new Error(`${name}: the new database has fewer rows than the old one`);
  }
  console.log('Done. Every row is in the new database.');
} catch (e) {
  console.error('Copy failed:', e.message);
  process.exitCode = 1;
} finally {
  await from.end();
  await to.end();
}
