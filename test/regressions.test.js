// Regression tests for the bug-hunt review findings (each test names the finding it locks down).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock, endOfIstDay } from '../src/lib/dates.js';
import { RULES } from '../src/config.js';
import { makeGstin, sgstLabel } from '../src/lib/gstin.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor, fresh } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, acceptOrder, shipOrder, markDelivered, cancelOrder, recordPayment, nextInvoiceNo } from '../src/services/orders.js';
import { creditSummary } from '../src/services/credit.js';
import { requestReturn, resolveReturn, returnEligibility } from '../src/services/returns.js';
import { decideRetailer, decideBrand, markPayoutSent, receivables, runDailyJobs, payoutsDue } from '../src/services/admin.js';
import { saveProduct } from '../src/services/catalog.js';
import { signupRetailer } from '../src/services/accounts.js';
import { getOrderAny } from '../src/services/orders.js';

let db, admin;
beforeEach(() => {
  clock.set('2026-11-01T09:30:00Z'); // 1 Nov, 15:00 IST
  db = freshDb();
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

function placed({ terms = 'net60', qty = 20, limit, wholesale = 350, mrp = 799, min = 1000 } = {}) {
  const brand = makeBrand(db, admin, { state: '08', min });
  const p = makeProduct(db, brand, { wholesale, mrp, gst: 5, pack: 1, stock: 1000 });
  const shop = makeRetailer(db, admin, { state: '27', limit });
  addToCart(db, shop.retailer.id, p.id, qty);
  const id = checkout(db, shop.retailer.id, { terms }).orderIds[0];
  return { brand, p, shop, id };
}

test('#1 payouts: only the orders shown to the admin are marked paid', () => {
  const { brand, shop, id } = placed();
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC1111' });
  markDelivered(db, { by: 'system' }, id);
  clock.advanceDays(3.1); // past the shop's 72-hour problem window
  const shown = payoutsDue(db)[0];
  // A second order becomes eligible after the page loaded
  addToCart(db, shop.retailer.id, db.prepare('SELECT product_id FROM order_items WHERE order_id = ?').get(id).product_id, 10);
  const id2 = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id2, { courier: 'DTDC', tracking: 'DTDC2222' });
  markDelivered(db, { by: 'system' }, id2);
  clock.advanceDays(3.1);
  markPayoutSent(db, admin.id, brand.brand.id, 'UTR1234', { orderIds: shown.orders.map((o) => o.id).join(','), expectedAmount: shown.amount });
  assert.equal(order(id).payout_status, 'paid');
  assert.equal(order(id2).payout_status, 'eligible');
  // Stale amount is rejected
  assert.throws(() => markPayoutSent(db, admin.id, brand.brand.id, 'UTR9999', { orderIds: String(id2), expectedAmount: 1 }), /changed since this page loaded/);
});

test('#2 due date and return window are whole IST days', () => {
  const { brand, shop, id } = placed();
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC3333' }); // 1 Nov 15:00 IST
  assert.equal(order(id).due_at, endOfIstDay('2026-11-01T09:30:00Z', 60).toISOString()); // 31 Dec 23:59:59.999 IST
  clock.set('2026-12-31T10:30:00Z'); // 31 Dec 16:00 IST: due today, not overdue
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 0);
  assert.equal(runDailyJobs(db).overdue, 0);
  assert.equal(recordPayment(db, id, { retailerId: shop.retailer.id }).onTime, true);

  clock.set('2026-11-01T09:30:00Z');
  const b = placed();
  shipOrder(db, b.brand.brand, b.brand.id, b.id, { courier: 'DTDC', tracking: 'DTDC4444' });
  clock.set('2026-11-03T12:30:00Z'); // 3 Nov 18:00 IST
  markDelivered(db, { by: 'retailer', ownerId: b.shop.retailer.id }, b.id);
  // Net 60: the free-return window runs to the payment due date (31 Dec, end of day IST)
  clock.set('2026-12-31T13:30:00Z'); // 31 Dec 19:00 IST
  assert.equal(returnEligibility(getOrderAny(db, b.id)).ok, true);
  clock.set('2026-12-31T18:31:00Z'); // 1 Jan 00:01 IST
  assert.equal(returnEligibility(getOrderAny(db, b.id)).ok, false);
  // Pay now: 60 whole IST days from delivery
  clock.set('2026-11-01T09:30:00Z');
  const u = placed({ terms: 'upfront' });
  shipOrder(db, u.brand.brand, u.brand.id, u.id, { courier: 'DTDC', tracking: 'DTDC4545' });
  clock.set('2026-11-03T12:30:00Z'); // delivered 3 Nov 18:00 IST
  markDelivered(db, { by: 'retailer', ownerId: u.shop.retailer.id }, u.id);
  clock.set('2027-01-02T13:30:00Z'); // 2 Jan 19:00 IST
  assert.equal(returnEligibility(getOrderAny(db, u.id)).ok, true);
  clock.set('2027-01-02T18:31:00Z'); // 3 Jan 00:01 IST
  assert.equal(returnEligibility(getOrderAny(db, u.id)).ok, false);
  // Receivables show 1 day late on 1 Jan for the 31 Dec due date
  const c = placed();
  clock.set('2026-11-01T09:30:00Z');
  shipOrder(db, c.brand.brand, c.brand.id, c.id, { courier: 'DTDC', tracking: 'DTDC5555' });
  clock.set('2027-01-01T03:00:00Z'); // 1 Jan 08:30 IST
  const row = receivables(db).rows.find((r) => r.id === c.id);
  assert.equal(row.daysLate, 1);
  assert.equal(row.bucket, 'd1_30');
});

test('#3 credit growth: small orders and rapid cycles cannot farm the limit', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 10000 });
  const shop = makeRetailer(db, admin, { limit: 25000 });
  const cycle = (qty) => {
    addToCart(db, shop.retailer.id, p.id, qty);
    const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
    shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: `DTDC${1000 + id}` });
    return recordPayment(db, id, { retailerId: shop.retailer.id });
  };
  assert.equal(cycle(2).newLimit, null); // ₹2,100 < ₹5,000 threshold
  assert.equal(cycle(6).newLimit, 27_500_00); // ₹6,300 qualifies
  for (let i = 0; i < 5; i++) assert.equal(cycle(6).newLimit, null); // cooldown
  clock.advanceDays(RULES.creditBumpCooldownDays);
  assert.equal(cycle(6).newLimit, 30_300_00); // next bump only after the cooldown
});

test('#4 editing a product applies stock as a change, never resurrecting sold units', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 10 });
  const shop = makeRetailer(db, admin);
  const seen = 10; // brand opened the edit form
  addToCart(db, shop.retailer.id, p.id, 10);
  checkout(db, shop.retailer.id, { terms: 'net60' });
  const form = { name: p.name, sku: p.sku, hsn: p.hsn, gst_rate: '5', wholesale: '350', mrp: '799', case_pack: '1', category: 'textiles', active: '1', description: 'better copy' };
  const res = saveProduct(db, brand.brand, brand.id, { ...form, stock: '10', stock_seen: String(seen) }, p.id);
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p.id).stock, 0);
  assert.match(res.note, /kept the live figure/);
  saveProduct(db, brand.brand, brand.id, { ...form, stock: '5', stock_seen: '0' }, p.id); // restock +5
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p.id).stock, 5);
});

test('#5 checkout refuses when the total changed since the cart was shown', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 100, mrp: 800, pack: 1 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 20);
  const shownTotal = 2100_00;
  db.prepare('UPDATE products SET wholesale_paise = 70000 WHERE id = ?').run(p.id);
  assert.throws(() => checkout(db, shop.retailer.id, { terms: 'upfront', expectedTotal: shownTotal }), /Prices or stock changed/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
});

test('#6 rejecting a shop cancels its unshipped Net 60 orders and blocks shipping', () => {
  const { brand, shop, id, p } = placed();
  decideRetailer(db, admin.id, shop.retailer.id, { approve: false });
  assert.equal(order(id).status, 'cancelled');
  assert.equal(order(id).payout_status, 'void');
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p.id).stock, 1000);
  assert.throws(() => acceptOrder(db, brand.brand, brand.id, id), /already cancelled/);
});

test('#7 invoice codes never collide across brands', () => {
  const brand = makeBrand(db, admin);
  db.prepare('UPDATE brands SET id = 800 WHERE id = ?').run(brand.brand.id);
  const b2 = makeBrand(db, admin);
  db.prepare('UPDATE brands SET id = 10368 WHERE id = ?').run(b2.brand.id);
  const b3 = makeBrand(db, admin);
  db.prepare('UPDATE brands SET id = 1000000 WHERE id = ?').run(b3.brand.id);
  const a = nextInvoiceNo(db, 800);
  const b = nextInvoiceNo(db, 10368);
  assert.notEqual(a, b);
  for (const no of [a, b, nextInvoiceNo(db, 1_000_000)]) assert.ok(no.length <= 16, no);
});

test('#8 brands cannot self-confirm delivery; self-referral and duplicate Udyam are blocked', () => {
  const { brand, id } = placed();
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC6666' });
  assert.throws(() => markDelivered(db, { by: 'brand', ownerId: brand.brand.id }, id), /confirmed by the shop/);
  const code = db.prepare('SELECT referral_code, gstin FROM brands WHERE id = ?').get(brand.brand.id);
  const base = { name: 'X', email: 'self@t.in', phone: '9876501234', password: 'longpassword', shop_name: 'Self Shop', shop_type: 'Gift shop', city: 'Jaipur', pincode: '302001', address: 'Somewhere long enough' };
  const pan = code.gstin.slice(2, 12);
  signupRetailer(db, { ...base, gstin: makeGstin('08', pan, '2') }, { referralCode: code.referral_code });
  const self = db.prepare("SELECT referred_by_brand_id FROM retailers WHERE shop_name = 'Self Shop'").get();
  assert.equal(self.referred_by_brand_id, null);
  const c = client(appFor(db));
  c.login(admin.email);
  assert.match(c.get('/admin/kyc').body, /Same PAN as brand/);
});

test('#9 offline payment uses the received date and the amount the admin saw', () => {
  const { brand, shop, id } = placed();
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC7777' });
  clock.set('2027-01-01T04:00:00Z'); // recorded the morning after the due date
  assert.throws(() => recordPayment(db, id, { userId: admin.id, method: 'neft', reference: 'UTR1', expectedAmount: 1, paidOn: '2026-12-31' }), /amount due/);
  assert.throws(() => recordPayment(db, id, { userId: admin.id, method: 'neft', reference: 'UTR1', expectedAmount: order(id).total_paise, paidOn: '2027-01-05' }), /future/);
  const r = recordPayment(db, id, { userId: admin.id, method: 'neft', reference: 'UTR1', expectedAmount: order(id).total_paise, paidOn: '2026-12-31' });
  assert.equal(r.onTime, true);
  void shop;
});

test('#10 stale approve/reject submissions cannot reset a shop or brand', () => {
  const shop = makeRetailer(db, admin, { limit: 150000 });
  assert.throws(() => decideRetailer(db, admin.id, shop.retailer.id, { approve: true }), /already approved/);
  assert.equal(fresh(db, shop).retailer.credit_limit_paise, 150000_00);
  const brand = makeBrand(db, admin);
  assert.throws(() => decideBrand(db, admin.id, brand.brand.id, { approve: true }), /already live/);
});

test('#11 first-order free return follows the earliest live order, decided at return time', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 5);
  const a = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  addToCart(db, shop.retailer.id, p.id, 5);
  const b = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  cancelOrder(db, shop.retailer, shop.id, a);
  shipOrder(db, brand.brand, brand.id, b, { courier: 'DTDC', tracking: 'DTDC8888' });
  markDelivered(db, { by: 'system' }, b);
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(b);
  const r = requestReturn(db, shop.retailer, shop.id, b, { reason: 'Did not sell', [`qty_${item.id}`]: '2' });
  assert.ok(r.amount > 0);
  resolveReturn(db, admin.id, db.prepare('SELECT id FROM returns WHERE order_id = ?').get(b).id, { approve: true, note: 'Items received back' });
});

test('#13 intra-UT supplies are labelled UTGST', () => {
  assert.equal(sgstLabel('04'), 'UTGST'); // Chandigarh
  assert.equal(sgstLabel('38'), 'UTGST'); // Ladakh
  assert.equal(sgstLabel('07'), 'SGST'); // Delhi has a legislature
  assert.equal(sgstLabel('27'), 'SGST');
});

test('product review: pending return pauses overdue; rejection near the due date gives grace', () => {
  const { brand, shop, id } = placed();
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC1212' });
  markDelivered(db, { by: 'system' }, id);
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id);
  clock.set('2026-12-30T06:00:00Z'); // two days before the due date
  requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '5' });
  clock.set('2027-01-03T06:00:00Z'); // due date passed while the return is pending
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 0);
  assert.equal(runDailyJobs(db).overdue, 0);
  resolveReturn(db, admin.id, db.prepare('SELECT id FROM returns WHERE order_id = ?').get(id).id, { approve: false, note: 'Items were opened' });
  assert.ok(order(id).due_at > '2027-01-09');
  assert.equal(creditSummary(db, shop.retailer.id).overdue.length, 0);
});

test('product review: unaccepted orders auto-cancel after 48h; late dispatch lets the shop cancel', () => {
  const a = placed();
  clock.advanceDays(2.1);
  assert.equal(runDailyJobs(db).unacceptedCancelled, 1);
  assert.equal(order(a.id).status, 'cancelled');
  assert.equal(creditSummary(db, a.shop.retailer.id).outstanding, 0);

  const b = placed();
  acceptOrder(db, b.brand.brand, b.brand.id, b.id); // lead time 3 days
  assert.throws(() => cancelOrder(db, b.shop.retailer, b.shop.id, b.id), /has until/);
  clock.advanceDays(3 + RULES.shopCancelGraceDays + 1);
  cancelOrder(db, b.shop.retailer, b.shop.id, b.id);
  assert.equal(order(b.id).status, 'cancelled');
});
