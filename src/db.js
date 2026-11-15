import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** The oldest Node 22 whose built-in SQLite has fts5 (product search); package.json engines and deploy/setup.sh match. */
export const NODE_MIN = '22.16';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('retailer','brand','admin')),
  name TEXT NOT NULL,
  phone TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  flash TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  tagline TEXT NOT NULL DEFAULT '',
  story TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  gstin TEXT NOT NULL UNIQUE,
  state_code TEXT NOT NULL,
  city TEXT NOT NULL,
  min_order_paise INTEGER NOT NULL CHECK (min_order_paise > 0),
  lead_time_days INTEGER NOT NULL DEFAULT 3 CHECK (lead_time_days BETWEEN 1 AND 30),
  referral_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  invoice_fy TEXT,
  invoice_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS retailers (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  shop_name TEXT NOT NULL,
  shop_type TEXT NOT NULL,
  gstin TEXT UNIQUE,
  udyam TEXT,
  state_code TEXT NOT NULL,
  city TEXT NOT NULL,
  pincode TEXT NOT NULL,
  address TEXT NOT NULL,
  kyc_status TEXT NOT NULL DEFAULT 'pending' CHECK (kyc_status IN ('pending','approved','rejected')),
  credit_limit_paise INTEGER NOT NULL DEFAULT 0 CHECK (credit_limit_paise >= 0),
  referred_by_brand_id INTEGER REFERENCES brands(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  sku TEXT NOT NULL,
  hsn TEXT NOT NULL,
  gst_rate_bp INTEGER NOT NULL,
  wholesale_paise INTEGER NOT NULL CHECK (wholesale_paise > 0),
  mrp_paise INTEGER NOT NULL CHECK (mrp_paise > 0),
  case_pack INTEGER NOT NULL DEFAULT 1 CHECK (case_pack BETWEEN 1 AND 500),
  stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (brand_id, sku)
);
CREATE INDEX IF NOT EXISTS idx_products_brand ON products(brand_id);

CREATE TABLE IF NOT EXISTS cart_items (
  retailer_id INTEGER NOT NULL REFERENCES retailers(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK (qty > 0),
  added_at TEXT NOT NULL,
  PRIMARY KEY (retailer_id, product_id)
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  checkout_ref TEXT NOT NULL,
  retailer_id INTEGER NOT NULL REFERENCES retailers(id),
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  status TEXT NOT NULL CHECK (status IN ('placed','accepted','shipped','delivered','declined','cancelled')),
  terms TEXT NOT NULL CHECK (terms IN ('upfront','net60')),
  is_first_order INTEGER NOT NULL,
  is_direct INTEGER NOT NULL,
  inter_state INTEGER NOT NULL,
  ship_state_code TEXT NOT NULL,
  subtotal_paise INTEGER NOT NULL,
  cgst_paise INTEGER NOT NULL,
  sgst_paise INTEGER NOT NULL,
  igst_paise INTEGER NOT NULL,
  total_paise INTEGER NOT NULL,
  commission_bp INTEGER NOT NULL,
  commission_paise INTEGER NOT NULL,
  commission_gst_paise INTEGER NOT NULL,
  tcs_paise INTEGER NOT NULL,
  tds_paise INTEGER NOT NULL,
  payout_paise INTEGER NOT NULL,
  credited_paise INTEGER NOT NULL DEFAULT 0,
  refunded_paise INTEGER NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL CHECK (payment_status IN ('unpaid','paid','refunded','void')),
  payout_status TEXT NOT NULL DEFAULT 'pending' CHECK (payout_status IN ('pending','eligible','paid','void')),
  invoice_no TEXT UNIQUE,
  courier TEXT,
  tracking TEXT,
  note TEXT,
  decline_reason TEXT,
  placed_at TEXT NOT NULL,
  accepted_at TEXT,
  shipped_at TEXT,
  delivered_at TEXT,
  due_at TEXT,
  paid_at TEXT,
  payout_paid_at TEXT,
  closed_at TEXT,
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  overdue_notified INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_orders_retailer ON orders(retailer_id);
CREATE INDEX IF NOT EXISTS idx_orders_brand ON orders(brand_id);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  name TEXT NOT NULL,
  sku TEXT NOT NULL,
  hsn TEXT NOT NULL,
  gst_rate_bp INTEGER NOT NULL,
  unit_paise INTEGER NOT NULL,
  mrp_paise INTEGER NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0),
  taxable_paise INTEGER NOT NULL,
  tax_paise INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS returns (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
  retailer_id INTEGER NOT NULL REFERENCES retailers(id),
  reason TEXT NOT NULL,
  items_json TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','rejected')),
  admin_note TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS brand_retailer_links (
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  retailer_id INTEGER NOT NULL REFERENCES retailers(id),
  source TEXT NOT NULL CHECK (source IN ('signup','invite','claim')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (brand_id, retailer_id)
);
CREATE INDEX IF NOT EXISTS idx_links_retailer ON brand_retailer_links(retailer_id);

CREATE TABLE IF NOT EXISTS payouts (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  utr TEXT NOT NULL,
  order_ids TEXT NOT NULL,
  account_last4 TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payouts_brand ON payouts(brand_id);

CREATE TABLE IF NOT EXISTS order_issues (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
  retailer_id INTEGER NOT NULL REFERENCES retailers(id),
  kind TEXT NOT NULL CHECK (kind IN ('damaged','short','wrong','not_received')),
  items_json TEXT NOT NULL,
  note TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','credited','reshipped','rejected')),
  charged_to TEXT CHECK (charged_to IN ('brand','thokly')),
  admin_note TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp')),
  to_phone TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_try_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_queue ON outbox(status, next_try_at);

CREATE TABLE IF NOT EXISTS commission_invoices (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  month TEXT NOT NULL,
  invoice_no TEXT NOT NULL UNIQUE,
  taxable_paise INTEGER NOT NULL,
  cgst_paise INTEGER NOT NULL,
  sgst_paise INTEGER NOT NULL,
  igst_paise INTEGER NOT NULL,
  total_paise INTEGER NOT NULL,
  order_ids TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (brand_id, month)
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  retailer_id INTEGER NOT NULL REFERENCES retailers(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  method TEXT NOT NULL CHECK (method IN ('upi','neft','imps','cheque','cash','other')),
  reference TEXT,
  received_on TEXT NOT NULL,
  note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_retailer ON payments(retailer_id);

CREATE TABLE IF NOT EXISTS payment_allocations (
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  order_id INTEGER NOT NULL REFERENCES orders(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  PRIMARY KEY (payment_id, order_id)
);

CREATE TABLE IF NOT EXISTS refunds (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  retailer_id INTEGER NOT NULL REFERENCES retailers(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'due' CHECK (status IN ('due','sent')),
  reference TEXT,
  sent_at TEXT,
  sent_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refunds_status ON refunds(status, created_at);
CREATE INDEX IF NOT EXISTS idx_refunds_order ON refunds(order_id);
CREATE INDEX IF NOT EXISTS idx_refunds_retailer ON refunds(retailer_id);

-- Emails waiting to be sent (password-reset links), with retries like the WhatsApp outbox.
CREATE TABLE IF NOT EXISTS email_outbox (
  id INTEGER PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_email_outbox_due ON email_outbox(status, next_try_at);

-- "I've paid": a shop reports a payment; ops confirms it against the bank (order_id NULL = towards all dues;
-- checkout_ref set = one transfer for the Pay-now orders of one checkout, order_id being the order it was reported on).
CREATE TABLE IF NOT EXISTS payment_claims (
  id INTEGER PRIMARY KEY,
  retailer_id INTEGER NOT NULL REFERENCES retailers(id),
  order_id INTEGER REFERENCES orders(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  method TEXT NOT NULL CHECK (method IN ('upi','neft','imps','cheque','other')),
  reference TEXT NOT NULL,
  paid_on TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','rejected')),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  payment_id INTEGER REFERENCES payments(id),
  checkout_ref TEXT
);
CREATE INDEX IF NOT EXISTS idx_claims_retailer ON payment_claims(retailer_id, status);
CREATE INDEX IF NOT EXISTS idx_claims_status ON payment_claims(status, created_at);

-- Automatic Net 60 limit increases and the payment that earned each (so a later refund can withdraw it).
CREATE TABLE IF NOT EXISTS credit_bumps (
  id INTEGER PRIMARY KEY,
  retailer_id INTEGER NOT NULL REFERENCES retailers(id),
  payment_id INTEGER REFERENCES payments(id),
  from_paise INTEGER NOT NULL,
  to_paise INTEGER NOT NULL,
  threshold_paise INTEGER NOT NULL,
  basis_json TEXT NOT NULL,
  prev_bumped_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','withdrawn','superseded')),
  created_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_credit_bumps_retailer ON credit_bumps(retailer_id, status);

CREATE TABLE IF NOT EXISTS picks (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  arrive_by TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pick_products (
  pick_id INTEGER NOT NULL REFERENCES picks(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pick_id, product_id)
);

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  link TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id INTEGER,
  detail TEXT,
  created_at TEXT NOT NULL
);
`;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // busy_timeout first, so simultaneous starts wait instead of failing with "database is locked".
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  if (path !== ':memory:') {
    // synchronous stays FULL: this is a payments ledger (UTRs, invoice numbers), and writes are few.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -65536; PRAGMA mmap_size = 268435456;');
  }
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** The newest one-time data fix in migrate() below: bump it together with a new `user_version < N` block. */
export const DATA_VERSION = 4;

/** Additive migrations for databases created by older versions. */
function migrate(db) {
  const found = db.prepare('PRAGMA user_version').get().user_version;
  if (found > DATA_VERSION) {
    // An update that was rolled back can leave the database one step ahead of this code. Schema changes are additive, so
    // this version keeps working; the warning says what happened in case something looks wrong.
    console.warn(`[thokly] Warning: this database was upgraded by a newer version of Thokly (data version ${found}; this version knows up to ${DATA_VERSION}). This happens after an update that was rolled back. If anything looks wrong, restore the backup taken just before that update (docs/LAUNCH.md §4).`);
  }
  const cols = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  if (!cols('products').has('image_path')) db.exec('ALTER TABLE products ADD COLUMN image_path TEXT');
  const userCols = cols('users');
  if (!userCols.has('wa_opt_in')) db.exec('ALTER TABLE users ADD COLUMN wa_opt_in INTEGER NOT NULL DEFAULT 0');
  if (!userCols.has('wa_opt_in_at')) db.exec('ALTER TABLE users ADD COLUMN wa_opt_in_at TEXT');
  if (!cols('retailers').has('credit_bumped_at')) db.exec('ALTER TABLE retailers ADD COLUMN credit_bumped_at TEXT');
  for (const c of ['maker', 'origin_country']) if (!cols('products').has(c)) db.exec(`ALTER TABLE products ADD COLUMN ${c} TEXT`);
  if (!cols('products').has('regular_gst_rate_bp')) db.exec('ALTER TABLE products ADD COLUMN regular_gst_rate_bp INTEGER');
  for (const c of ['pickup_courier', 'pickup_awb', 'pickup_at']) if (!cols('returns').has(c)) db.exec(`ALTER TABLE returns ADD COLUMN ${c} TEXT`);
  if (!cols('order_issues').has('photos_json')) db.exec('ALTER TABLE order_issues ADD COLUMN photos_json TEXT');
  for (const c of ['reship_courier', 'reship_tracking', 'reshipped_at']) if (!cols('order_issues').has(c)) db.exec(`ALTER TABLE order_issues ADD COLUMN ${c} TEXT`);
  for (const c of ['terms_version', 'terms_accepted_at']) if (!cols('users').has(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} TEXT`);
  for (const c of ['credit_terms_version', 'credit_terms_accepted_at']) if (!cols('retailers').has(c)) db.exec(`ALTER TABLE retailers ADD COLUMN ${c} TEXT`);
  for (const c of ['refund_upi', 'refund_account_name', 'refund_account_no', 'refund_ifsc', 'refund_updated_at']) if (!cols('retailers').has(c)) db.exec(`ALTER TABLE retailers ADD COLUMN ${c} TEXT`);
  if (!cols('brands').has('kyc_note')) db.exec('ALTER TABLE brands ADD COLUMN kyc_note TEXT');
  if (!cols('retailers').has('kyc_checks_done')) db.exec('ALTER TABLE retailers ADD COLUMN kyc_checks_done INTEGER');
  if (!cols('retailers').has('kyc_note')) db.exec('ALTER TABLE retailers ADD COLUMN kyc_note TEXT');
  if (!cols('orders').has('adjust_note')) db.exec('ALTER TABLE orders ADD COLUMN adjust_note TEXT');
  if (!cols('orders').has('nudge_flags')) db.exec('ALTER TABLE orders ADD COLUMN nudge_flags INTEGER NOT NULL DEFAULT 0');
  if (!cols('orders').has('dunning_stage')) db.exec('ALTER TABLE orders ADD COLUMN dunning_stage INTEGER NOT NULL DEFAULT 0');
  try {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_retailers_udyam ON retailers(udyam) WHERE udyam IS NOT NULL');
  } catch (e) {
    console.warn('[thokly] duplicate Udyam numbers exist; unique index not created:', e.message);
  }
  db.exec(`INSERT OR IGNORE INTO brand_retailer_links (brand_id, retailer_id, source, created_at)
           SELECT referred_by_brand_id, id, 'signup', created_at FROM retailers WHERE referred_by_brand_id IS NOT NULL`);
  if (!cols('orders').has('delivered_by')) db.exec('ALTER TABLE orders ADD COLUMN delivered_by TEXT');
  if (!cols('orders').has('payout_id')) db.exec('ALTER TABLE orders ADD COLUMN payout_id INTEGER REFERENCES payouts(id)');
  const brandCols = cols('brands');
  if (!cols('orders').has('allocated_paise')) db.exec('ALTER TABLE orders ADD COLUMN allocated_paise INTEGER NOT NULL DEFAULT 0');
  if (!cols('retailers').has('promise_date')) db.exec('ALTER TABLE retailers ADD COLUMN promise_date TEXT');
  if (!cols('retailers').has('promise_note')) db.exec('ALTER TABLE retailers ADD COLUMN promise_note TEXT');
  if (!cols('orders').has('payout_hold')) db.exec('ALTER TABLE orders ADD COLUMN payout_hold INTEGER NOT NULL DEFAULT 0');
  if (!cols('orders').has('kyc_hold')) db.exec('ALTER TABLE orders ADD COLUMN kyc_hold INTEGER NOT NULL DEFAULT 0');
  if (!cols('orders').has('released_at')) db.exec('ALTER TABLE orders ADD COLUMN released_at TEXT');
  if (!cols('orders').has('shipping_paise')) db.exec('ALTER TABLE orders ADD COLUMN shipping_paise INTEGER NOT NULL DEFAULT 0');
  if (!cols('orders').has('shipping_tax_paise')) db.exec('ALTER TABLE orders ADD COLUMN shipping_tax_paise INTEGER NOT NULL DEFAULT 0');
  if (!cols('orders').has('shipping_rate_bp')) db.exec('ALTER TABLE orders ADD COLUMN shipping_rate_bp INTEGER NOT NULL DEFAULT 0');
  if (!cols('orders').has('ewaybill_no')) db.exec('ALTER TABLE orders ADD COLUMN ewaybill_no TEXT');
  const prodCols = cols('products');
  for (const [c, type] of [['uqc', "TEXT NOT NULL DEFAULT 'NOS'"], ['net_qty', 'TEXT'], ['shelf_life', 'TEXT']]) if (!prodCols.has(c)) db.exec(`ALTER TABLE products ADD COLUMN ${c} ${type}`);
  if (!cols('order_items').has('uqc')) db.exec("ALTER TABLE order_items ADD COLUMN uqc TEXT NOT NULL DEFAULT 'NOS'");
  const orderCols = cols('orders');
  for (const [c, type] of [['invoice_json', 'TEXT'], ['ship_address', 'TEXT'], ['ship_city', 'TEXT'], ['ship_pincode', 'TEXT'], ['irn', 'TEXT'], ['irn_ack_no', 'TEXT'], ['irn_ack_date', 'TEXT'], ['gst_scheme', 'TEXT'], ['tcs_base_paise', 'INTEGER'], ['shipping_hsn', 'TEXT'], ['invoiced_at', 'TEXT'], ['prepared_invoice_no', 'TEXT'], ['irn_qr', 'TEXT']]) {
    if (!orderCols.has(c)) db.exec(`ALTER TABLE orders ADD COLUMN ${c} ${type}`);
  }
  for (const [c, type] of [['legal_name', 'TEXT'], ['gst_scheme', "TEXT NOT NULL DEFAULT 'regular'"], ['einvoice', 'INTEGER NOT NULL DEFAULT 0'], ['fssai', 'TEXT'], ['reorder_min_paise', 'INTEGER NOT NULL DEFAULT 0'], ['shipping_fee_paise', 'INTEGER NOT NULL DEFAULT 0'], ['free_shipping_above_paise', 'INTEGER NOT NULL DEFAULT 0'], ['bank_holder', 'TEXT'], ['bank_account_no', 'TEXT'], ['bank_ifsc', 'TEXT'], ['bank_updated_at', 'TEXT'], ['bank_verified_at', 'TEXT'], ['pickup_address', 'TEXT'], ['pickup_pincode', 'TEXT']]) {
    if (!brandCols.has(c)) db.exec(`ALTER TABLE brands ADD COLUMN ${c} ${type}`);
  }
  if (!cols('products').has('sold_qty')) {
    db.exec('ALTER TABLE products ADD COLUMN sold_qty INTEGER NOT NULL DEFAULT 0');
    db.exec(`UPDATE products SET sold_qty = COALESCE((SELECT SUM(oi.qty) FROM order_items oi JOIN orders o ON o.id = oi.order_id
             WHERE oi.product_id = products.id AND o.status NOT IN ('declined','cancelled')), 0)`);
  }
  for (const sql of [
    'CREATE INDEX IF NOT EXISTS idx_items_product ON order_items(product_id, order_id, qty)',
    'CREATE INDEX IF NOT EXISTS idx_products_popular ON products(active, sold_qty DESC, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_orders_brand_status ON orders(brand_id, status, retailer_id)',
    'CREATE INDEX IF NOT EXISTS idx_orders_retailer_brand ON orders(retailer_id, brand_id, status)',
    "CREATE INDEX IF NOT EXISTS idx_orders_unpaid_due ON orders(due_at) WHERE terms = 'net60' AND payment_status = 'unpaid'",
    "CREATE INDEX IF NOT EXISTS idx_orders_eligible ON orders(brand_id) WHERE payout_status = 'eligible'",
    "CREATE INDEX IF NOT EXISTS idx_orders_shipped ON orders(shipped_at) WHERE status = 'shipped'",
    'CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON notifications(user_id, id)',
    'CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_retailers_city ON retailers(city COLLATE NOCASE)',
    "CREATE INDEX IF NOT EXISTS idx_orders_retailer_unpaid ON orders(retailer_id, due_at) WHERE terms = 'net60' AND payment_status = 'unpaid'",
  ]) db.exec(sql);
  // Full-text search over products (+ brand name), kept in sync by triggers.
  const hasFts = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'products_fts'").get();
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.fts_probe USING fts5(x); DROP TABLE temp.fts_probe");
  } catch (e) {
    if (!/no such module: fts5/i.test(String(e?.message))) throw e;
    const err = new Error(`Thokly needs Node.js ${NODE_MIN} or newer: this Node (${process.version}) has no SQLite full-text search (fts5). Install the current Node 22 (docs/LAUNCH.md).`);
    err.code = 'THOKLY_OLD_NODE';
    throw err;
  }
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(name, description, sku, brand_name, tokenize = 'unicode61 remove_diacritics 2');
    CREATE TRIGGER IF NOT EXISTS products_fts_ai AFTER INSERT ON products BEGIN
      INSERT INTO products_fts(rowid, name, description, sku, brand_name) VALUES (new.id, new.name, new.description, new.sku, (SELECT name FROM brands WHERE id = new.brand_id));
    END;
    CREATE TRIGGER IF NOT EXISTS products_fts_au AFTER UPDATE OF name, description, sku ON products BEGIN
      DELETE FROM products_fts WHERE rowid = old.id;
      INSERT INTO products_fts(rowid, name, description, sku, brand_name) VALUES (new.id, new.name, new.description, new.sku, (SELECT name FROM brands WHERE id = new.brand_id));
    END;
    CREATE TRIGGER IF NOT EXISTS products_fts_ad AFTER DELETE ON products BEGIN
      DELETE FROM products_fts WHERE rowid = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS products_fts_brand AFTER UPDATE OF name ON brands BEGIN
      DELETE FROM products_fts WHERE rowid IN (SELECT id FROM products WHERE brand_id = new.id);
      INSERT INTO products_fts(rowid, name, description, sku, brand_name) SELECT id, name, description, sku, new.name FROM products WHERE brand_id = new.id;
    END;`);
  if (!hasFts) db.exec('INSERT INTO products_fts(rowid, name, description, sku, brand_name) SELECT p.id, p.name, p.description, p.sku, b.name FROM products p JOIN brands b ON b.id = p.brand_id');
  // Full (not sampled) statistics for new or changed indexes: sampled stats once steered the planner into a slow skip-scan.
  db.exec('PRAGMA optimize = 0x10002');
  if (!cols('commission_invoices').has('snapshot_json')) db.exec('ALTER TABLE commission_invoices ADD COLUMN snapshot_json TEXT');
  for (const t of ['returns', 'order_issues']) if (!cols(t).has('credited_paise')) db.exec(`ALTER TABLE ${t} ADD COLUMN credited_paise INTEGER`);
  if (!cols('payment_claims').has('checkout_ref')) db.exec('ALTER TABLE payment_claims ADD COLUMN checkout_ref TEXT');
  // Suspended by ops (NULL = active): no login, products hidden, payouts held.
  if (!cols('brands').has('suspended_at')) db.exec('ALTER TABLE brands ADD COLUMN suspended_at TEXT');
  if (!cols('retailers').has('suspended_at')) db.exec('ALTER TABLE retailers ADD COLUMN suspended_at TEXT');
  // One-time data fixes, tracked with user_version.
  if (db.prepare('PRAGMA user_version').get().user_version < 2) {
    tx(db, () => {
      // Credit notes record the amount actually applied (older rows: the claimed amount).
      db.exec("UPDATE returns SET credited_paise = amount_paise WHERE status = 'approved' AND credited_paise IS NULL");
      db.exec("UPDATE order_issues SET credited_paise = amount_paise WHERE status = 'credited' AND credited_paise IS NULL");
      // allocated_paise = money received on the order (older simulated Pay-now orders left it at 0). On an order
      // closed before dispatch the shop kept nothing, so what it paid is exactly what was refunded.
      db.exec(`UPDATE orders SET allocated_paise = CASE WHEN status IN ('declined','cancelled') THEN refunded_paise ELSE total_paise - credited_paise + refunded_paise END
               WHERE allocated_paise = 0 AND payment_status IN ('paid','refunded') AND total_paise - credited_paise + refunded_paise > 0
                 AND (terms = 'upfront' OR refunded_paise > 0)`);
      // Refunds recorded before the refunds queue existed are listed as due until ops confirm them.
      db.exec(`INSERT INTO refunds (order_id, retailer_id, amount_paise, reason, created_at)
               SELECT o.id, o.retailer_id, o.refunded_paise, 'Recorded before the refunds queue', COALESCE(o.closed_at, o.paid_at, o.placed_at)
               FROM orders o WHERE o.refunded_paise > 0 AND NOT EXISTS (SELECT 1 FROM refunds f WHERE f.order_id = o.id)`);
      db.exec('PRAGMA user_version = 2');
    });
  }
  if (db.prepare('PRAGMA user_version').get().user_version < 3) {
    tx(db, () => {
      // Undo the version-2 backfill's double count on paid orders closed before dispatch: received = refunded there.
      db.exec(`UPDATE orders SET allocated_paise = refunded_paise
               WHERE status IN ('declined','cancelled') AND shipped_at IS NULL AND payment_status = 'refunded' AND allocated_paise > refunded_paise`);
      db.exec('PRAGMA user_version = 3');
    });
  }
  if (db.prepare('PRAGMA user_version').get().user_version < 4) {
    tx(db, () => {
      // Orders from before shipping_rate_bp existed stored freight tax with the rate left at 0: give them the
      // principal line's rate (largest line; the higher rate on a tie), which is how freight was taxed.
      const rows = db.prepare('SELECT id FROM orders WHERE shipping_tax_paise > 0 AND shipping_rate_bp = 0').all();
      const principal = db.prepare('SELECT gst_rate_bp FROM order_items WHERE order_id = ? ORDER BY taxable_paise DESC, gst_rate_bp DESC LIMIT 1');
      const fix = db.prepare('UPDATE orders SET shipping_rate_bp = ? WHERE id = ?');
      for (const r of rows) {
        const p = principal.get(r.id);
        if (p && p.gst_rate_bp > 0) fix.run(p.gst_rate_bp, r.id);
      }
      db.exec('PRAGMA user_version = 4');
    });
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_payout ON orders(payout_status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_pay ON orders(terms, payment_status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_checkout ON orders(checkout_ref)');
  // Bank references are compared without case or spaces (services/references.js uses the same expression).
  db.exec("CREATE INDEX IF NOT EXISTS idx_payments_ref ON payments(UPPER(REPLACE(reference, ' ', '')))");
  db.exec("CREATE INDEX IF NOT EXISTS idx_claims_ref ON payment_claims(UPPER(REPLACE(reference, ' ', '')))");
}

/** Run fn inside a write transaction. Nested calls join the outer transaction. */
/**
 * Run fn inside a write transaction. Nested calls use SAVEPOINTs, so an inner failure that the caller
 * catches rolls back only the inner work. The original error is always rethrown.
 */
export function tx(db, fn) {
  const depth = db.__txDepth || 0;
  const sp = `sp${depth}`;
  db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
  db.__txDepth = depth + 1;
  try {
    const result = fn();
    db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
    return result;
  } catch (err) {
    try {
      if (depth === 0) {
        if (db.isTransaction !== false) db.exec('ROLLBACK');
      } else {
        db.exec(`ROLLBACK TO ${sp}`);
        db.exec(`RELEASE ${sp}`);
      }
    } catch {
      /* keep the original error */
    }
    throw err;
  } finally {
    db.__txDepth = depth;
  }
}
