import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock, addDays, endOfIstDay } from '../src/lib/dates.js';
import { RULES } from '../src/config.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, fresh } from './helpers.js';
import { addToCart, getCart, setCartQty } from '../src/services/cart.js';
import { checkout, acceptOrder, declineOrder, shipOrder, markDelivered, cancelOrder, recordPayment, reorder, nextInvoiceNo } from '../src/services/orders.js';
import { creditSummary } from '../src/services/credit.js';
import { requestReturn, resolveReturn, returnEligibility } from '../src/services/returns.js';
import { runDailyJobs, payoutsDue, markPayoutSent, receivables, setCreditLimit } from '../src/services/admin.js';
import { saveProduct } from '../src/services/catalog.js';
import { signupRetailer } from '../src/services/accounts.js';
import { AppError } from '../src/services/errors.js';

let db, admin;
const T0 = new Date('2026-11-01T05:00:00Z');
beforeEach(() => {
  clock.set(T0);
  db = freshDb();
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const stock = (id) => db.prepare('SELECT stock FROM products WHERE id = ?').get(id).stock;

function setup({ brandState = '08', shopState = '27', min = 3000, pack = 4, stockN = 100, limit } = {}) {
  const brand = makeBrand(db, admin, { state: brandState, min });
  const p = makeProduct(db, brand, { wholesale: 350, mrp: 799, gst: 5, pack, stock: stockN });
  const shop = makeRetailer(db, admin, { state: shopState, limit });
  return { brand, p, shop };
}

test('cart enforces case packs, stock and positive quantities', () => {
  const { p, shop } = setup({ pack: 4, stockN: 10 });
  assert.throws(() => addToCart(db, shop.retailer.id, p.id, 3), /packs of 4/);
  assert.throws(() => addToCart(db, shop.retailer.id, p.id, 0), /at least one pack/);
  assert.throws(() => addToCart(db, shop.retailer.id, p.id, 'abc'), /whole number/);
  for (const bad of ['1e3', '0x10', '4.0', '-4', ' 4abc']) assert.throws(() => addToCart(db, shop.retailer.id, p.id, bad), /whole number/, bad);
  addToCart(db, shop.retailer.id, p.id, 8);
  assert.throws(() => addToCart(db, shop.retailer.id, p.id, 4), /already have 8 in your cart; only 2 more/);
  assert.throws(() => setCartQty(db, shop.retailer.id, p.id, 12), /Only 10 units/);
  setCartQty(db, shop.retailer.id, p.id, 0);
  assert.equal(getCart(db, shop.retailer).groups.length, 0);
});

test('brand minimum blocks checkout; ready groups check out, others stay', () => {
  const { brand, p, shop } = setup({ min: 3000 });
  const brand2 = makeBrand(db, admin, { min: 5000 });
  const p2 = makeProduct(db, brand2, { wholesale: 100, mrp: 300, pack: 1 });
  addToCart(db, shop.retailer.id, p.id, 4); // 1400 < 3000
  assert.throws(() => checkout(db, shop.retailer.id, { terms: 'net60' }), /No brand in your cart is ready/);
  addToCart(db, shop.retailer.id, p.id, 8); // 12 * 350 = 4200 ≥ 3000
  addToCart(db, shop.retailer.id, p2.id, 10); // 1000 < 5000
  const res = checkout(db, shop.retailer.id, { terms: 'net60' });
  assert.equal(res.orderIds.length, 1);
  assert.equal(res.leftInCart, 1);
  const cart = getCart(db, shop.retailer);
  assert.equal(cart.groups.length, 1);
  assert.equal(cart.groups[0].brandId, brand2.brand.id);
  assert.equal(order(res.orderIds[0]).brand_id, brand.brand.id);
});

test('full Net 60 lifecycle: GST, invoice, due date, payout, on-time credit bump', () => {
  const { brand, p, shop } = setup({ brandState: '08', shopState: '27' });
  addToCart(db, shop.retailer.id, p.id, 20);
  const { orderIds } = checkout(db, shop.retailer.id, { terms: 'net60', note: 'Fragile' });
  let o = order(orderIds[0]);
  assert.equal(o.inter_state, 1);
  assert.equal(o.subtotal_paise, 7_000_00);
  assert.equal(o.igst_paise, 350_00);
  assert.equal(o.cgst_paise + o.sgst_paise, 0);
  assert.equal(o.total_paise, 7_350_00);
  assert.equal(o.payout_paise, 6_069_00);
  assert.equal(o.is_first_order, 1);
  assert.equal(o.payment_status, 'unpaid');
  assert.equal(stock(p.id), 80);

  // Credit is reserved at checkout
  assert.equal(creditSummary(db, shop.retailer.id).outstanding, 7_350_00);
  assert.equal(creditSummary(db, shop.retailer.id).available, RULES.creditDefaultGstPaise - 7_350_00);

  // Cannot pay before shipment
  assert.throws(() => recordPayment(db, o.id, { retailerId: shop.retailer.id }), /once the order has shipped/);

  acceptOrder(db, brand.brand, brand.id, o.id);
  clock.advanceDays(2);
  const { invoiceNo } = shipOrder(db, brand.brand, brand.id, o.id, { courier: 'Delhivery', tracking: 'DLV123456' });
  o = order(o.id);
  assert.ok(invoiceNo.length <= 16, invoiceNo);
  assert.match(invoiceNo, /^T[0-9A-Z]+\/2627\/00001$/);
  assert.equal(o.due_at, endOfIstDay(clock.now(), 60).toISOString());

  clock.advanceDays(3);
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, o.id);
  assert.equal(order(o.id).payout_status, 'eligible');

  clock.advanceDays(30);
  const pay = recordPayment(db, o.id, { retailerId: shop.retailer.id });
  assert.equal(pay.amount, 7_350_00);
  assert.equal(pay.onTime, true);
  assert.equal(fresh(db, shop).retailer.credit_limit_paise, 27_500_00);
  assert.throws(() => recordPayment(db, o.id, { retailerId: shop.retailer.id }), /already paid/);

  const due = payoutsDue(db);
  assert.equal(due.length, 1);
  assert.equal(due[0].amount, 6_069_00);
  markPayoutSent(db, admin.id, brand.brand.id, 'UTR12345');
  assert.equal(order(o.id).payout_status, 'paid');
  assert.throws(() => markPayoutSent(db, admin.id, brand.brand.id, 'UTR12345'), /No payouts are due/);
});

test('intra-state orders use CGST + SGST', () => {
  const { p, shop } = setup({ brandState: '27', shopState: '27' });
  addToCart(db, shop.retailer.id, p.id, 20);
  const o = order(checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0]);
  assert.equal(o.inter_state, 0);
  assert.equal(o.cgst_paise, 175_00);
  assert.equal(o.sgst_paise, 175_00);
  assert.equal(o.igst_paise, 0);
  assert.equal(o.payment_status, 'paid');
});

test('Net 60 is blocked without verification, over the limit, or when overdue', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, pack: 1, stock: 1000 });
  const pending = makeRetailer(db, admin, { approve: false });
  addToCart(db, pending.retailer.id, p.id, 10); // ₹10,500 > ₹10,000 provisional limit
  assert.throws(() => checkout(db, pending.retailer.id, { terms: 'net60' }), /Until your shop is verified you can order up to/);
  // Pay now works while pending
  assert.equal(checkout(db, pending.retailer.id, { terms: 'upfront' }).orderIds.length, 1);

  const shop = makeRetailer(db, admin, { limit: 10000 });
  addToCart(db, shop.retailer.id, p.id, 10); // ₹10,000 + 5% GST > ₹10,000 limit
  assert.throws(() => checkout(db, shop.retailer.id, { terms: 'net60' }), /more than your available Net 60 credit/);
  setCartQty(db, shop.retailer.id, p.id, 5);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC1234' });
  clock.advanceDays(61);
  addToCart(db, shop.retailer.id, p.id, 1);
  assert.throws(() => checkout(db, shop.retailer.id, { terms: 'net60' }), /overdue/);
  // Late payment clears it but does not raise the limit
  const res = recordPayment(db, id, { retailerId: shop.retailer.id });
  assert.equal(res.onTime, false);
  assert.equal(fresh(db, shop).retailer.credit_limit_paise, 10000_00);
  assert.equal(checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds.length, 1);
});

test('decline and cancel restore stock and release credit / refund', () => {
  const { brand, p, shop } = setup();
  addToCart(db, shop.retailer.id, p.id, 12);
  const a = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  assert.equal(stock(p.id), 88);
  assert.throws(() => declineOrder(db, brand.brand, brand.id, a, 'no'), /why you are declining/);
  declineOrder(db, brand.brand, brand.id, a, 'Out of stock until December');
  assert.equal(stock(p.id), 100);
  assert.equal(order(a).payment_status, 'void');
  assert.equal(order(a).payout_status, 'void');
  assert.equal(creditSummary(db, shop.retailer.id).outstanding, 0);

  addToCart(db, shop.retailer.id, p.id, 12);
  const b = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  cancelOrder(db, shop.retailer, shop.id, b);
  assert.equal(order(b).payment_status, 'refunded');
  assert.equal(order(b).refunded_paise, order(b).total_paise);
  assert.equal(stock(p.id), 100);

  addToCart(db, shop.retailer.id, p.id, 12);
  const c = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  acceptOrder(db, brand.brand, brand.id, c);
  assert.throws(() => cancelOrder(db, shop.retailer, shop.id, c), /has until .* to dispatch/);
  shipOrder(db, brand.brand, brand.id, c, { courier: 'DTDC', tracking: 'DTDC5555' });
  assert.throws(() => declineOrder(db, brand.brand, brand.id, c, 'Changed my mind'), /can no longer be declined/);
});

test('ownership: a brand cannot act on another brand’s order, a shop on another shop’s', () => {
  const { brand, p, shop } = setup();
  const other = makeBrand(db, admin);
  const otherShop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 12);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  assert.throws(() => acceptOrder(db, other.brand, other.id, id), (e) => e instanceof AppError && e.status === 404);
  assert.throws(() => shipOrder(db, other.brand, other.id, id, { courier: 'X Post', tracking: 'ABCD1234' }), /not found/);
  assert.throws(() => cancelOrder(db, otherShop.retailer, otherShop.id, id), /not found/);
  assert.throws(() => saveProduct(db, other.brand, other.id, { name: 'Hijack', sku: 'H1', hsn: '6304', gst_rate: '5', wholesale: '1', mrp: '9', case_pack: '1', stock: '1', category: 'textiles' }, p.id), /not found/);
  acceptOrder(db, brand.brand, brand.id, id);
});

test('concurrent stock: second checkout fails cleanly when stock ran out', () => {
  const { p, shop } = setup({ stockN: 12, min: 1000 });
  const shop2 = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 12);
  addToCart(db, shop2.retailer.id, p.id, 12);
  checkout(db, shop.retailer.id, { terms: 'net60' });
  assert.throws(() => checkout(db, shop2.retailer.id, { terms: 'net60' }), /No brand in your cart is ready/);
  assert.equal(stock(p.id), 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
});

test('free return on first order: credit note, window, single request, brand payout unchanged', () => {
  const { brand, p, shop } = setup();
  addToCart(db, shop.retailer.id, p.id, 20);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC0001' });
  const item = db.prepare('SELECT * FROM order_items WHERE order_id = ?').get(id);
  assert.throws(() => requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '4' }), /once the order is delivered/);
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
  assert.throws(() => requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '21' }), /between 0 and 20/);
  assert.throws(() => requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '0' }), /at least one item/);
  const r = requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '4' });
  assert.equal(r.amount, 1_470_00); // 4/20 of ₹7,350
  assert.throws(() => requestReturn(db, shop.retailer, shop.id, id, { reason: 'Again please', [`qty_${item.id}`]: '2' }), /already exists/);
  const ret = db.prepare('SELECT * FROM returns WHERE order_id = ?').get(id);
  resolveReturn(db, admin.id, ret.id, { approve: true, note: 'Items received back' });
  const o = order(id);
  assert.equal(o.credited_paise, 1_470_00);
  assert.equal(o.payout_paise, 6_069_00);
  assert.equal(creditSummary(db, shop.retailer.id).outstanding, 5_880_00);
  assert.equal(recordPayment(db, id, { retailerId: shop.retailer.id }).amount, 5_880_00);
  assert.throws(() => resolveReturn(db, admin.id, ret.id, { approve: false }), /already approved/);
});

test('return window closes after 60 days and second orders have no free return', () => {
  const { brand, p, shop } = setup();
  addToCart(db, shop.retailer.id, p.id, 12);
  const first = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, first, { courier: 'DTDC', tracking: 'DTDC0002' });
  markDelivered(db, { by: 'system' }, first);
  clock.advanceDays(61);
  const o = order(first);
  o.ret = null;
  assert.equal(returnEligibility(o).ok, false);
  addToCart(db, shop.retailer.id, p.id, 12);
  const second = order(checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0]);
  assert.equal(second.is_first_order, 0);
});

test('a full return on an unpaid order settles it automatically', () => {
  const { brand, p, shop } = setup();
  addToCart(db, shop.retailer.id, p.id, 12);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC0003' });
  markDelivered(db, { by: 'system' }, id);
  const item = db.prepare('SELECT * FROM order_items WHERE order_id = ?').get(id);
  requestReturn(db, shop.retailer, shop.id, id, { reason: 'Nothing sold', [`qty_${item.id}`]: '12' });
  resolveReturn(db, admin.id, db.prepare('SELECT id FROM returns WHERE order_id = ?').get(id).id, { approve: true, note: 'Items received back' });
  const o = order(id);
  assert.equal(o.payment_status, 'paid');
  assert.equal(o.credited_paise, o.total_paise);
  assert.equal(creditSummary(db, shop.retailer.id).outstanding, 0);
});

test('Thokly Direct: referral link signup gives 0% commission with that brand only', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1 });
  const other = makeBrand(db, admin, { min: 1000 });
  const p2 = makeProduct(db, other, { pack: 1 });
  const code = db.prepare('SELECT referral_code FROM brands WHERE id = ?').get(brand.brand.id).referral_code;
  const shop = makeRetailer(db, admin, { referralCode: code });
  assert.equal(shop.retailer.referred_by_brand_id, brand.brand.id);
  addToCart(db, shop.retailer.id, p.id, 10);
  addToCart(db, shop.retailer.id, p2.id, 10);
  const ids = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds.map(order);
  const direct = ids.find((o) => o.brand_id === brand.brand.id);
  const normal = ids.find((o) => o.brand_id === other.brand.id);
  assert.equal(direct.is_direct, 1);
  assert.equal(direct.commission_bp, RULES.directNet60CommissionBp); // Net 60 credit still costs Thokly money
  assert.equal(normal.is_direct, 0);
  assert.equal(normal.commission_bp, RULES.commissionBp);
  addToCart(db, shop.retailer.id, p.id, 10);
  const upfront = order(checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0]);
  assert.equal(upfront.commission_paise, 0); // Direct + Pay now = 0%
});

test('invoice numbers: per brand, sequential, reset each financial year, ≤16 chars', () => {
  const brand = makeBrand(db, admin);
  clock.set('2027-03-31T10:00:00Z');
  assert.match(nextInvoiceNo(db, brand.brand.id), /\/2627\/00001$/);
  assert.match(nextInvoiceNo(db, brand.brand.id), /\/2627\/00002$/);
  clock.set('2027-04-01T10:00:00Z');
  assert.match(nextInvoiceNo(db, brand.brand.id), /\/2728\/00001$/);
  db.prepare('UPDATE brands SET id = 123456 WHERE id = ?').run(brand.brand.id);
  const big = nextInvoiceNo(db, 123456);
  assert.ok(big.length <= 16, big);
});

test('daily jobs: reminders, overdue notices and auto-delivery are idempotent', () => {
  const { brand, p, shop } = setup();
  addToCart(db, shop.retailer.id, p.id, 12);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC0004' });
  clock.advanceDays(RULES.autoDeliverDays + 1);
  assert.deepEqual(runDailyJobs(db), { reminders: 0, overdue: 0, dunning: 0, autoDelivered: 1, unpaidCancelled: 0, unacceptedCancelled: 0, holdsCancelled: 0, nudges: 0, commissionInvoices: 0 }); // no "has it arrived?" for a parcel being auto-confirmed
  assert.equal(order(id).status, 'delivered');
  clock.advanceDays(60 - RULES.autoDeliverDays - 1 - 3); // 3 days before due
  assert.equal(runDailyJobs(db).reminders, 1);
  assert.equal(runDailyJobs(db).reminders, 0);
  clock.advanceDays(2); // the day before the due date
  assert.equal(runDailyJobs(db).dunning, 1);
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(shop.id).body, /due tomorrow/);
  clock.advanceDays(3);
  assert.equal(runDailyJobs(db).overdue, 1);
  assert.equal(runDailyJobs(db).overdue, 0);
  const rec = receivables(db);
  assert.equal(rec.rows[0].bucket, 'd1_30');
  // Follow-ups at 3, 7, 15 and 30 days late, once each; at 30 days ops is told to call.
  const sent = [];
  for (let d = 0; d < 30; d++) {
    clock.advanceDays(1);
    sent.push(runDailyJobs(db).dunning);
  }
  assert.equal(sent.reduce((a, b) => a + b, 0), 4);
  assert.match(db.prepare("SELECT body FROM notifications WHERE body LIKE 'Call %' ORDER BY id DESC").get().body, /days overdue/);
});

test('reorder adds items back respecting current pack size and stock', () => {
  const { brand, p, shop } = setup({ pack: 4, stockN: 40 });
  addToCart(db, shop.retailer.id, p.id, 12);
  const id = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  db.prepare('UPDATE products SET case_pack = 5, stock = 10 WHERE id = ?').run(p.id);
  const res = reorder(db, shop.retailer, id);
  assert.equal(res.added.length, 1);
  assert.equal(db.prepare('SELECT qty FROM cart_items WHERE retailer_id = ?').get(shop.retailer.id).qty, 10);
  db.prepare('UPDATE products SET active = 0 WHERE id = ?').run(p.id);
  db.prepare('DELETE FROM cart_items').run();
  assert.equal(reorder(db, shop.retailer, id).skipped.length, 1);
  void brand;
});

test('product validation: MRP must exceed landed cost; SKU unique per brand', () => {
  const brand = makeBrand(db, admin);
  assert.throws(() => makeProduct(db, brand, { wholesale: 700, mrp: 735, gst: 5 }), /below MRP/);
  makeProduct(db, brand, { sku: 'DUP-1' });
  assert.throws(() => makeProduct(db, brand, { sku: 'DUP-1' }), /already have a product with SKU/);
  assert.throws(() => makeProduct(db, brand, { gst: 12 }), /GST rate must be/);
  assert.throws(() => makeProduct(db, brand, { hsn: '12345' }), /HSN/);
});

test('signup validation: GSTIN checksum, duplicate GSTIN, Udyam fallback needs state', () => {
  const base = { name: 'A', email: 'x1@t.in', phone: '9876543210', password: 'longpassword', shop_name: 'S', shop_type: 'Gift shop', city: 'Pune', pincode: '411001', address: '1 Long Street Road' };
  assert.throws(() => signupRetailer(db, { ...base, gstin: '27ABCDE1234F1Z9' }), /checksum/);
  assert.throws(() => signupRetailer(db, { ...base, gstin: '', udyam: 'UDYAM-MH-26-0123456', state_code: '' }), /pick your state/);
  assert.throws(() => signupRetailer(db, { ...base, phone: '12345' }), /mobile/);
  signupRetailer(db, { ...base, gstin: '', udyam: 'UDYAM-MH-26-0123456', state_code: '27' });
  assert.throws(() => signupRetailer(db, { ...base, email: 'X1@T.IN', gstin: '', udyam: 'UDYAM-MH-26-0999999', state_code: '27' }), /already exists/);
  assert.throws(() => signupRetailer(db, { ...base, email: 'other@t.in', gstin: '', udyam: 'udyam-mh-26-0123456', state_code: '27' }), /Udyam number is already registered/);
});

test('admin credit limit bounds', () => {
  const shop = makeRetailer(db, admin);
  assert.throws(() => setCreditLimit(db, admin.id, shop.retailer.id, '-5'), /between/);
  assert.throws(() => setCreditLimit(db, admin.id, shop.retailer.id, '99999999'), /between/);
  setCreditLimit(db, admin.id, shop.retailer.id, '75000');
  assert.equal(fresh(db, shop).retailer.credit_limit_paise, 75000_00);
});
