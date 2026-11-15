import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder, markDelivered, recordPayment } from '../src/services/orders.js';
import { recordShopPayment } from '../src/services/collections.js';
import { requestReturn, resolveReturn } from '../src/services/returns.js';
import { setCreditLimit } from '../src/services/admin.js';

// MONEY-05: a limit increase earned by an on-time payment is withdrawn when a later credit note
// gives that payment back (e.g. a full free return), but survives a small credit or an admin decision.

let db, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  db = freshDb();
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

const shopRow = (id) => db.prepare('SELECT credit_limit_paise, credit_bumped_at FROM retailers WHERE id = ?').get(id);
const lastNote = (userId) => db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId)?.body || '';

/** A delivered first order (free return eligible) of `units` × ₹1,000 + 5% GST, paid in full on time. */
function paidOnTime(units, { pay = 'statement' } = {}) {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { limit: 50000 }); // threshold: max(₹5,000, 20% of ₹50,000) = ₹10,000
  addToCart(db, shop.retailer.id, p.id, units);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: `DTDC${units}00` });
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
  clock.advanceDays(10);
  const total = db.prepare('SELECT total_paise FROM orders WHERE id = ?').get(id).total_paise;
  const res =
    pay === 'statement'
      ? recordShopPayment(db, { retailerId: shop.retailer.id, amount: total, method: 'neft', reference: 'UTR7001', userId: admin.id })
      : recordPayment(db, id, { method: 'upi', reference: 'UPI7001', userId: admin.id });
  return { shop, id, newLimit: res.newLimit };
}

function returnUnits(shop, orderId, qty) {
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(orderId);
  requestReturn(db, shop.retailer, shop.id, orderId, { reason: 'Did not sell', [`qty_${item.id}`]: String(qty) });
  resolveReturn(db, admin.id, db.prepare("SELECT id FROM returns WHERE order_id = ? AND status = 'requested'").get(orderId).id, { approve: true, note: 'Items received back' });
}

test('a full free return after an on-time payment withdraws the increase it earned', () => {
  const { shop, id, newLimit } = paidOnTime(10); // ₹10,500
  assert.equal(newLimit, 55_000_00);
  assert.equal(shopRow(shop.retailer.id).credit_limit_paise, 55_000_00);

  returnUnits(shop, id, 10);
  const o = db.prepare('SELECT refunded_paise FROM orders WHERE id = ?').get(id);
  assert.equal(o.refunded_paise, 10_500_00); // the whole payment goes back to the shop
  const r = shopRow(shop.retailer.id);
  assert.equal(r.credit_limit_paise, 50_000_00);
  assert.equal(r.credit_bumped_at, null); // the cooldown no longer runs from a withdrawn increase
  assert.match(lastNote(shop.id), /Net 60 limit is back to ₹50,000/);
  assert.equal(db.prepare("SELECT status FROM credit_bumps WHERE retailer_id = ?").get(shop.retailer.id).status, 'withdrawn');
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'credit_limit_withdrawn'").get());
});

test('the single-order payment path is covered too', () => {
  const { shop, id, newLimit } = paidOnTime(12, { pay: 'order' }); // ₹12,600
  assert.equal(newLimit, 55_000_00);
  returnUnits(shop, id, 12);
  assert.equal(shopRow(shop.retailer.id).credit_limit_paise, 50_000_00);
});

test('a small credit note that leaves the payment above the threshold keeps the increase', () => {
  const { shop, id } = paidOnTime(15); // ₹15,750
  returnUnits(shop, id, 2); // ₹2,100 back; ₹13,650 still paid on time ≥ ₹10,000
  assert.equal(shopRow(shop.retailer.id).credit_limit_paise, 55_000_00);
  assert.equal(db.prepare("SELECT status FROM credit_bumps WHERE retailer_id = ?").get(shop.retailer.id).status, 'active');
  assert.doesNotMatch(lastNote(shop.id), /limit is back/);
});

test('a limit an admin set after the increase is left alone', () => {
  const { shop, id } = paidOnTime(10);
  setCreditLimit(db, admin.id, shop.retailer.id, '60000');
  returnUnits(shop, id, 10);
  assert.equal(shopRow(shop.retailer.id).credit_limit_paise, 60_000_00);
  assert.equal(db.prepare("SELECT status FROM credit_bumps WHERE retailer_id = ?").get(shop.retailer.id).status, 'superseded');
});
