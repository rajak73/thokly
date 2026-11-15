// Production payment mode: nothing is "paid" until Thokly confirms money was received.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, acceptOrder, shipOrder, recordPayment } from '../src/services/orders.js';
import { runDailyJobs } from '../src/services/admin.js';

let db, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  config.simulatePayments = false;
  db = freshDb();
  admin = makeAdmin(db);
});
afterEach(() => {
  clock.set(null);
  config.simulatePayments = true;
});
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

function upfrontOrder({ approve = false } = {}) {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin, { approve });
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  return { brand, p, shop, id };
}

test('Pay-now orders wait for confirmed payment; brands cannot ship them before', () => {
  const { brand, shop, id } = upfrontOrder();
  assert.equal(order(id).payment_status, 'unpaid');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND body LIKE '%order #%'").get(brand.id).n, 0); // brand not pinged yet
  // Unpaid Pay-now orders are invisible to the brand (security review 2026-11-14), so it cannot act on them.
  assert.throws(() => acceptOrder(db, brand.brand, brand.id, id), /awaiting payment|not found/i);
  assert.throws(() => shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC1234' }), /awaiting payment|not found/i);
  // Shop cannot mark its own order paid
  const c = client(appFor(db));
  c.login(shop.email);
  const r = c.post(`/orders/${id}/pay`, {}, { csrfFrom: `/orders/${id}` });
  assert.equal(r.status, 303);
  assert.equal(order(id).payment_status, 'unpaid');
  // Ops confirms the transfer, then the brand is notified and can ship
  recordPayment(db, id, { userId: admin.id, method: 'neft', reference: 'UTR5555', expectedAmount: order(id).total_paise, paidOn: '2026-11-01' });
  assert.equal(order(id).payment_status, 'paid');
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(brand.id).body, /paid order/);
  acceptOrder(db, brand.brand, brand.id, id);
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC1234' });
});

test('unpaid Pay-now orders are cancelled after 48 hours and stock comes back', () => {
  const { p, id } = upfrontOrder();
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p.id).stock, 40);
  clock.advanceDays(1);
  assert.equal(runDailyJobs(db).unpaidCancelled, 0);
  clock.advanceDays(1.1);
  assert.equal(runDailyJobs(db).unpaidCancelled, 1);
  assert.equal(order(id).status, 'cancelled');
  assert.equal(order(id).payment_status, 'void');
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p.id).stock, 50);
});

test('Net 60 invoices are settled only by ops-recorded payments in production mode', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC9999' });
  const c = client(appFor(db));
  c.login(shop.email);
  const page = c.get(`/orders/${id}`).body;
  assert.match(page, new RegExp(config.payTo.upi.replace('.', '\\.')));
  assert.doesNotMatch(page, /Pay ₹[\d,]+ by UPI<\/button>/);
  c.post(`/orders/${id}/pay`, {}, { csrfFrom: `/orders/${id}` });
  assert.equal(order(id).payment_status, 'unpaid');
});

test('account page renders payment instructions in production mode when invoices are due', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC6060' });
  const c = client(appFor(db));
  c.login(shop.email);
  const r = c.get('/account');
  assert.equal(r.status, 200);
  assert.match(r.body, /Pay your Net 60 invoices|Pay what is overdue/);
  assert.match(r.body, new RegExp(`TKS${shop.retailer.id}`));
  assert.doesNotMatch(r.body, /Pay all due ·/);
});

test('payment instructions carry a UPI QR code and app link with the amount and reference', () => {
  const { shop, id } = upfrontOrder();
  const total = order(id).total_paise;
  const c = client(appFor(db));
  c.login(shop.email);
  const page = c.get(`/orders/${id}`).body;
  assert.match(page, /<svg class="qr"[^>]*aria-label="UPI QR code: pay Thokly ₹[\d,.]+, reference TK\d+"/);
  const href = /<a class="btn btn-accent btn-sm upi-open" href="([^"]+)"/.exec(page)[1].replace(/&amp;/g, '&');
  const u = new URL(href);
  assert.equal(u.protocol, 'upi:');
  assert.equal(u.searchParams.get('pa'), config.payTo.upi);
  assert.equal(u.searchParams.get('am'), (total / 100).toFixed(2));
  assert.equal(u.searchParams.get('cu'), 'INR');
  assert.equal(u.searchParams.get('tn'), `Thokly TK${id}`);
});

test('above the usual UPI limit the QR leaves the amount to the payer', async () => {
  const { upiLink, UPI_MAX_PAISE } = await import('../src/views/components.js');
  assert.match(upiLink(UPI_MAX_PAISE, 'TK1'), /am=100000\.00/);
  assert.doesNotMatch(upiLink(UPI_MAX_PAISE + 1, 'TK1'), /am=/);
});
