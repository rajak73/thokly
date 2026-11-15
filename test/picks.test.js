import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

test('admin curates a pick from product numbers and SKUs; shops see it on Discover', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p1 = makeProduct(db, brand, { sku: 'DIYA-1', name: 'Brass diya' });
  const p2 = makeProduct(db, brand, { sku: 'TIN-1', name: 'Tea tin' });
  const ca = client(app);
  ca.login(admin.email);
  let r = ca.post('/admin/picks', { title: 'Diwali gifting', products: `#${p1.id}\nNOPE-1`, active: '1' }, { csrfFrom: '/admin/picks' });
  assert.equal(r.status, 400);
  assert.match(r.body, /NOPE-1 not found/);
  r = ca.post('/admin/picks', { title: 'Diwali gifting', arrive_by: '2027-10-20', products: `#${p1.id}\nTIN-1`, active: '1' }, { csrfFrom: '/admin/picks' });
  assert.equal(r.status, 303);
  const shop = makeRetailer(db, admin);
  const cs = client(app);
  cs.login(shop.email);
  assert.match(cs.get('/shop').body, /Diwali gifting/);
  const pg = cs.get('/picks/diwali-gifting').body;
  assert.match(pg, /Brass diya/);
  assert.match(pg, /Tea tin/);
  assert.ok(pg.indexOf('Brass diya') < pg.indexOf('Tea tin')); // curated order kept
  void p2;
});
