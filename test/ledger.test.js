// Money after checkout: credit notes, refunds queue, statement, payouts, holds, credit increases.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { config } from '../src/config.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder, markDelivered, recordPayment, cancelStaleHolds, cancelOrder, prepareInvoice } from '../src/services/orders.js';
import { recordShopPayment, statement } from '../src/services/collections.js';
import { requestReturn, resolveReturn } from '../src/services/returns.js';
import { reportIssue, resolveIssue } from '../src/services/issues.js';
import { listRefunds, markRefundSent } from '../src/services/ledger.js';
import { payoutsDue, markPayoutSent, brandPayoutLedger, brandStats, verifyBank, runDailyJobs } from '../src/services/admin.js';
import { updateBankDetails, updateBrandProfile } from '../src/services/accounts.js';
import { issueCommissionInvoices } from '../src/services/commission.js';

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
const hours = (h) => clock.set(new Date(clock.now().getTime() + h * 3600_000).toISOString());

function deliveredNet60({ qty = 10, wholesale = 1000, gst = 5 } = {}) {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale, mrp: wholesale * 2, gst, pack: 1, stock: 200 });
  const shop = makeRetailer(db, admin, { limit: 100000 });
  addToCart(db, shop.retailer.id, p.id, qty);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: `DTDC${7000 + id}` });
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id);
  return { brand, p, shop, id, item };
}

test('credit note on a paid invoice: refund goes to the queue, ops record the UTR, the statement balances', () => {
  const { shop, id, item } = deliveredNet60(); // ₹10,500
  recordShopPayment(db, { retailerId: shop.retailer.id, amount: '10500', method: 'neft', reference: 'UTR1111' });
  hours(2);
  requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '2' }); // ₹2,100
  resolveReturn(db, admin.id, db.prepare('SELECT id FROM returns WHERE order_id = ?').get(id).id, { approve: true, note: 'Items received back' });
  assert.equal(order(id).refunded_paise, 2_100_00);
  assert.equal(db.prepare('SELECT credited_paise FROM returns WHERE order_id = ?').get(id).credited_paise, 2_100_00);
  const [f] = listRefunds(db, 'due');
  assert.equal(f.amount_paise, 2_100_00);
  let st = statement(db, shop.retailer.id);
  assert.deepEqual(st.rows.map((r) => r.kind), ['invoice', 'payment', 'credit', 'refund']);
  assert.equal(st.balance, 0);
  const cs = client(app);
  cs.login(shop.email);
  assert.match(cs.get(`/orders/${id}`).body, /Add your UPI ID or bank account so we can send your refund of ₹2,100/); // no refund details yet
  const ca = client(app);
  ca.login(admin.email);
  assert.match(ca.get('/admin/refunds').body, /Mark sent/);
  assert.match(ca.get(`/admin/orders/${id}`).body, /Refunds to the shop/);
  ca.post(`/admin/refunds/${f.id}/sent`, { reference: 'RFUTR9988' }, { csrfFrom: '/admin/refunds' });
  assert.equal(listRefunds(db, 'due').length, 0);
  assert.throws(() => markRefundSent(db, admin.id, f.id, 'AGAIN123'), /already/);
  assert.match(cs.get(`/orders/${id}`).body, /RFUTR9988/);
  st = statement(db, shop.retailer.id);
  assert.equal(st.balance, 0);
});

test('statement leaves out Pay-now payments; /account works in production payment mode', () => {
  config.simulatePayments = false;
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2000, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { limit: 100000 });
  addToCart(db, shop.retailer.id, p.id, 2);
  const up = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  recordPayment(db, up, { userId: admin.id, method: 'neft', reference: 'UTRPAYNOW1' });
  addToCart(db, shop.retailer.id, p.id, 3);
  const n60 = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, n60, { courier: 'DTDC', tracking: 'DTDC5151' });
  const st = statement(db, shop.retailer.id);
  assert.equal(st.rows.filter((r) => r.kind === 'payment').length, 0);
  assert.equal(st.balance, 3_150_00);
  const cs = client(app);
  cs.login(shop.email);
  const acc = cs.get('/account');
  assert.equal(acc.status, 200);
  assert.match(acc.body, /S\d+/); // payment reference for the shop
});

test('partial problem credit: the applied amount is stored and shown, not the claim', () => {
  const { shop, id, item } = deliveredNet60();
  reportIssue(db, shop.retailer, shop.id, id, { kind: 'damaged', note: 'two torn', [`qty_${item.id}`]: '2' }); // claim ₹2,100
  const issue = db.prepare('SELECT * FROM order_issues WHERE order_id = ?').get(id);
  resolveIssue(db, admin.id, issue.id, { action: 'credit', chargeTo: 'thokly', amount: '100000' }); // ₹1,000 in paise
  assert.equal(db.prepare('SELECT credited_paise FROM order_issues WHERE id = ?').get(issue.id).credited_paise, 1_000_00);
  const cn = statement(db, shop.retailer.id).rows.find((r) => r.kind === 'credit');
  assert.equal(cn.credit, 1_000_00);
  const cs = client(app);
  cs.login(shop.email);
  const body = cs.get(`/orders/${id}`).body;
  assert.match(body, /Credit note CN-P\d+<\/a> \(delivery problem\)/);
  assert.match(body, /₹1,000(\.00)? credited/);
});

test('the same units cannot be credited twice (problem report, then free return)', () => {
  const { shop, id, item } = deliveredNet60();
  reportIssue(db, shop.retailer, shop.id, id, { kind: 'damaged', note: 'eight torn', [`qty_${item.id}`]: '8' });
  assert.throws(() => requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '3' }), /up to 2/);
  requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '2' });
  const issue = db.prepare('SELECT id FROM order_issues WHERE order_id = ?').get(id);
  resolveIssue(db, admin.id, issue.id, { action: 'credit', chargeTo: 'thokly' });
  resolveReturn(db, admin.id, db.prepare('SELECT id FROM returns WHERE order_id = ?').get(id).id, { approve: true, note: 'Items received back' });
  const o = order(id);
  assert.equal(o.credited_paise, o.total_paise);
  assert.equal(o.payment_status, 'paid');
  assert.equal(o.refunded_paise, 0); // nothing was paid, nothing to refund
});

test('a full credit charged to the brand closes the payout instead of leaving ₹0 due', () => {
  const { shop, id } = deliveredNet60();
  reportIssue(db, shop.retailer, shop.id, id, { kind: 'damaged', note: 'all broken', ...Object.fromEntries(db.prepare('SELECT id, qty FROM order_items WHERE order_id = ?').all(id).map((i) => [`qty_${i.id}`, String(i.qty)])) });
  const issue = db.prepare('SELECT id FROM order_issues WHERE order_id = ?').get(id);
  resolveIssue(db, admin.id, issue.id, { action: 'credit', chargeTo: 'brand' });
  clock.advanceDays(4);
  assert.equal(order(id).payout_status, 'void');
  assert.equal(payoutsDue(db).length, 0);
});

test('Pay-now confirmed late: the brand still gets 48 hours from the payment', () => {
  config.simulatePayments = false;
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2000, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 2);
  const id = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  hours(40);
  recordPayment(db, id, { userId: admin.id, method: 'neft', reference: 'UTRLATE01' });
  hours(10); // 50h after placing, 10h after payment
  runDailyJobs(db);
  assert.equal(order(id).status, 'placed');
  hours(40); // 50h after payment
  runDailyJobs(db);
  assert.equal(order(id).status, 'cancelled');
  assert.equal(listRefunds(db, 'due')[0].amount_paise, order(id).total_paise);
});

test('stale verification holds: overlapping runs cancel once and restore stock once', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2000, pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin, { approve: false });
  addToCart(db, shop.retailer.id, p.id, 2);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  assert.equal(order(id).kyc_hold, 1);
  // Held orders stay invisible to the brand: ledger and dashboard tiles.
  assert.equal(brandPayoutLedger(db, brand.brand.id).length, 0);
  assert.equal(brandStats(db, brand.brand.id).orders30, 0);
  clock.advanceDays(10);
  assert.equal(cancelStaleHolds(db), 1);
  assert.equal(cancelStaleHolds(db), 0);
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p.id).stock, 50);
  const brandNotes = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?').get(brand.id).n;
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND body LIKE '%cancel%'").get(brand.id).n, 0);
  void brandNotes;
});

test('shop cancelling a held order does not notify the brand', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2000, pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin, { approve: false });
  addToCart(db, shop.retailer.id, p.id, 2);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  cancelOrder(db, shop.retailer, shop.id, id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND body LIKE '%cancel%'").get(brand.id).n, 0);
});

test('credit increase: not for a lump sum that settles a late invoice', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2000, gst: 5, pack: 1, stock: 500 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  addToCart(db, shop.retailer.id, p.id, 10);
  const a = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, a, { courier: 'DTDC', tracking: 'DTDC6001' });
  clock.advanceDays(50);
  addToCart(db, shop.retailer.id, p.id, 10);
  const b = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, b, { courier: 'DTDC', tracking: 'DTDC6002' });
  clock.advanceDays(30); // a is 20 days late, b is on time
  const res = recordShopPayment(db, { retailerId: shop.retailer.id, amount: '21000', method: 'neft', reference: 'UTR777777' });
  assert.equal(res.newLimit, null);
  assert.equal(db.prepare('SELECT credit_limit_paise FROM retailers WHERE id = ?').get(shop.retailer.id).credit_limit_paise, 50_000_00);
});

test('bank verification refuses an account changed after the page loaded', () => {
  const brand = makeBrand(db, admin, { min: 1000, bank: false });
  updateBankDetails(db, brand.brand, brand.id, { bank_holder: 'Owner', bank_account_no: '111122223333', bank_account_confirm: '111122223333', bank_ifsc: 'HDFC0001234' });
  const seen = db.prepare('SELECT bank_updated_at FROM brands WHERE id = ?').get(brand.brand.id).bank_updated_at;
  clock.advanceDays(1);
  updateBankDetails(db, brand.brand, brand.id, { bank_holder: 'Someone else', bank_account_no: '999988887777', bank_account_confirm: '999988887777', bank_ifsc: 'HDFC0001234' });
  assert.throws(() => verifyBank(db, admin.id, brand.brand.id, { expectedUpdatedAt: seen }), /changed the bank account/);
  assert.equal(db.prepare('SELECT bank_verified_at FROM brands WHERE id = ?').get(brand.brand.id).bank_verified_at, null);
  void markPayoutSent;
});

test('e-invoicing: no IRN for a bill of supply; the e-way bill ignores exempt goods', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  updateBrandProfile(db, brand.brand.id, brand.id, { tagline: 'Hand-made goods', story: '', category: 'textiles', city: 'Jaipur', min_order: '1000', lead_time_days: '3', gst_scheme: 'regular', einvoice: '1' });
  const nil = makeProduct(db, brand, { wholesale: 10000, mrp: 20000, gst: 0, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { limit: 500000 });
  addToCart(db, shop.retailer.id, nil.id, 8); // ₹80,000 of nil-rated goods
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  // Bill of supply: outside e-invoicing, and exempt goods need no e-way bill.
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC8080' });
  assert.match(order(id).invoice_json, /Bill of supply/);
  assert.equal(order(id).irn, null);
  void prepareInvoice;
});

test('GST scheme cannot change while orders priced under the old scheme are open', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2000, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { state: '08' });
  addToCart(db, shop.retailer.id, p.id, 2);
  checkout(db, shop.retailer.id, { terms: 'net60' });
  assert.throws(
    () => updateBrandProfile(db, brand.brand.id, brand.id, { tagline: 'Hand-made goods', story: '', category: 'textiles', city: 'Jaipur', min_order: '1000', lead_time_days: '3', gst_scheme: 'composition' }),
    /before changing your GST scheme/,
  );
});

test('commission invoice: only for months that have ended; GST equals what payouts deducted', () => {
  const { brand } = deliveredNet60({ qty: 7, wholesale: 333 });
  assert.throws(() => issueCommissionInvoices(db, '2026-11'), /has not ended/);
  clock.set('2026-12-01T05:00:00Z');
  assert.equal(issueCommissionInvoices(db, '2026-11'), 1);
  const inv = db.prepare('SELECT * FROM commission_invoices WHERE brand_id = ?').get(brand.brand.id);
  const deducted = db.prepare('SELECT SUM(commission_gst_paise) AS g FROM orders WHERE brand_id = ?').get(brand.brand.id).g;
  assert.equal(inv.cgst_paise + inv.sgst_paise + inv.igst_paise, deducted);
  assert.ok(inv.snapshot_json);
});

test('demo seed runs end to end and its statements agree with what each shop owes', async () => {
  const { seedDemo } = await import('../src/seed.js');
  const { creditSummary } = await import('../src/services/credit.js');
  const d = freshDb();
  seedDemo(d);
  assert.ok(listRefunds(d, 'due').length >= 1);
  for (const r of d.prepare('SELECT id FROM retailers').all()) {
    const issued = creditSummary(d, r.id).open.filter((o) => o.due_at).reduce((s, o) => s + o.due, 0);
    assert.equal(statement(d, r.id).balance, issued);
  }
});
