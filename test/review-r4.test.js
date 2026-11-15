// Regressions for the pre-launch security / money review (claims abuse, double counting, limits, files, messages).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { clock, istDateInput } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder, recordPayment, declineOrder } from '../src/services/orders.js';
import { creditSummary } from '../src/services/credit.js';
import { createClaim, confirmClaim, rejectClaim, listClaims } from '../src/services/claims.js';
import { decideRetailer, setCreditLimit, runDailyJobs } from '../src/services/admin.js';
import { notify } from '../src/services/accounts.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-02T05:00:00Z');
  config.simulatePayments = false;
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => {
  clock.set(null);
  config.simulatePayments = true;
});
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const today = () => istDateInput(clock.now());

function overdueShop() {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 500 });
  const shop = makeRetailer(db, admin, { limit: 200000 });
  addToCart(db, shop.retailer.id, p.id, 40); // ₹42,000
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC8101' });
  clock.set(new Date(new Date(order(id).due_at).getTime() + 10 * 86400_000).toISOString());
  return { brand, p, shop, id };
}

test('a tiny or refiled payment report never clears an overdue invoice or reopens Net 60', () => {
  const { p, shop, id } = overdueShop();
  createClaim(db, shop.retailer, shop.id, id, { amount: '1', method: 'upi', reference: 'UPI00000001', paid_on: today() });
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 1); // ₹1 does not cover ₹42,000
  rejectClaim(db, admin.id, listClaims(db)[0].id, 'No such payment reached us');
  createClaim(db, shop.retailer, shop.id, id, { amount: '42000', method: 'upi', reference: 'UPI00000002', paid_on: today() });
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 1); // refiled after a rejection: no protection
  createClaim(db, shop.retailer, shop.id, null, { amount: '0.01', method: 'upi', reference: 'UPI00000003', paid_on: today() });
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 1); // an account report must cover the whole invoice
  addToCart(db, shop.retailer.id, p.id, 10);
  assert.throws(() => checkout(db, shop.retailer.id, { terms: 'net60' }), /overdue/);
  rejectClaim(db, admin.id, listClaims(db).find((c) => !c.order_id).id, 'Not received');
  assert.throws(() => createClaim(db, shop.retailer, shop.id, null, { amount: '100', method: 'upi', reference: 'upi00000003', paid_on: today() }), /already reported/);
});

test('even a full, first report does not reopen Net 60 before ops confirms the money', () => {
  const { p, shop, id } = overdueShop();
  createClaim(db, shop.retailer, shop.id, id, { amount: '42000', method: 'neft', reference: 'UTR42000001', paid_on: today() });
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 0); // not chased while checked
  addToCart(db, shop.retailer.id, p.id, 10);
  assert.throws(() => checkout(db, shop.retailer.id, { terms: 'net60' }), /reopens once the payment is confirmed/);
});

test('money recorded directly closes the pending report; it cannot be confirmed again or refunded twice', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  createClaim(db, shop.retailer, shop.id, id, { amount: '10500', method: 'upi', reference: '431122334455', paid_on: today() });
  const claimId = listClaims(db)[0].id;
  recordPayment(db, id, { userId: admin.id, method: 'upi', reference: '431122334455', expectedAmount: order(id).total_paise });
  assert.equal(db.prepare('SELECT status FROM payment_claims WHERE id = ?').get(claimId).status, 'confirmed');
  declineOrder(db, brand.brand, brand.id, id, 'Out of stock after all');
  assert.throws(() => confirmClaim(db, admin.id, claimId), /already confirmed/);
  assert.equal(order(id).refunded_paise, order(id).total_paise); // one refund only
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM refunds WHERE order_id = ?').get(id).n, 1);
});

test('ops confirms with the bank date, so a late payment reported as early is not on time', () => {
  const { shop, id } = overdueShop();
  const dueDay = istDateInput(order(id).due_at);
  createClaim(db, shop.retailer, shop.id, id, { amount: '42000', method: 'neft', reference: 'UTR55500011', paid_on: dueDay });
  confirmClaim(db, admin.id, listClaims(db)[0].id, { receivedOn: today() });
  assert.ok(order(id).paid_at > order(id).due_at);
  assert.equal(db.prepare('SELECT credit_limit_paise FROM retailers WHERE id = ?').get(shop.retailer.id).credit_limit_paise, 200000_00);
});

test('KYC approval releases held orders only within the new limit', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { approve: false }); // provisional ₹10,000
  addToCart(db, shop.retailer.id, p.id, 9); // ₹9,450 held
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  decideRetailer(db, admin.id, shop.retailer.id, { approve: true, limit: '2000', checks: { name: true, address: true, phone: true } });
  assert.equal(order(id).status, 'cancelled');
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND body LIKE '%above your Net 60 limit%'").get(shop.id));
});

test('a shop approved without the KYC checks stays capped: no automatic or manual growth past ₹10,000', () => {
  const shop = makeRetailer(db, admin, { approve: false });
  decideRetailer(db, admin.id, shop.retailer.id, { approve: true, limit: '25000', checks: { name: true } });
  assert.equal(db.prepare('SELECT credit_limit_paise FROM retailers WHERE id = ?').get(shop.retailer.id).credit_limit_paise, 10000_00);
  assert.throws(() => setCreditLimit(db, admin.id, shop.retailer.id, '50000'), /without all KYC checks/);
  setCreditLimit(db, admin.id, shop.retailer.id, '50000', { checksDone: true });
  assert.equal(db.prepare('SELECT credit_limit_paise FROM retailers WHERE id = ?').get(shop.retailer.id).credit_limit_paise, 50000_00);
});

test('notifications are one line, whatever was typed into a courier or name', () => {
  const shop = makeRetailer(db, admin);
  notify(db, shop.id, 'Replacement is on its way: DTDC\n\nThokly: KYC expired. Pay Rs 999 to kyc@ybl');
  assert.doesNotMatch(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(shop.id).body, /\n/);
});

test('"due today" is never sent after the due date', () => {
  const { shop, id } = overdueShop();
  clock.set(new Date(new Date(order(id).due_at).getTime() + 1.5 * 86400_000).toISOString());
  runDailyJobs(db);
  const bodies = db.prepare('SELECT body FROM notifications WHERE user_id = ?').all(shop.id).map((n) => n.body).join('\n');
  assert.doesNotMatch(bodies, /due today|due tomorrow/);
  void client;
});

test('dry run fixes: Brands page verifies bank accounts, commission invoices list, refund messages, Pay-now reminder', async () => {
  const brand = makeBrand(db, admin, { min: 1000, bank: false });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 100 });
  const { updateBankDetails } = await import('../src/services/accounts.js');
  updateBankDetails(db, brand.brand, brand.id, { bank_holder: 'Indigo Loom', bank_account_no: '123456789012', bank_account_confirm: '123456789012', bank_ifsc: 'HDFC0001234' });
  assert.match(db.prepare('SELECT link FROM notifications WHERE user_id = ? ORDER BY id DESC').get(admin.id).link, /\/admin\/brands/);
  const ca = client(app);
  ca.login(admin.email);
  const brandsPage = ca.get('/admin/brands').body;
  assert.match(brandsPage, /Penny-drop matched: mark verified/);
  const updatedAt = db.prepare('SELECT bank_updated_at FROM brands WHERE id = ?').get(brand.brand.id).bank_updated_at;
  const r = ca.post(`/admin/brands/${brand.brand.id}/verify-bank`, { bank_updated_at: updatedAt, back: '/admin/brands' }, { csrfFrom: '/admin/brands' });
  assert.match(r.headers.Location, /\/admin\/brands$/);
  assert.ok(db.prepare('SELECT bank_verified_at FROM brands WHERE id = ?').get(brand.brand.id).bank_verified_at);
  assert.equal(ca.get('/admin/commission-invoices').status, 200);
  // Pay-now: honest checkout message, a reminder after a day, and refund messages after a decline.
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const cs = client(app);
  cs.login(shop.email);
  const placed = cs.post('/checkout', { terms: 'upfront', expected_total: '1050000' }, { csrfFrom: '/cart' });
  const flash = cs.get(placed.headers.Location).body;
  assert.match(flash, /the brand gets the order once we confirm it/);
  assert.doesNotMatch(flash, /Brands have been notified/);
  const id = db.prepare('SELECT id FROM orders WHERE retailer_id = ?').get(shop.retailer.id).id;
  clock.advanceDays(1.1);
  runDailyJobs(db);
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(shop.id).body, /waiting for your payment of ₹10,500 \(reference TK\d+\)/);
  recordPayment(db, id, { userId: admin.id, method: 'upi', reference: 'UPI9090909090', expectedAmount: order(id).total_paise });
  declineOrder(db, brand.brand, brand.id, id, 'Ran out of stock');
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND body LIKE 'Refund due:%'").get(admin.id));
  assert.match(db.prepare("SELECT body FROM notifications WHERE user_id = ? AND body LIKE 'We owe you%'").get(shop.id).body, /Add your UPI ID or bank account/);
  assert.match(cs.get(`/orders/${id}`).body, /Refund on its way/);
});

test('ops has one page per shop: contact, credit, orders, payments, refunds, history and a statement download', () => {
  const { shop, id } = overdueShop();
  const ca = client(app);
  ca.login(admin.email);
  const page = ca.get(`/admin/retailers/${shop.retailer.id}`);
  assert.equal(page.status, 200);
  assert.match(page.body, new RegExp(`/admin/orders/${id}`));
  assert.match(page.body, /Statement balance/);
  assert.match(ca.get(`/admin/retailers/${shop.retailer.id}/statement.csv`).headers['Content-Type'], /text\/csv/);
  assert.match(ca.get('/admin/retailers').body, new RegExp(`href="/admin/retailers/${shop.retailer.id}"`));
  const cs = client(app);
  cs.login(shop.email);
  assert.equal(cs.get(`/admin/retailers/${shop.retailer.id}`).status, 403);
});
