// Regressions for the 2026-11-13 money & GST review (findings 1–8).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { clock } from '../src/lib/dates.js';
import { roundDiv } from '../src/lib/money.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder, acceptOrder, prepareInvoice, cancelOrder, adminCancelOrder } from '../src/services/orders.js';
import { updateBrandProfile } from '../src/services/accounts.js';
import { recordShopPayment } from '../src/services/collections.js';
import { receivables, brandStats } from '../src/services/admin.js';
import { salesRegisterCsv, gstr8Csv } from '../src/services/reports.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-02T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => {
  clock.set(null);
  config.simulatePayments = true;
});
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const profile = (over = {}) => ({ tagline: '', story: '', category: 'textiles', city: 'Jaipur', min_order: '1000', lead_time_days: '3', ...over });
const rows = (csv) => {
  const [head, ...body] = csv.replace(/^﻿/, '').trim().split('\r\n').map((l) => l.split(','));
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
};

function netOrder({ brandState = '08', shopState = '27', units = 10, wholesale = 1000, gst = 5 } = {}) {
  const brand = makeBrand(db, admin, { state: brandState, min: 1000 });
  const p = makeProduct(db, brand, { wholesale, mrp: wholesale * 2.5, gst, pack: 1, stock: 500 });
  const shop = makeRetailer(db, admin, { state: shopState, limit: 500000 });
  addToCart(db, shop.retailer.id, p.id, units);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  return { brand, shop, p, id };
}

test('1. composition supplies are taxable: TCS on their value, e-way bill above ₹50,000, not "nil-rated" in registers', () => {
  const brand = makeBrand(db, admin, { state: '27', min: 1000 });
  updateBrandProfile(db, brand.brand.id, brand.id, profile({ gst_scheme: 'composition' }));
  const fresh = db.prepare('SELECT * FROM brands WHERE id = ?').get(brand.brand.id);
  const p = makeProduct(db, { ...brand, brand: fresh }, { wholesale: 10000, mrp: 20000, gst: 0, pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin, { state: '27', limit: 500000 });
  addToCart(db, shop.retailer.id, p.id, 8); // ₹80,000 on a bill of supply
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  const o = order(id);
  assert.equal(o.tcs_base_paise, 80_000_00);
  assert.equal(o.tcs_paise, roundDiv(80_000_00 * 50, 10000)); // 0.5%
  assert.throws(() => shipOrder(db, fresh, brand.id, id, { courier: 'DTDC', tracking: 'DTDC9001' }), /e-way bill/);
  shipOrder(db, fresh, brand.id, id, { courier: 'DTDC', tracking: 'DTDC9001', ewaybill: '123456789012' });
  const [row] = rows(salesRegisterCsv(db, fresh.id));
  assert.equal(row['Rate (%)'], 'Composition');
  assert.equal(row['Taxable value'], '80000');
  assert.equal(row['Nil-rated / exempt value'], '0');
  assert.match(gstr8Csv(db), new RegExp(`${fresh.gstin},[^,]+,80000,`));
});

test('2. registers and GSTR-8 use the invoice date, so a number reserved on 31 Oct is October’s', () => {
  clock.set('2026-10-31T12:00:00Z'); // 31 Oct, 5:30 pm IST
  const { brand, id } = netOrder();
  acceptOrder(db, brand.brand, brand.id, id);
  prepareInvoice(db, brand.brand, brand.id, id);
  clock.set('2026-11-01T05:00:00Z');
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC9002' });
  const oct = rows(salesRegisterCsv(db, brand.brand.id, '2026-10'));
  assert.equal(oct.length, 1);
  assert.equal(oct[0]['Note'], '');
  assert.equal(rows(gstr8Csv(db, '2026-10')).length, 1);
  // If October was already pulled before dispatch, November's working still shows it, flagged as an amendment.
  const nov = rows(salesRegisterCsv(db, brand.brand.id, '2026-11'));
  assert.equal(nov.length, 1);
  assert.match(nov[0]['Note'], /earlier month.*amendment/);
});

test('3. ageing totals put a 1-day-late invoice in "1–30 days late", like its row', () => {
  const { brand, id } = netOrder();
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC9003' });
  for (const [days, bucket] of [[0, 'current'], [1, 'd1_30'], [30, 'd1_30'], [31, 'd31_60'], [60, 'd31_60'], [61, 'd60p']]) {
    const now = new Date(new Date(order(id).due_at).getTime() + days * 86400_000 - (days ? 3600_000 : 7200_000));
    const rec = receivables(db, now);
    assert.equal(rec.rows[0].bucket, bucket, `${days} days`);
    assert.equal(rec.buckets[bucket], rec.rows[0].due, `${days} days: totals match the row`);
  }
});

test('4. a payment cannot be recorded as received before the invoice it pays was issued', () => {
  const { brand, shop, id } = netOrder();
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC9004' });
  clock.advanceDays(84); // 24 days late
  assert.throws(
    () => recordShopPayment(db, { retailerId: shop.retailer.id, amount: order(id).total_paise, method: 'neft', reference: 'UTR9004', receivedOn: '2026-01-25' }),
    /before invoice .* was issued/,
  );
  const ok = recordShopPayment(db, { retailerId: shop.retailer.id, amount: order(id).total_paise, method: 'neft', reference: 'UTR9004' });
  assert.equal(ok.newLimit, null); // late: no limit increase
});

test('5. invoice numbers are reserved only after acceptance; a cancelled order tells the brand to void its number', () => {
  const { brand, id } = netOrder();
  assert.throws(() => prepareInvoice(db, brand.brand, brand.id, id), /Accept the order first/);
  acceptOrder(db, brand.brand, brand.id, id);
  const { invoiceNo } = prepareInvoice(db, brand.brand, brand.id, id);
  adminCancelOrder(db, admin.id, id, 'Shop closed for renovation');
  const note = db.prepare('SELECT body FROM notifications WHERE user_id = ? AND body LIKE ? ORDER BY id DESC').get(brand.id, `%${invoiceNo}%`);
  assert.match(note.body, /will not be issued.*cancel the IRN on the IRP within 24 hours/);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'invoice_number_voided' AND entity_id = ?").get(id));
});

test('6. the backfill no longer doubles money received on paid orders closed before dispatch', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'thokly-mig-')), 'old.db');
  let d = openDb(path);
  const a = makeAdmin(d);
  const brand = makeBrand(d, a, { min: 1000 });
  const p = makeProduct(d, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(d, a);
  addToCart(d, shop.retailer.id, p.id, 10);
  const id = checkout(d, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  const total = d.prepare('SELECT total_paise FROM orders WHERE id = ?').get(id).total_paise;
  // As an older version left it after the brand declined: refunded in full, then doubled by the v2 backfill.
  d.prepare("UPDATE orders SET status = 'declined', payment_status = 'refunded', refunded_paise = ?, allocated_paise = ? WHERE id = ?").run(total, total * 2, id);
  d.exec('PRAGMA user_version = 2');
  d.close();
  d = openDb(path);
  assert.equal(d.prepare('SELECT allocated_paise FROM orders WHERE id = ?').get(id).allocated_paise, total);
  assert.equal(d.prepare('PRAGMA user_version').get().user_version, 4);
  d.close();
});

test('7. a shop cancellation is written to the audit log', () => {
  const { shop, id } = netOrder();
  cancelOrder(db, shop.retailer, shop.id, id);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'cancel' AND entity = 'order' AND entity_id = ?").get(id));
});

test('8. unpaid Pay-now orders are not counted as a brand’s sales or payout in transit', () => {
  config.simulatePayments = false;
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  checkout(db, shop.retailer.id, { terms: 'upfront' });
  const s = brandStats(db, brand.brand.id);
  assert.deepEqual([s.toAct, s.orders30, s.gmv30, s.payoutInTransit], [0, 0, 0, 0]);
  const cb = client(app);
  cb.login(brand.email);
  assert.match(cb.get('/brand/orders').body, /<nav class="tabs"/);
});
