// Regressions for the round-3 review of the round-2 code (limit increases, e-invoice QR checks, reports).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.js';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder, markDelivered, acceptOrder, prepareInvoice } from '../src/services/orders.js';
import { recordShopPayment } from '../src/services/collections.js';
import { requestReturn, resolveReturn } from '../src/services/returns.js';
import { decideRetailer } from '../src/services/admin.js';
import { readIrpPaste, isRealDate, claimAmount } from '../src/lib/einvoice.js';
import { gstr1SummaryCsv, gstr8Csv } from '../src/services/reports.js';
import { parseCsv } from '../src/lib/csvparse.js';

let db, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  db = freshDb();
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));
const limit = (id) => db.prepare('SELECT credit_limit_paise, credit_bumped_at FROM retailers WHERE id = ?').get(id);
const csvRows = (csv) => {
  const [head, ...body] = parseCsv(csv.replace(/^﻿/, ''));
  return body.map((r) => Object.fromEntries(head.map((h, j) => [h, r[j]])));
};

/** One brand per order so each is a first order (free return eligible). */
function deliveredOrder(shop, units) {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 500 });
  addToCart(db, shop.retailer.id, p.id, units);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: `DTDC${id}321` });
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
  return id;
}
const total = (id) => db.prepare('SELECT total_paise FROM orders WHERE id = ?').get(id).total_paise;
const pay = (shop, amount, ref) => recordShopPayment(db, { retailerId: shop.retailer.id, amount, method: 'neft', reference: ref });
function returnAll(shop, id) {
  const item = db.prepare('SELECT id, qty FROM order_items WHERE order_id = ?').get(id);
  requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: String(item.qty) });
}
const approveReturn = (id) => resolveReturn(db, admin.id, db.prepare("SELECT id FROM returns WHERE order_id = ? AND status = 'requested'").get(id).id, { approve: true, note: 'Items received back' });

test('withdrawing an increase never raises a limit that KYC decisions changed meanwhile', () => {
  const shop = makeRetailer(db, admin, { limit: 50000 });
  const a = deliveredOrder(shop, 10);
  pay(shop, total(a), 'UTR1001');
  assert.equal(limit(shop.retailer.id).credit_limit_paise, 55_000_00);
  returnAll(shop, a);
  decideRetailer(db, admin.id, shop.retailer.id, { approve: false });
  decideRetailer(db, admin.id, shop.retailer.id, { approve: true, limit: '20000' });
  approveReturn(a);
  assert.equal(limit(shop.retailer.id).credit_limit_paise, 20_000_00);
});

test('two increases withdrawn oldest first end at the original limit and cooldown', () => {
  const shop = makeRetailer(db, admin, { limit: 50000 });
  const a = deliveredOrder(shop, 10);
  pay(shop, total(a), 'UTR2001'); // → ₹55,000
  clock.advanceDays(31);
  const x = deliveredOrder(shop, 12);
  pay(shop, total(x), 'UTR2002'); // → ₹60,500
  assert.equal(limit(shop.retailer.id).credit_limit_paise, 60_500_00);
  returnAll(shop, a);
  approveReturn(a);
  returnAll(shop, x);
  approveReturn(x);
  assert.deepEqual({ ...limit(shop.retailer.id) }, { credit_limit_paise: 50_000_00, credit_bumped_at: null });
});

test('an increase stays when the returned invoice’s money is moved to another open invoice', () => {
  const shop = makeRetailer(db, admin, { limit: 50000 });
  const a = deliveredOrder(shop, 10); // ₹10,500
  const x = deliveredOrder(shop, 20); // ₹21,000
  pay(shop, 12_000_00, 'UTR3001'); // all of A + ₹1,500 of X, on time
  assert.equal(limit(shop.retailer.id).credit_limit_paise, 55_000_00);
  returnAll(shop, a);
  approveReturn(a); // the ₹10,500 now pays X; nothing is refunded
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM refunds').get().n, 0);
  assert.equal(limit(shop.retailer.id).credit_limit_paise, 55_000_00);
  void x;
});

test('IRP pastes: arrays, wrapped QR codes, cut-off JSON, real dates and amounts', () => {
  const qr = 'eyJhbGciOiJSUzI1NiJ9.eyJkYXRhIjoie30ifQ.c2ln';
  assert.equal(readIrpPaste(`[{"govt_response":{"Irn":"${'a'.repeat(64)}","SignedQRCode":"${qr}"}}]`).signedQr, qr);
  assert.equal(readIrpPaste(`{"SignedQRCode":"${qr.slice(0, 20)}\\n${qr.slice(20)}"}`).signedQr, qr); // escaped line break
  assert.equal(readIrpPaste(`{"SignedQRCode":"${qr.slice(0, 20)}\n${qr.slice(20)}"}`).signedQr, qr); // raw line break from a wrapped copy
  assert.equal(readIrpPaste('{"Irn":"abc", "SignedQR').incomplete, true);
  assert.equal(isRealDate('2026-11-00'), false);
  assert.equal(isRealDate('2026-02-31'), false);
  assert.equal(isRealDate('2026-02-28'), true);
  assert.equal(claimAmount('10,500.00'), 10500);
  assert.ok(Number.isNaN(claimAmount('ten')));
});

test('an e-invoice QR for a credit note, another date or an unreadable value is refused; typed fields must match the paste', () => {
  clock.set('2026-11-10T05:00:00Z');
  const brand = makeBrand(db, admin, { min: 1000 });
  db.prepare('UPDATE brands SET einvoice = 1 WHERE id = ?').run(brand.brand.id);
  const p = makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  acceptOrder(db, brand.brand, brand.id, id);
  const { invoiceNo } = prepareInvoice(db, brand.brand, brand.id, id);
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  const irn = 'c'.repeat(64);
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const qr = (over) => `${b64({ alg: 'RS256' })}.${b64({ data: JSON.stringify({ SellerGstin: brand.brand.gstin, BuyerGstin: shop.retailer.gstin, DocNo: invoiceNo, DocTyp: 'INV', DocDt: '10/11/2026', TotInvVal: o.total_paise / 100, Irn: irn, ...over }) })}.c2ln`;
  const ship = (over, extra = {}) => shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC4040', irn, irnAckNo: '112233445566', irnAckDate: '2026-11-10', irnQr: qr(over), ...extra });
  assert.throws(() => ship({ DocTyp: 'CRN' }), /document type/);
  assert.throws(() => ship({ DocDt: '01/10/2026' }), /invoice date/);
  assert.throws(() => ship({ TotInvVal: '9,99,999.00' }), /invoice value/);
  assert.throws(() => ship({ TotInvVal: 'lots' }), /invoice value/);
  const response = JSON.stringify({ AckNo: 112010036563310, AckDt: '2026-11-10 10:00:00', Irn: irn, SignedQRCode: qr({}) });
  assert.throws(() => ship({}, { irnQr: response, irnAckNo: '999999', irnAckDate: '' }), /ack no\. you typed differs/);
  assert.throws(() => ship({}, { irnAckDate: '2026-11-00' }), /acknowledgement date/);
  ship({}, { irnQr: response, irn: '', irnAckNo: '', irnAckDate: '' });
  assert.equal(db.prepare('SELECT irn_ack_no FROM orders WHERE id = ?').get(id).irn_ack_no, '112010036563310');
});

test('invoices issued before frozen snapshots use the shop’s GSTIN in GSTR-1 and GSTR-8', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin); // registered
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC5050' });
  db.prepare('UPDATE orders SET invoice_json = NULL WHERE id = ?').run(id); // as an old invoice
  assert.equal(csvRows(gstr1SummaryCsv(db, brand.brand.id)).filter((r) => r['GSTR-1 table'] === '7 B2CS').length, 0);
  const g8 = csvRows(gstr8Csv(db))[0];
  assert.equal(g8['of which to unregistered persons'], '0');
});

test('old orders with taxed freight but no stored freight rate get the principal line’s rate on upgrade', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'thokly-mig4-')), 'old.db');
  let d = openDb(path);
  const a = makeAdmin(d);
  const brand = makeBrand(d, a, { min: 1000 });
  d.prepare('UPDATE brands SET shipping_fee_paise = 50000 WHERE id = ?').run(brand.brand.id);
  const p = makeProduct(d, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 50 });
  const shop = makeRetailer(d, a);
  addToCart(d, shop.retailer.id, p.id, 10);
  const id = checkout(d, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  d.prepare('UPDATE orders SET shipping_rate_bp = 0 WHERE id = ?').run(id); // as stored before the column existed
  d.exec('PRAGMA user_version = 3');
  d.close();
  d = openDb(path);
  assert.equal(d.prepare('SELECT shipping_rate_bp FROM orders WHERE id = ?').get(id).shipping_rate_bp, 500);
  assert.equal(d.prepare('PRAGMA user_version').get().user_version, 4);
  d.close();
});
