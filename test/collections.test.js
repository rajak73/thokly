import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder, markDelivered } from '../src/services/orders.js';
import { recordShopPayment, statement, collectionsList, setPromise } from '../src/services/collections.js';
import { creditSummary } from '../src/services/credit.js';
import { requestReturn, resolveReturn } from '../src/services/returns.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

function twoInvoices() {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  addToCart(db, shop.retailer.id, p.id, 5); // ₹5,250
  const a = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, a, { courier: 'DTDC', tracking: 'DTDC1001' });
  clock.advanceDays(2);
  addToCart(db, shop.retailer.id, p.id, 3); // ₹3,150
  const b = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, b, { courier: 'DTDC', tracking: 'DTDC1002' });
  return { brand, p, shop, a, b };
}

test('part payments are applied to the oldest invoice first', () => {
  const { shop, a, b } = twoInvoices();
  const r1 = recordShopPayment(db, { retailerId: shop.retailer.id, amount: '6000', method: 'neft', reference: 'UTR0001', userId: admin.id });
  assert.deepEqual(r1.settled, [a]);
  assert.equal(order(a).payment_status, 'paid');
  assert.equal(order(b).allocated_paise, 750_00);
  assert.equal(r1.remaining, 2_400_00);
  assert.equal(creditSummary(db, shop.retailer.id).outstanding, 2_400_00);
  const r2 = recordShopPayment(db, { retailerId: shop.retailer.id, amount: '2400', method: 'upi', reference: 'UPI99887766' });
  assert.deepEqual(r2.settled, [b]);
  assert.equal(order(b).payment_status, 'paid');
  const st = statement(db, shop.retailer.id);
  assert.equal(st.balance, 0);
  assert.equal(st.rows.filter((r) => r.kind === 'payment').length, 2);
});

test('a credit note after a part payment settles the order and moves the overpayment to the next invoice', () => {
  const { brand, shop, a, b } = twoInvoices();
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, a);
  recordShopPayment(db, { retailerId: shop.retailer.id, amount: '4000', method: 'neft', reference: 'UTR0003' });
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(a);
  requestReturn(db, shop.retailer, shop.id, a, { reason: 'Did not sell', [`qty_${item.id}`]: '2' }); // ₹2,100
  resolveReturn(db, admin.id, db.prepare('SELECT id FROM returns WHERE order_id = ?').get(a).id, { approve: true, note: 'Items received back' });
  const o = order(a);
  assert.equal(o.payment_status, 'paid'); // ₹4,000 paid + ₹2,100 credit ≥ ₹5,250
  assert.equal(o.refunded_paise, 0); // nothing refunded: the ₹850 extra now pays invoice b
  assert.equal(o.allocated_paise, 3_150_00);
  assert.equal(order(b).allocated_paise, 850_00);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM refunds').get().n, 0);
  const st = statement(db, shop.retailer.id);
  assert.equal(st.balance, 3_150_00 - 850_00); // invoice b less the moved money
  assert.equal(st.balance, creditSummary(db, shop.retailer.id).outstanding);
  void brand;
});

test('collections list, promise to pay, statement CSV and admin recording over HTTP', () => {
  const { shop } = twoInvoices();
  clock.advanceDays(62);
  const rows = collectionsList(db);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].overdue > 0);
  setPromise(db, admin.id, shop.retailer.id, { date: '2027-01-10', note: 'Half now, half Friday' });
  assert.equal(collectionsList(db)[0].promise_date, '2027-01-10');
  const ca = client(app);
  ca.login(admin.email);
  assert.match(ca.get('/admin/collections').body, /Promised to pay/);
  ca.post(`/admin/collections/${shop.retailer.id}/payment`, { amount: '1000', method: 'neft', reference: 'UTR4455', received_on: '2027-01-02' }, { csrfFrom: '/admin/collections' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payments').get().n, 1);
  const cs = client(app);
  cs.login(shop.email);
  const csv = cs.get('/account/statement?format=csv');
  assert.match(csv.headers['Content-Type'], /text\/csv/);
  assert.match(csv.body, /Payment received \(NEFT\)/);
  assert.match(cs.get('/account').body, /Pay all due/);
});

test('dates are India dates: an invoice at 01:30 IST is dated that day in the statement CSV, and a promise for yesterday is refused', () => {
  clock.set('2026-11-01T20:00:00Z'); // 01:30 IST on 2 Nov
  const { shop } = twoInvoices(); // first invoice at 01:30 IST on 2 Nov, second two days later
  const cs = client(app);
  cs.login(shop.email);
  const lines = cs.get('/account/statement?format=csv').body.split('\n').filter((l) => /Invoice/.test(l));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^2026-11-02,/, lines[0]);
  assert.match(lines[1], /^2026-11-04,/, lines[1]);
  assert.throws(() => setPromise(db, admin.id, shop.retailer.id, { date: '2026-11-03', note: '' }), /in the past/); // now 01:30 IST on 4 Nov
  setPromise(db, admin.id, shop.retailer.id, { date: '2026-11-04', note: 'today is fine' });
});
