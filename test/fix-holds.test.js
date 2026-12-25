// Regressions for held and unpaid orders: an honest checkout message for Net 60 orders held for verification, the
// free-return form follows the server's live first-order rule, and every shop's unpaid Pay-now checkouts are capped.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { config, RULES } from '../src/config.js';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, cancelOrder, acceptOrder, shipOrder, markDelivered } from '../src/services/orders.js';
import { runDailyJobs } from '../src/services/admin.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-04T05:00:00Z');
  config.net60 = true;
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => {
  clock.set(null);
  config.simulatePayments = true;
});

test('a Net 60 checkout held for shop verification says so instead of "Brands have been notified"', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, stock: 100 });
  const placeNet60 = (shop) => {
    addToCart(db, shop.retailer.id, p.id, 5);
    const c = client(app);
    c.login(shop.email);
    const r = c.post('/checkout', { terms: 'net60' }, { csrfFrom: '/cart' });
    return c.get(r.headers.Location).body;
  };
  const held = placeNet60(makeRetailer(db, admin, { approve: false }));
  assert.match(held, /It is on hold until we verify your shop/);
  assert.doesNotMatch(held, /Brands have been notified/);
  assert.match(placeNet60(makeRetailer(db, admin)), /Brands have been notified/);
});

test('the free-return form shows on an order that became the first live one after an earlier order was cancelled', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 500, mrp: 1200, stock: 100 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 4);
  const first = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  addToCart(db, shop.retailer.id, p.id, 4);
  const second = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  assert.equal(db.prepare('SELECT is_first_order FROM orders WHERE id = ?').get(second).is_first_order, 0);
  cancelOrder(db, shop.retailer, shop.id, first);
  acceptOrder(db, brand.brand, brand.id, second);
  shipOrder(db, brand.brand, brand.id, second, { courier: 'DTDC', tracking: 'DTDC5501' });
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, second);
  const c = client(app);
  c.login(shop.email);
  assert.match(c.get(`/orders/${second}`).body, /Return unsold items for free/);
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(second);
  assert.equal(c.post(`/orders/${second}/return`, { [`qty_${item.id}`]: '2', reason: 'Did not sell in my store' }, { csrfFrom: `/orders/${second}` }).status, 303);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM returns WHERE order_id = ?').get(second).n, 1);
});

test('a verified shop may keep only a few unpaid Pay-now checkouts open; lapsed ones release stock and the slot', () => {
  config.simulatePayments = false;
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 500, mrp: 1500, stock: 100 });
  const shop = makeRetailer(db, admin);
  const payNow = () => {
    addToCart(db, shop.retailer.id, p.id, 4);
    return checkout(db, shop.retailer.id, { terms: 'upfront' });
  };
  for (let i = 0; i < RULES.unpaidCheckouts; i++) payNow();
  assert.throws(payNow, /You already have 5 unpaid Pay-now checkouts\. Pay or cancel your earlier unpaid order first\.$/);
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p.id).stock, 100 - 4 * RULES.unpaidCheckouts);
  clock.advanceDays(2.1);
  assert.equal(runDailyJobs(db).unpaidCancelled, RULES.unpaidCheckouts);
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p.id).stock, 100);
  assert.equal(checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds.length, 1, 'the cart line kept from the refused checkout goes through');
});
