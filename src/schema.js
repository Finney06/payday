// Table definitions, shared by the app (src/db.js) and scripts/copy-db.mjs.
export const SCHEMA = (big, real) => [
  `CREATE TABLE IF NOT EXISTS freelancers (
    chat_id     ${big} PRIMARY KEY,
    name        TEXT,
    address     TEXT NOT NULL,
    created_at  ${big} NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS invoices (
    id             TEXT PRIMARY KEY,
    chat_id        ${big},
    payee_name     TEXT NOT NULL,
    payee_address  TEXT NOT NULL,
    client         TEXT NOT NULL,
    description    TEXT NOT NULL,
    amount_cents   INTEGER NOT NULL,
    input_amount   ${real} NOT NULL,
    input_currency TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'unpaid',
    txid           TEXT,
    paid_with      TEXT,
    paid_at        ${big},
    created_at     ${big} NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS invoices_by_chat ON invoices(chat_id, created_at)',
  'CREATE UNIQUE INDEX IF NOT EXISTS invoices_txid ON invoices(txid)',
  // "Pay with USDT or USDC": one row per Cash Bridge order a payer opened for an invoice.
  `CREATE TABLE IF NOT EXISTS bridge_orders (
    order_id        TEXT PRIMARY KEY,
    invoice_id      TEXT NOT NULL,
    order_token     TEXT NOT NULL,
    coin            TEXT NOT NULL,
    send_amount     TEXT NOT NULL,
    deposit_address TEXT NOT NULL,
    refund_address  TEXT NOT NULL,
    min_out_cents   INTEGER NOT NULL,
    since_height    ${big},
    state           TEXT NOT NULL DEFAULT 'awaiting_deposit',
    send_by         ${big} NOT NULL,
    created_at      ${big} NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS bridge_by_invoice ON bridge_orders(invoice_id, created_at)',
  // "Pay with any wallet": the exact amount each invoice's QR code asks for (src/plain.js).
  `CREATE TABLE IF NOT EXISTS plain_quotes (
    invoice_id   TEXT PRIMARY KEY,
    sats         ${big} NOT NULL,
    scripthash   TEXT NOT NULL,
    payee_hex    TEXT NOT NULL,
    address      TEXT NOT NULL,
    since_height ${big},
    valid_until  ${big} NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS plain_by_payee ON plain_quotes(payee_hex, valid_until)',
  // What each Telegram chat is in the middle of, and the messages already handled (Telegram repeats some).
  `CREATE TABLE IF NOT EXISTS chats (chat_id ${big} PRIMARY KEY, state TEXT NOT NULL, updated_at ${big} NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS telegram_updates (update_id ${big} PRIMARY KEY, at ${big} NOT NULL)`,
];
