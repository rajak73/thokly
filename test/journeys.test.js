// Product review round 3: delivery problems, reships, composition switch-back, KYC reasons.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder } from '../src/services/orders.js';
import { reportIssue, resolveIssue } from '../src/services/issues.js';
import { payoutsDue } from '../src/services/admin.js';
import { updateBrandProfile } from '../src/services/accounts.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-02T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const dueIds = () => payoutsDue(db).flatMap((g) => g.orders.map((o) => o.id));

function shipped() {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC6001' });
  return { brand, shop, id };
}

test('"Received, but something\'s wrong" confirms delivery and opens the problem form', () => {
  const { shop, id } = shipped();
  const c = client(app);
  c.login(shop.email);
  const page = c.get(`/orders/${id}`).body;
  assert.match(page, /Received, all good/);
  assert.match(page, /name="problem" value="1"/);
  const r = c.post(`/orders/${id}/delivered`, { problem: '1' }, { csrfFrom: `/orders/${id}` });
  assert.equal(r.status, 303);
  assert.match(r.headers.Location, new RegExp(`/orders/${id}#problem$`));
  assert.equal(order(id).status, 'delivered');
});

test('a reship keeps the brand payout on hold until the replacement has a tracking number', () => {
  const { brand, shop, id } = shipped();
  const c = client(app);
  c.login(shop.email);
  c.post(`/orders/${id}/delivered`, {}, { csrfFrom: `/orders/${id}` });
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id);
  reportIssue(db, shop.retailer, shop.id, id, { kind: 'damaged', note: '3 covers torn', [`qty_${item.id}`]: '3' });
  resolveIssue(db, admin.id, db.prepare('SELECT id FROM order_issues WHERE order_id = ?').get(id).id, { action: 'reship', note: 'Brand will send 3 new covers' });
  clock.advanceDays(4);
  assert.equal(order(id).payout_hold, 1);
  assert.ok(!dueIds().includes(id));
  const cb = client(app);
  cb.login(brand.email);
  assert.match(cb.get(`/brand/orders/${id}`).body, /Replacement sent/);
  cb.post(`/brand/orders/${id}/reship`, { courier: 'Delhivery', tracking: 'DLV123456' }, { csrfFrom: `/brand/orders/${id}` });
  assert.equal(order(id).payout_hold, 0);
  assert.ok(dueIds().includes(id));
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(shop.id).body, /Delhivery, tracking DLV123456/);
});

test('switching a brand back from composition restores GST rates and hides products that never had one', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const profile = (scheme) => ({ tagline: '', story: '', category: 'textiles', city: 'Jaipur', min_order: '1000', lead_time_days: '3', gst_scheme: scheme });
  const p = makeProduct(db, brand, { gst: 5, pack: 1, stock: 10 });
  updateBrandProfile(db, brand.brand.id, brand.id, profile('composition'));
  assert.equal(db.prepare('SELECT gst_rate_bp FROM products WHERE id = ?').get(p.id).gst_rate_bp, 0);
  const fresh = db.prepare('SELECT * FROM brands WHERE id = ?').get(brand.brand.id);
  const added = makeProduct(db, { ...brand, brand: fresh }, { gst: 0, pack: 1, stock: 10 });
  updateBrandProfile(db, brand.brand.id, brand.id, profile('regular'));
  assert.deepEqual({ ...db.prepare('SELECT gst_rate_bp, active FROM products WHERE id = ?').get(p.id) }, { gst_rate_bp: 500, active: 1 });
  assert.deepEqual({ ...db.prepare('SELECT gst_rate_bp, active FROM products WHERE id = ?').get(added.id) }, { gst_rate_bp: 0, active: 0 });
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(brand.id).body, /hidden until you check the rate/);
});

test('a rejected shop sees why', () => {
  const shop = makeRetailer(db, admin, { approve: false });
  const ca = client(app);
  ca.login(admin.email);
  ca.post(`/admin/retailers/${shop.retailer.id}/reject`, { reason: 'Address does not match the GST registration' }, { csrfFrom: '/admin/kyc' });
  const c = client(app);
  c.login(shop.email);
  assert.match(c.get('/shop').body, /Address does not match the GST registration/);
});

test('brand tools: shops list, catalogue export that imports back unchanged, and a bank file for payouts', async () => {
  const { productsCsv, payoutsBankCsv } = await import('../src/services/reports.js');
  const { importProducts } = await import('../src/services/catalog.js');
  const { csvObjects } = await import('../src/lib/csvparse.js');
  const { brand, shop, id } = shipped();
  const cb = client(app);
  cb.login(brand.email);
  assert.match(cb.get('/brand/shops').body, new RegExp(shop.retailer.shop_name));
  const csv = productsCsv(db, brand.brand.id);
  const parsed = csvObjects(csv.replace(/^﻿/, ''));
  const before = db.prepare('SELECT name, sku, gst_rate_bp, wholesale_paise, mrp_paise, case_pack, active FROM products WHERE brand_id = ?').all(brand.brand.id).map((r) => ({ ...r }));
  const res = importProducts(db, brand.brand, brand.id, parsed.records, { overwriteStock: true });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.updated, before.length);
  assert.deepEqual(db.prepare('SELECT name, sku, gst_rate_bp, wholesale_paise, mrp_paise, case_pack, active FROM products WHERE brand_id = ?').all(brand.brand.id).map((r) => ({ ...r })), before);
  // Bank file: the delivered order, after the 72-hour window, for a verified account.
  const c = client(app);
  c.login(shop.email);
  c.post(`/orders/${id}/delivered`, {}, { csrfFrom: `/orders/${id}` });
  clock.advanceDays(3.1);
  const ca = client(app);
  ca.login(admin.email);
  const link = /href="(\/admin\/payouts-bank\.csv\?batch=[^"]+)"/.exec(ca.get('/admin/payouts').body)[1].replace(/&amp;/g, '&');
  const file = ca.get(link);
  assert.equal(file.status, 200);
  const bank = csvObjects(file.body.replace(/^\uFEFF/, ''));
  // A stale batch (amount changed) is refused instead of paying something the page did not show.
  assert.throws(() => payoutsBankCsv(db, `${brand.brand.id}:${id}:1`), /changed since you opened/);
  assert.equal(bank.records.length, 1);
  assert.equal(bank.records[0].data.amount, String(order(id).payout_paise / 100));
  assert.match(bank.records[0].data.orders, new RegExp(`#${id}`));
});

test('signing up stores the terms version and time; the first Net 60 order records the credit terms', () => {
  const { shop } = shipped();
  const u = db.prepare('SELECT terms_version, terms_accepted_at FROM users WHERE id = ?').get(shop.id);
  assert.ok(u.terms_version && u.terms_accepted_at);
  const r = db.prepare('SELECT credit_terms_version, credit_terms_accepted_at FROM retailers WHERE id = ?').get(shop.retailer.id);
  assert.ok(r.credit_terms_version && r.credit_terms_accepted_at);
});

test('a free return is credited only once the goods are back: book pickup, then receive (full or part credit)', async () => {
  const { requestReturn, resolveReturn, arrangePickup } = await import('../src/services/returns.js');
  const { markDelivered } = await import('../src/services/orders.js');
  const { brand, shop, id } = shipped();
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id);
  requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '4' }); // ₹4,200
  const rid = db.prepare('SELECT id FROM returns WHERE order_id = ?').get(id).id;
  assert.throws(() => resolveReturn(db, admin.id, rid, { approve: true }), /Book the pickup first/);
  arrangePickup(db, admin.id, rid, { courier: 'Delhivery', awb: 'DLV-RET-001' });
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(shop.id).body, /Pickup booked.*DLV-RET-001/);
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(brand.id).body, /coming back to your pickup address/);
  assert.equal(order(id).credited_paise, 0);
  assert.throws(() => resolveReturn(db, admin.id, rid, { approve: true, amount: '5000' }), /Credit must be between/);
  resolveReturn(db, admin.id, rid, { approve: true, amount: '3150', note: 'One cover arrived torn' }); // 3 of 4 resaleable
  assert.equal(order(id).credited_paise, 3_150_00);
  assert.equal(db.prepare('SELECT credited_paise FROM returns WHERE id = ?').get(rid).credited_paise, 3_150_00);
});

test('deadline nudges go out once each: accept reminders, late dispatch, shop may cancel, has it arrived', async () => {
  const { runDailyJobs } = await import('../src/services/admin.js');
  const { acceptOrder } = await import('../src/services/orders.js');
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  const notes = (u) => db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id').all(u).map((n) => n.body).join('\n');
  addToCart(db, shop.retailer.id, p.id, 10);
  const a = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  clock.advanceDays(1.05);
  runDailyJobs(db);
  runDailyJobs(db);
  assert.equal((notes(brand.id).match(/is waiting for you/g) || []).length, 1);
  clock.set(new Date(clock.now().getTime() + 17 * 3600_000).toISOString()); // ~42 hours after the order
  runDailyJobs(db);
  assert.match(notes(brand.id), /Only \d+ hours left to accept/);
  acceptOrder(db, brand.brand, brand.id, a);
  clock.advanceDays(6); // past the 3-day dispatch promise and the 2-day grace
  runDailyJobs(db);
  assert.match(notes(brand.id), new RegExp(`Order #${a} is late`));
  assert.match(notes(shop.id), new RegExp(`Order #${a} has not shipped yet`));
  shipOrder(db, brand.brand, brand.id, a, { courier: 'DTDC', tracking: 'DTDC7001' });
  clock.advanceDays(4.1);
  runDailyJobs(db);
  runDailyJobs(db);
  assert.equal((notes(shop.id).match(/Has order #\d+ arrived\?/g) || []).length, 1);
});

test('shops add where refunds go; ops sees it on the refunds page and is told about every change', async () => {
  const { updateRefundAccount } = await import('../src/services/accounts.js');
  const { shop } = shipped();
  assert.throws(() => updateRefundAccount(db, shop.retailer, shop.id, { refund_upi: 'not a upi' }), /UPI ID/);
  assert.throws(() => updateRefundAccount(db, shop.retailer, shop.id, { refund_account_no: '1234', refund_account_confirm: '1234', refund_account_name: 'Asha', refund_ifsc: 'HDFC0001234' }), /9–18 digits/);
  const c = client(app);
  c.login(shop.email);
  c.post('/account/refund-account', { refund_upi: 'ashagifts@okhdfcbank' }, { csrfFrom: '/account' });
  assert.equal(db.prepare('SELECT refund_upi FROM retailers WHERE id = ?').get(shop.retailer.id).refund_upi, 'ashagifts@okhdfcbank');
  assert.match(db.prepare("SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC").get(admin.id).body, /changed where refunds go \(UPI ashagifts@okhdfcbank\)/);
  assert.match(c.get('/account').body, /ashagifts@okhdfcbank/);
});

test('a shop edits its address: new orders use it, issued invoices keep the old one, ops is told', () => {
  const { shop, id } = shipped();
  const c = client(app);
  c.login(shop.email);
  c.post('/account/profile', { owner_name: 'Asha Rao', address: 'Shop 9, FC Road, Shivajinagar', city: 'Pune', pincode: '411005' }, { csrfFrom: '/account' });
  assert.deepEqual({ ...db.prepare('SELECT address, pincode FROM retailers WHERE id = ?').get(shop.retailer.id) }, { address: 'Shop 9, FC Road, Shivajinagar', pincode: '411005' });
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(admin.id).body, /changed its address to: Shop 9, FC Road/);
  assert.doesNotMatch(c.get(`/invoices/${id}`).body, /FC Road/); // frozen at dispatch
});

test('CA pack: monthly invoice bundle, printable credit notes, statement for a date range', async () => {
  const { requestReturn, resolveReturn, arrangePickup } = await import('../src/services/returns.js');
  const { markDelivered } = await import('../src/services/orders.js');
  const { brand, shop, id } = shipped();
  const o = order(id);
  const month = new Date(new Date(o.invoiced_at || o.shipped_at).getTime() + 330 * 60_000).toISOString().slice(0, 7);
  const cs = client(app);
  cs.login(shop.email);
  const bundle = cs.get(`/invoices/print?month=${month}`).body;
  assert.match(bundle, new RegExp(o.invoice_no.replace(/\//g, '\\/')));
  assert.match(bundle, /class="bundle"/);
  const cb = client(app);
  cb.login(brand.email);
  assert.match(cb.get(`/invoices/print?month=${month}`).body, new RegExp(o.invoice_no.replace(/\//g, '\\/')));
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id);
  requestReturn(db, shop.retailer, shop.id, id, { reason: 'Did not sell', [`qty_${item.id}`]: '2' });
  const rid = db.prepare('SELECT id FROM returns WHERE order_id = ?').get(id).id;
  arrangePickup(db, admin.id, rid, { courier: 'DTDC', awb: 'RET123456' });
  resolveReturn(db, admin.id, rid, { approve: true });
  const cn = cs.get(`/credit-notes/R${rid}`);
  assert.equal(cn.status, 200);
  assert.match(cn.body, new RegExp(`CN-R${rid}`));
  assert.match(cn.body, /commercial credit by Thokly/);
  assert.match(cs.get(`/orders/${id}`).body, new RegExp(`href="/credit-notes/R${rid}"`));
  const other = makeRetailer(db, admin);
  const co = client(app);
  co.login(other.email);
  assert.equal(co.get(`/credit-notes/R${rid}`).status, 404);
  assert.equal(cb.get(`/credit-notes/R${rid}`).status, 403);
  // Statement range: everything before the range becomes the opening balance.
  clock.advanceDays(2);
  const tomorrow = new Date(clock.now().getTime() + 86400_000 + 330 * 60_000).toISOString().slice(0, 10);
  const st = cs.get(`/account/statement?from=${tomorrow}`).body;
  assert.match(st, /Opening balance on/);
  assert.match(cs.get(`/account/statement?format=csv&from=${tomorrow}`).body, /Opening balance/);
});

test('problem reports carry up to 3 photos, visible only to the shop, the brand on the order, and ops', async () => {
  const { markDelivered } = await import('../src/services/orders.js');
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  const { brand, shop, id } = shipped();
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id);
  const cs = client(app);
  cs.login(shop.email);
  const token = cs.csrf(`/orders/${id}`);
  const part = (name, value) => `--Q\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const body = Buffer.concat([
    Buffer.from(part('_csrf', token) + part('kind', 'damaged') + part('note', '2 covers torn at the seam') + part(`qty_${item.id}`, '2')),
    Buffer.from('--Q\r\nContent-Disposition: form-data; name="photos"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n'), PNG, Buffer.from('\r\n'),
    Buffer.from('--Q\r\nContent-Disposition: form-data; name="photos"; filename="b.png"\r\nContent-Type: image/png\r\n\r\n'), PNG, Buffer.from('\r\n--Q--\r\n'),
  ]);
  const cookie = Object.entries(cs.jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
  const res = app({ method: 'POST', url: `/orders/${id}/problem`, headers: { host: 'localhost:3000', cookie, 'content-type': 'multipart/form-data; boundary=Q', origin: 'http://localhost:3000' }, body, ip: '1.1.1.1' });
  assert.equal(res.status, 303, res.body);
  const issue = db.prepare('SELECT id, photos_json FROM order_issues WHERE order_id = ?').get(id);
  assert.equal(JSON.parse(issue.photos_json).length, 2);
  assert.match(cs.get(`/orders/${id}`).body, new RegExp(`/issue-photos/${issue.id}/1`));
  assert.equal(cs.get(`/issue-photos/${issue.id}/0`).headers['Content-Type'], 'image/png');
  const cb = client(app);
  cb.login(brand.email);
  assert.equal(cb.get(`/issue-photos/${issue.id}/0`).status, 200);
  const other = makeRetailer(db, admin);
  const co = client(app);
  co.login(other.email);
  assert.equal(co.get(`/issue-photos/${issue.id}/0`).status, 404);
  assert.equal(client(app).get(`/uploads/${JSON.parse(issue.photos_json)[0]}`).status, 404); // not on the public route
});

test('part-fulfilment: the brand sends less, the order is re-priced, stock returns and a Pay-now overpayment is refunded', async () => {
  const { adjustOrder } = await import('../src/services/orders.js');
  const brand = makeBrand(db, admin, { min: 1000 });
  const p1 = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 20 });
  const p2 = makeProduct(db, brand, { wholesale: 500, mrp: 1200, gst: 18, pack: 1, stock: 20 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p1.id, 10);
  addToCart(db, shop.retailer.id, p2.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0]; // simulated payment: paid
  const before = order(id);
  const [i1, i2] = db.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY id').all(id).map((r) => r.id);
  assert.throws(() => adjustOrder(db, brand.brand, brand.id, id, { [`qty_${i1}`]: '0', [`qty_${i2}`]: '0', reason: 'Nothing left' }), /at least one item/);
  const res = adjustOrder(db, brand.brand, brand.id, id, { [`qty_${i1}`]: '6', [`qty_${i2}`]: '0', reason: 'Only 6 cushions left' });
  const after = order(id);
  assert.equal(after.subtotal_paise, 6_000_00);
  assert.equal(after.igst_paise, 300_00); // 5% on ₹6,000 (inter-state)
  assert.equal(after.total_paise, 6_300_00);
  assert.equal(res.refund, before.total_paise - 6_300_00);
  assert.equal(after.refunded_paise, before.total_paise - 6_300_00);
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p1.id).stock, 14);
  assert.equal(db.prepare('SELECT stock FROM products WHERE id = ?').get(p2.id).stock, 20);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?').get(id).n, 1);
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(shop.id).body, /only part of order.*New total ₹6,300.*will be refunded/);
  const cb = client(app);
  cb.login(brand.email);
  assert.match(cb.get(`/brand/orders/${id}`).body, /Send less instead of declining/);
});
