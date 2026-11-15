// "I've paid": shops report a payment; ops confirms it against the bank (product review round 3, item 1).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { clock, istDateInput } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder } from '../src/services/orders.js';
import { runDailyJobs, searchOrders } from '../src/services/admin.js';
import { creditSummary } from '../src/services/credit.js';
import { createClaim, confirmClaim, rejectClaim, listClaims } from '../src/services/claims.js';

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
const lastNote = (userId) => db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId)?.body || '';

function setup(terms) {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  addToCart(db, shop.retailer.id, p.id, 10); // ₹10,500
  const id = checkout(db, shop.retailer.id, { terms }).orderIds[0];
  return { brand, shop, id };
}

test('a Pay-now order the shop reports as paid is not auto-cancelled, and ops confirms it with the paid date', () => {
  const { brand, shop, id } = setup('upfront');
  const c = client(app);
  c.login(shop.email);
  const page = c.get(`/orders/${id}`).body;
  assert.match(page, /Already paid\? Send us the UTR/);
  c.post(`/orders/${id}/payment-claim`, { amount: '10500', method: 'upi', reference: '431122334455', paid_on: today() }, { csrfFrom: `/orders/${id}` });
  assert.match(c.get(`/orders/${id}`).body, /Payment reported:/);
  clock.advanceDays(2.1);
  assert.equal(runDailyJobs(db).unpaidCancelled, 0);
  assert.equal(order(id).status, 'placed');
  const [claim] = listClaims(db);
  assert.equal(claim.amount_paise, 10_500_00);
  confirmClaim(db, admin.id, claim.id);
  assert.equal(order(id).payment_status, 'paid');
  assert.equal(istDateInput(order(id).paid_at), '2026-11-02');
  assert.match(lastNote(shop.id), /received\. Thank you/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND body LIKE 'Payment of%'").get(shop.id).n, 1); // one message, not two
  assert.match(db.prepare("SELECT body FROM notifications WHERE user_id = ? AND body LIKE '%New paid order%'").get(brand.id).body, /accept/);
  // The admin queue renders.
  const ca = client(app);
  ca.login(admin.email);
  assert.match(ca.get('/admin/payment-claims?status=all').body, /Confirmed/);
});

test('an overdue invoice the shop paid on time is not chased while ops checks, and counts as on time once confirmed', () => {
  const { brand, shop, id } = setup('net60');
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC5501' });
  const dueDay = istDateInput(order(id).due_at);
  clock.set(new Date(new Date(order(id).due_at).getTime() + 2 * 86400_000).toISOString()); // 2 days later
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 1);
  createClaim(db, shop.retailer, shop.id, id, { amount: '10500', method: 'neft', reference: 'UTR55667788', paid_on: dueDay });
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 0); // Net 60 not paused meanwhile
  assert.equal(runDailyJobs(db).overdue, 0);
  confirmClaim(db, admin.id, listClaims(db)[0].id);
  assert.equal(order(id).payment_status, 'paid');
  assert.ok(order(id).paid_at <= order(id).due_at); // paid on the due date: on time
});

test('a claim protects for 3 days only; rejecting it tells the shop why', () => {
  const { brand, shop, id } = setup('net60');
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC5502' });
  clock.set(new Date(new Date(order(id).due_at).getTime() + 86400_000).toISOString());
  createClaim(db, shop.retailer, shop.id, id, { amount: '10500', method: 'upi', reference: '999988887777', paid_on: today() });
  assert.throws(() => createClaim(db, shop.retailer, shop.id, id, { amount: '10500', method: 'upi', reference: '999988887777', paid_on: today() }), /already told us/);
  clock.advanceDays(3.5);
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 1); // grace over
  rejectClaim(db, admin.id, listClaims(db)[0].id, 'No payment with this UTR reached our account');
  assert.match(lastNote(shop.id), /could not match.*No payment with this UTR/);
  assert.equal(order(id).payment_status, 'unpaid');
});

test('money that arrives after a Pay-now order was cancelled goes to the refunds queue in full', () => {
  const { shop, id } = setup('upfront');
  createClaim(db, shop.retailer, shop.id, id, { amount: '10500', method: 'upi', reference: '123412341234', paid_on: today() });
  clock.advanceDays(3.5); // grace over, order auto-cancelled
  runDailyJobs(db);
  assert.equal(order(id).status, 'cancelled');
  confirmClaim(db, admin.id, listClaims(db)[0].id);
  const o = order(id);
  assert.equal(o.allocated_paise, 10_500_00);
  assert.equal(o.refunded_paise, 10_500_00);
  assert.equal(db.prepare("SELECT amount_paise FROM refunds WHERE order_id = ? AND status = 'due'").get(id).amount_paise, 10_500_00);
  assert.match(lastNote(shop.id), /will be refunded/);
});

test('an account-level report covers the oldest invoices; amounts and dates are checked; TKS references are searchable', () => {
  const { brand, shop, id } = setup('net60');
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC5503' });
  const bad = (f, re) => assert.throws(() => createClaim(db, shop.retailer, shop.id, null, { amount: '10500', method: 'upi', reference: 'UPI12345', paid_on: today(), ...f }), re);
  bad({ amount: '30000' }, /much more than is due/); // a little more is fine (refunded); far more is a typo
  bad({ reference: 'x' }, /UTR/);
  bad({ paid_on: '2099-01-01' }, /future/);
  bad({ method: 'cash' }, /how you paid/);
  createClaim(db, shop.retailer, shop.id, null, { amount: '10500', method: 'upi', reference: 'UPI12345', paid_on: today() });
  const c = client(app);
  c.login(shop.email);
  assert.match(c.get('/account').body, /Payment reported:/);
  confirmClaim(db, admin.id, listClaims(db)[0].id);
  assert.equal(order(id).payment_status, 'paid');
  assert.deepEqual(searchOrders(db, { q: `TKS${shop.retailer.id}` }).map((o) => o.id), [id]);
});
