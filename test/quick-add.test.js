// Quick add on product cards (case packs, back to the card, what is in the cart) and "Buy again" on Discover.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, cancelOrder } from '../src/services/orders.js';
import { buyAgain } from '../src/services/catalog.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-05T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

const card = (body, id) => body.match(new RegExp(`<article class="pcard" id="${id}">[\\s\\S]*?</article>`))?.[0] || '';

test('quick add: a case-pack stepper on each card adds to the cart and comes back to that card', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 300, mrp: 800, pack: 6, stock: 40 });
  const shop = makeRetailer(db, admin);
  const c = client(app);
  c.login(shop.email);
  const tile = card(c.get('/shop').body, `p-${p.id}`);
  assert.match(tile, /action="\/cart\/add"/);
  assert.match(tile, /data-step="6" data-max="36"/);
  assert.match(tile, /name="qty" value="6" min="6" step="6" max="36"/);
  const referer = { referer: 'http://localhost:3000/shop?cat=textiles' };
  const r = c.post('/cart/add', { product_id: p.id, qty: '12', at: `p-${p.id}` }, { csrfFrom: '/shop', headers: referer });
  assert.equal(r.headers.Location, `/shop?cat=textiles#p-${p.id}`);
  assert.match(card(c.get('/shop').body, `p-${p.id}`), /12 in cart/);
  assert.equal(c.post('/cart/add', { product_id: p.id, qty: '6', at: '"><b>' }, { csrfFrom: '/shop', headers: referer }).headers.Location, '/shop?cat=textiles');
  const bad = c.post('/cart/add', { product_id: p.id, qty: '5', at: `p-${p.id}` }, { csrfFrom: '/shop', headers: referer });
  assert.equal(bad.headers.Location, '/shop?cat=textiles', 'an error goes to the top of the page, where its message is');
  assert.match(c.get('/shop').body, /sold in packs of 6/);
  assert.equal(db.prepare('SELECT qty FROM cart_items WHERE product_id = ?').get(p.id).qty, 18);
});

test('quick add is not offered where the product page would refuse it', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const out = makeProduct(db, brand, { pack: 4, stock: 3 });
  const comp = makeBrand(db, admin, { min: 1000, state: '08' });
  db.prepare("UPDATE brands SET gst_scheme = 'composition' WHERE id = ?").run(comp.brand.id);
  const local = makeProduct(db, comp, { gst: 0 });
  const shop = makeRetailer(db, admin, { state: '27' });
  const c = client(app);
  c.login(shop.email);
  const body = c.get('/shop').body;
  assert.match(card(body, `p-${out.id}`), /Out of stock/);
  assert.doesNotMatch(card(body, `p-${out.id}`), /quickadd/);
  assert.match(card(body, `p-${local.id}`), new RegExp(local.name));
  assert.doesNotMatch(card(body, `p-${local.id}`), /quickadd/, 'composition brands sell within their own state only');
  const cb = client(app);
  cb.login(brand.email);
  const preview = cb.get(`/brands/${brand.brand.slug}`);
  assert.equal(preview.status, 200);
  assert.doesNotMatch(preview.body, /quickadd/, 'brands preview the page without the form');
});

test('Buy again: the shop’s past products, latest order first, prefilled with the last quantity', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const [a, b, gone, dropped] = [1, 2, 3, 4].map(() => makeProduct(db, brand, { wholesale: 500, mrp: 1200, stock: 200 }));
  const shop = makeRetailer(db, admin);
  const order = (lines) => {
    for (const [p, qty] of lines) addToCart(db, shop.retailer.id, p.id, qty);
    return checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  };
  order([[a, 4], [dropped, 4]]);
  clock.advanceDays(1);
  order([[a, 8], [b, 6]]);
  clock.advanceDays(1);
  cancelOrder(db, shop.retailer, shop.id, order([[gone, 4]]));
  db.prepare('UPDATE products SET active = 0 WHERE id = ?').run(dropped.id);
  assert.deepEqual(buyAgain(db, shop.retailer.id).map((p) => [p.id, p.last_qty]), [[a.id, 8], [b.id, 6]]);

  const c = client(app);
  c.login(shop.email);
  const body = c.get('/shop').body;
  assert.match(body, /<h2>Buy again<\/h2>/);
  const tile = card(body, `again-${a.id}`);
  assert.match(tile, /Last order: 8 units/);
  assert.match(tile, /name="qty" value="8"/);
  assert.match(tile, new RegExp(`name="at" value="again-${a.id}"`));
  assert.equal(card(body, `again-${gone.id}`), '');
  assert.doesNotMatch(c.get('/shop?q=product').body, /Buy again/, 'only on the plain Discover page');
  const newShop = client(app);
  newShop.login(makeRetailer(db, admin).email);
  assert.doesNotMatch(newShop.get('/shop').body, /Buy again/);
});
