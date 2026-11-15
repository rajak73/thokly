// Regressions for the round-5 reviews (part-fulfilment, bank file, statement ranges, bundles, bad dates, UX).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { clock, istDateInput } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder, adjustOrder, markDelivered, acceptOrder, prepareInvoice } from '../src/services/orders.js';
import { createClaim } from '../src/services/claims.js';
import { payoutsBankCsv } from '../src/services/reports.js';
import { recordShopPayment, statement, statementRange } from '../src/services/collections.js';
import { updateRefundAccount } from '../src/services/accounts.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-10-05T05:00:00Z');
  config.simulatePayments = false;
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => {
  clock.set(null);
  config.simulatePayments = true;
});
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

function setup(terms = 'upfront') {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { limit: 100000 });
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms }).orderIds[0];
  return { brand, shop, id };
}

test('an unpaid or payment-reported Pay-now order cannot be part-fulfilled', () => {
  const { brand, shop, id } = setup('upfront');
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id);
  assert.throws(() => adjustOrder(db, brand.brand, brand.id, id, { [`qty_${item.id}`]: '4', reason: 'Only 4 left' }), /awaiting the shop's payment|not found/i);
  createClaim(db, shop.retailer, shop.id, id, { amount: '10500', method: 'upi', reference: '431100001111', paid_on: istDateInput(clock.now()) });
  assert.throws(() => adjustOrder(db, brand.brand, brand.id, id, { [`qty_${item.id}`]: '4', reason: 'Only 4 left' }), /awaiting the shop's payment|being checked|not found/i);
});

test('the bank transfer file refuses a repeated brand or order', () => {
  const { brand, id } = setup('net60');
  assert.throws(() => payoutsBankCsv(db, `${brand.brand.id}:${id}-${id}:1`), /repeats a brand or an order/);
  assert.throws(() => payoutsBankCsv(db, `${brand.brand.id}:${id}:1,${brand.brand.id}:${id}:1`), /repeats a brand or an order/);
});

test('a past statement range closes on its own balance, and bad dates or months are ignored, not crashes', () => {
  const { brand, shop, id } = setup('net60');
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC9501' });
  clock.set('2026-11-10T05:00:00Z');
  recordShopPayment(db, { retailerId: shop.retailer.id, amount: order(id).total_paise, method: 'neft', reference: 'UTR95010001' });
  const oct = statementRange(statement(db, shop.retailer.id), '2026-10-01', '2026-10-31');
  assert.equal(oct.closing, order(id).total_paise); // owed at the end of October, though paid since
  assert.equal(statementRange(statement(db, shop.retailer.id), '2026-13-01', '').from, '');
  const cs = client(app);
  cs.login(shop.email);
  assert.equal(cs.get('/account/statement?from=2026-13-01').status, 200);
  assert.equal(cs.get('/invoices/print?month=2026-13').status, 200);
  assert.match(cs.get('/account/statement?from=2026-10-01&to=2026-10-31').body, /Balance on/);
});

test('the monthly bundle uses the register month rule (dated earlier, dispatched this month, included)', () => {
  const { brand, shop, id } = setup('net60');
  clock.set('2026-10-31T12:00:00Z');
  acceptOrder(db, brand.brand, brand.id, id);
  const { invoiceNo } = prepareInvoice(db, brand.brand, brand.id, id);
  clock.set('2026-11-02T05:00:00Z');
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC9502' });
  const cs = client(app);
  cs.login(shop.email);
  assert.match(cs.get('/invoices/print?month=2026-11').body, new RegExp(invoiceNo.replace(/\//g, '\\/')));
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
});

test('after a payment report the shop sees "being confirmed", with the pay details tucked away', () => {
  const { shop, id } = setup('upfront');
  createClaim(db, shop.retailer, shop.id, id, { amount: '10500', method: 'upi', reference: '431100002222', paid_on: istDateInput(clock.now()) });
  const cs = client(app);
  cs.login(shop.email);
  const page = cs.get(`/orders/${id}`).body;
  assert.match(page, /we(?:'|&#39;)re confirming it with our bank/);
  assert.match(page, /Show payment details again/);
  assert.doesNotMatch(page, /Awaiting your payment/);
});

test('changing the refund UPI keeps the saved bank account; a new number must be typed twice', () => {
  const shop = makeRetailer(db, admin);
  updateRefundAccount(db, shop.retailer, shop.id, { refund_account_name: 'Asha Rao', refund_account_no: '123456789012', refund_account_confirm: '123456789012', refund_ifsc: 'HDFC0001234' });
  updateRefundAccount(db, shop.retailer, shop.id, { refund_upi: 'asha@okhdfcbank', refund_account_name: 'Asha Rao', refund_account_no: '', refund_ifsc: 'HDFC0001234' });
  assert.equal(db.prepare('SELECT refund_account_no FROM retailers WHERE id = ?').get(shop.retailer.id).refund_account_no, '123456789012');
  assert.throws(() => updateRefundAccount(db, shop.retailer, shop.id, { refund_account_name: 'Asha Rao', refund_account_no: '999988887777', refund_account_confirm: '999988887770', refund_ifsc: 'HDFC0001234' }), /do not match/);
  updateRefundAccount(db, shop.retailer, shop.id, { refund_upi: 'asha@okhdfcbank', remove_bank: '1' });
  assert.equal(db.prepare('SELECT refund_account_no FROM retailers WHERE id = ?').get(shop.retailer.id).refund_account_no, null);
});

test('a rejected brand is told why', () => {
  const brand = makeBrand(db, admin, { approve: false });
  const ca = client(app);
  ca.login(admin.email);
  ca.post(`/admin/brands/${brand.brand.id}/reject`, { reason: 'GSTIN belongs to a different business name' }, { csrfFrom: '/admin/kyc' });
  const cb = client(app);
  cb.login(brand.email);
  assert.match(cb.get('/brand').body, /GSTIN belongs to a different business name/);
});
