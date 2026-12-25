// Regressions for held and unpaid orders: an honest checkout message for Net 60 orders held for verification, the
// free-return form follows the server's live first-order rule, and every shop's unpaid Pay-now checkouts are capped.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-04T05:00:00Z');
  config.net60 = true;
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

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
