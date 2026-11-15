// Payments review fixes (2026-11-14): one UTR is recorded once across all shops, one transfer can pay a multi-brand
// checkout, part / late / over payments have somewhere to go, reports must be real to hold stock, Net 60 off means off.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { clock, istDateInput } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder, recordPayment, releaseHeldOrders } from '../src/services/orders.js';
import { runDailyJobs } from '../src/services/admin.js';
import { createClaim, confirmClaim, rejectClaim, listClaims, claimFor } from '../src/services/claims.js';
import { recordShopPayment, statement, payableOrders } from '../src/services/collections.js';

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
  config.net60 = true;
});
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const today = () => istDateInput(clock.now());
const refunds = (id) => db.prepare('SELECT COALESCE(SUM(amount_paise), 0) AS v FROM refunds WHERE order_id = ?').get(id).v;
const claim = (form) => ({ method: 'upi', paid_on: today(), ...form });

/** A shop with one order per brand (₹10,500 each: 10 × ₹1,000 + 5% IGST), placed in one checkout. */
function setup({ brands = 1, terms = 'upfront', qty = 10, shop } = {}) {
  shop ??= makeRetailer(db, admin, { limit: 100000 });
  const bs = [];
  for (let i = 0; i < brands; i++) {
    const brand = makeBrand(db, admin, { min: 1000 });
    const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 500 });
    addToCart(db, shop.retailer.id, p.id, qty);
    bs.push(brand);
  }
  const ids = checkout(db, shop.retailer.id, { terms }).orderIds;
  return { shop, brands: bs, ids };
}

test('the e-way bill box accepts a real 12-digit number (with or without spaces)', () => {
  config.simulatePayments = true; // paid at once, so the brand can accept and ship
  const { brands, ids } = setup({ qty: 60 }); // ₹63,000: e-way bill needed
  const b = client(app);
  b.login(brands[0].email);
  b.post(`/brand/orders/${ids[0]}/accept`, {}, { csrfFrom: `/brand/orders/${ids[0]}` });
  const page = b.get(`/brand/orders/${ids[0]}`).body;
  const pattern = page.match(/id="ewaybill"[^>]*pattern="([^"]+)"/)?.[1];
  assert.ok(pattern, 'the e-way bill field has a pattern');
  // Browsers compile the pattern attribute anchored, with the v flag.
  const re = new RegExp(`^(?:${pattern})$`, 'v');
  assert.ok(re.test('331001234567'));
  assert.ok(re.test('3310 0123 4567'));
  assert.ok(!re.test('33100123456'));
  assert.ok(!re.test('dddddddddddd'));
});

test('one UTR is recorded once: not for two shops, not twice for one shop', () => {
  const a = setup();
  const b = setup();
  createClaim(db, a.shop.retailer, a.shop.id, a.ids[0], claim({ amount: '10500', reference: '431100112233' }));
  // Another account reporting the same transfer is refused at once.
  assert.throws(() => createClaim(db, b.shop.retailer, b.shop.id, b.ids[0], claim({ amount: '10500', reference: '4311 0011 2233' })), /already registered with Thokly for another account/);
  // Ops recording it by hand for the other shop is refused too, naming the shop that reported it.
  assert.throws(() => recordPayment(db, b.ids[0], { userId: admin.id, method: 'neft', reference: '431100112233' }), /has reported a payment with reference/);
  confirmClaim(db, admin.id, listClaims(db)[0].id);
  assert.throws(() => recordPayment(db, b.ids[0], { userId: admin.id, method: 'neft', reference: '431100112233' }), /already recorded for another shop/);
  assert.equal(order(b.ids[0]).payment_status, 'unpaid');

  // Net 60: a double click on "Record payment" does not record the money twice.
  const n = setup({ terms: 'net60' });
  shipOrder(db, n.brands[0].brand, n.brands[0].id, n.ids[0], { courier: 'Delhivery', tracking: 'AWB1' });
  recordShopPayment(db, { retailerId: n.shop.retailer.id, amount: '5000', method: 'neft', reference: 'SBIN0001', userId: admin.id });
  assert.throws(() => recordShopPayment(db, { retailerId: n.shop.retailer.id, amount: '5000', method: 'neft', reference: 'sbin0001', userId: admin.id }), /already recorded for this shop/);
  assert.equal(order(n.ids[0]).allocated_paise, 5000_00);
});

test('one transfer for a two-brand checkout: reported once, protects both orders, pays both with one payment', () => {
  const { shop, brands, ids } = setup({ brands: 2 });
  const c = client(app);
  c.login(shop.email);
  const page = c.get(`/orders/${ids[0]}`).body;
  assert.match(page, /Pay all 2 orders in one payment of <strong>₹21,000/);
  assert.match(page, /TK\d+-\d+/); // one reference for both
  c.post(`/orders/${ids[0]}/payment-claim`, claim({ amount: '21000', reference: '431199998888' }), { csrfFrom: `/orders/${ids[0]}` });
  assert.ok(claimFor(db, shop.retailer.id, ids[1]), 'the other order shows the report too');
  // A second report for the other order is refused while this one is checked.
  assert.throws(() => createClaim(db, shop.retailer, shop.id, ids[1], claim({ amount: '10500', reference: '431199997777' })), /already told us/);
  clock.advanceDays(2.1);
  assert.equal(runDailyJobs(db).unpaidCancelled, 0, 'both orders are protected');
  const [cl] = listClaims(db);
  assert.deepEqual(cl.checkoutOrders.map((x) => x.id), ids);
  const ca = client(app);
  ca.login(admin.email);
  assert.match(ca.get('/admin/payment-claims').body, /one payment for one checkout/);
  confirmClaim(db, admin.id, cl.id);
  for (const id of ids) assert.equal(order(id).payment_status, 'paid');
  const pays = db.prepare('SELECT * FROM payments').all();
  assert.equal(pays.length, 1);
  assert.equal(pays[0].amount_paise, 21_000_00);
  assert.equal(db.prepare('SELECT SUM(amount_paise) AS v FROM payment_allocations WHERE payment_id = ?').get(pays[0].id).v, 21_000_00);
  for (const b of brands) assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND body LIKE 'New paid order%'").get(b.id));
});

test('a checkout transfer that covers only some orders pays those, and money left over is refunded', () => {
  const { shop, ids } = setup({ brands: 3 });
  // ₹22,000 pays two ₹10,500 orders in full; ₹1,000 is left over.
  createClaim(db, shop.retailer, shop.id, ids[1], claim({ amount: '22000', reference: 'UTR22000' }));
  confirmClaim(db, admin.id, listClaims(db)[0].id);
  assert.deepEqual(ids.map((id) => order(id).payment_status), ['paid', 'paid', 'unpaid']);
  assert.equal(refunds(ids[0]) + refunds(ids[1]), 1000_00);
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(shop.id).body, /Still waiting for payment: order #\d+/);
});

test('ops can record one transfer for all the orders of a checkout from Receivables', () => {
  const { ids } = setup({ brands: 2 });
  const ca = client(app);
  ca.login(admin.email);
  const page = ca.get('/admin/receivables').body;
  const action = page.match(/action="(\/admin\/checkouts\/[^"]+\/paid)"/)?.[1];
  assert.ok(action, 'a one-payment form is offered');
  ca.post(action, { amount: String(21_000_00), reference: 'HDFCN52026', paid_on: today() }, { csrfFrom: '/admin/receivables' });
  for (const id of ids) assert.equal(order(id).payment_status, 'paid');
});

test('a short Pay-now payment is recorded as a part payment; the rest completes it, or it is refunded on cancel', () => {
  const { shop, ids } = setup({ brands: 2 });
  const [first, second] = ids;
  createClaim(db, shop.retailer, shop.id, first, claim({ amount: '10000', reference: 'PART10000' }));
  confirmClaim(db, admin.id, listClaims(db)[0].id);
  assert.equal(order(first).payment_status, 'unpaid');
  assert.equal(order(first).allocated_paise, 10_000_00);
  const c = client(app);
  c.login(shop.email);
  assert.match(c.get(`/orders/${first}`).body, /₹10,000 received; ₹500 still to pay/);
  createClaim(db, shop.retailer, shop.id, first, claim({ amount: '500', reference: 'REST500' }));
  confirmClaim(db, admin.id, listClaims(db).find((x) => x.status === 'pending').id);
  assert.equal(order(first).payment_status, 'paid');

  // The other order gets part of its money and nothing more: it is cancelled after 4 days and the part refunded.
  createClaim(db, shop.retailer, shop.id, second, claim({ amount: '3000', reference: 'PART3000' }));
  confirmClaim(db, admin.id, listClaims(db).find((x) => x.status === 'pending').id);
  clock.advanceDays(2.5);
  runDailyJobs(db);
  assert.equal(order(second).status, 'placed', 'a part-paid order gets longer');
  clock.advanceDays(2);
  runDailyJobs(db);
  assert.equal(order(second).status, 'cancelled');
  assert.equal(order(second).payment_status, 'refunded');
  assert.equal(refunds(second), 3000_00);
});

test('money paid after a Pay-now order was auto-cancelled can be reported, and is refunded', () => {
  const { shop, ids } = setup();
  clock.advanceDays(2.1);
  runDailyJobs(db);
  assert.equal(order(ids[0]).status, 'cancelled');
  const c = client(app);
  c.login(shop.email);
  assert.match(c.get(`/orders/${ids[0]}`).body, /Paid for this order anyway\? Get your money back/);
  createClaim(db, shop.retailer, shop.id, ids[0], claim({ amount: '10500', reference: 'LATE10500' }));
  confirmClaim(db, admin.id, listClaims(db)[0].id);
  assert.equal(refunds(ids[0]), 10_500_00);
  assert.equal(db.prepare('SELECT SUM(amount_paise) AS v FROM payments').get().v, 10_500_00);
});

test('only a real report protects an unpaid order: not ₹1, and not one filed after a rejection', () => {
  const { shop, ids } = setup({ brands: 2 });
  createClaim(db, shop.retailer, shop.id, ids[0], claim({ amount: '1', reference: 'FAKE0001' }));
  createClaim(db, shop.retailer, shop.id, ids[1], claim({ amount: '10500', reference: 'FAKE0002' }));
  rejectClaim(db, admin.id, listClaims(db).find((x) => x.order_id === ids[1]).id, 'No such payment in our bank');
  createClaim(db, shop.retailer, shop.id, ids[1], claim({ amount: '10500', reference: 'FAKE0003' }));
  clock.advanceDays(2.1);
  assert.equal(runDailyJobs(db).unpaidCancelled, 2);
});

test('paying more than a Net 60 shop owes is recorded, and the extra is refunded; the statement still balances', () => {
  const { shop, brands, ids } = setup({ terms: 'net60' });
  shipOrder(db, brands[0].brand, brands[0].id, ids[0], { courier: 'Delhivery', tracking: 'AWB2' });
  const res = recordShopPayment(db, { retailerId: shop.retailer.id, amount: '11000', method: 'neft', reference: 'OVER11000', userId: admin.id });
  assert.equal(res.refunded, 500_00);
  assert.equal(order(ids[0]).payment_status, 'paid');
  assert.equal(refunds(ids[0]), 500_00);
  const st = statement(db, shop.retailer.id);
  assert.equal(st.balance, payableOrders(db, shop.retailer.id).reduce((s, o) => s + o.due, 0));
  // A shop that overpaid can report it, too (within reason).
  const m = setup({ terms: 'net60', shop });
  shipOrder(db, m.brands[0].brand, m.brands[0].id, m.ids[0], { courier: 'Delhivery', tracking: 'AWB3' });
  assert.doesNotThrow(() => createClaim(db, shop.retailer, shop.id, m.ids[0], claim({ amount: '10600', reference: 'OVERREP1' })));
  assert.throws(() => createClaim(db, shop.retailer, shop.id, null, claim({ amount: '500000', reference: 'TYPO0001' })), /much more than is due/);
});

test('with Net 60 switched off, verifying a shop cancels its held Net 60 orders instead of extending credit', () => {
  const shop = makeRetailer(db, admin, { approve: false, limit: 100000 });
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 100 });
  addToCart(db, shop.retailer.id, p.id, 5);
  const [id] = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds;
  assert.equal(order(id).kyc_hold, 1);
  config.net60 = false;
  assert.equal(releaseHeldOrders(db, shop.retailer.id), 0);
  assert.equal(order(id).status, 'cancelled');
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(shop.id).body, /Net 60, which is not available yet/);
});

test('the statement shows Pay-now money too: advance, invoice at dispatch, refunds; it settles to zero', () => {
  config.net60 = false;
  const { shop, brands, ids } = setup({ brands: 2 });
  createClaim(db, shop.retailer, shop.id, ids[0], claim({ amount: '21000', reference: 'STMT21000' }));
  confirmClaim(db, admin.id, listClaims(db)[0].id);
  const c = client(app);
  c.login(shop.email);
  let page = c.get('/account/statement').body;
  assert.match(page, /<h2 class="h3 mt-18">Pay now<\/h2>/);
  assert.doesNotMatch(page, /<h2 class="h3">Net 60<\/h2>/);
  assert.match(page, /Paid in advance for orders not shipped yet/);
  for (const [i, id] of ids.entries()) {
    const b = brands.find((x) => x.brand.id === order(id).brand_id);
    shipOrder(db, b.brand, b.id, id, { courier: 'Delhivery', tracking: `AWB-S${i}` });
  }
  const st = statement(db, shop.retailer.id, { payNow: true });
  assert.deepEqual(st.rows.map((r) => r.kind), ['payment', 'invoice', 'invoice']);
  assert.equal(st.balance, 0);
  const csv = c.get('/account/statement?format=csv&part=paynow');
  assert.match(csv.headers['Content-Disposition'], /thokly-paynow-statement/);
  assert.match(csv.body, /STMT21000/);
  // The Net 60 statement is unchanged by Pay-now money.
  assert.equal(statement(db, shop.retailer.id).rows.length, 0);
});

test('a brand does not see an unpaid Pay-now order on its payouts page either', () => {
  const { brands } = setup();
  const b = client(app);
  b.login(brands[0].email);
  const page = b.get('/brand/payouts').body;
  assert.doesNotMatch(page, /#\d+<\/a>.*₹10,500/s);
  assert.equal(b.last.status, 200);
});
