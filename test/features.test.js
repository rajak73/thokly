// Feature tests for the product-review round: ops tools, shipping, search, resets, legal.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor, PW } from './helpers.js';
import { addToCart, getCart } from '../src/services/cart.js';
import { checkout, shipOrder, acceptOrder } from '../src/services/orders.js';
import { listProducts, parseFilters } from '../src/services/catalog.js';
import { updateBankDetails, updateBrandProfile } from '../src/services/accounts.js';
import { markPayoutSent, payoutsDue } from '../src/services/admin.js';
import { markDelivered } from '../src/services/orders.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const profile = (b, over = {}) => ({ tagline: '', story: '', category: 'textiles', city: 'Jaipur', min_order: '3000', lead_time_days: '3', ...over });

test('password reset: ops issues a one-time link; it works once and signs out every device', () => {
  const shop = makeRetailer(db, admin);
  const phone = client(app);
  phone.login(shop.email);
  const ca = client(app);
  ca.login(admin.email);
  assert.match(ca.get(`/admin/users?email=${encodeURIComponent(shop.email)}`).body, /Issue password reset link/);
  const r = ca.post(`/admin/users/${shop.id}/reset-link`, {}, { csrfFrom: `/admin/users?email=${encodeURIComponent(shop.email)}` });
  const link = r.body.match(/value="(http[^"]+\/reset\/[^"]+)"/)[1];
  const path = new URL(link).pathname;
  const u = client(app);
  assert.equal(u.get(path).status, 200);
  const done = u.post(path, { password: 'fresh-pass-123', confirm: 'fresh-pass-123' }, { csrfFrom: path });
  assert.equal(done.status, 303);
  assert.equal(phone.get('/shop').status, 303); // old session gone
  assert.equal(u.get(path).status, 410); // single use
  assert.equal(client(app).login(shop.email, 'fresh-pass-123').status, 303);
  assert.equal(client(app).login(shop.email, PW).status, 401);
  // expiry
  const r2 = ca.post(`/admin/users/${shop.id}/reset-link`, {}, { csrfFrom: '/admin/users' });
  const p2 = new URL(r2.body.match(/value="(http[^"]+\/reset\/[^"]+)"/)[1]).pathname;
  clock.advanceDays(1);
  assert.equal(client(app).get(p2).status, 410);
});

test('legal pages render and unknown ones 404', () => {
  const c = client(app);
  for (const p of ['terms', 'privacy', 'credit-returns', 'grievance']) assert.equal(c.get(`/legal/${p}`).status, 200, p);
  assert.match(c.get('/legal/privacy').body, /Digital Personal Data Protection Act/);
  assert.equal(c.get('/legal/__proto__').status, 404);
  assert.match(c.get('/').body, /Grievance officer/);
});

test('freight: brand shipping fee lands on the order, invoice and payout correctly', () => {
  const brand = makeBrand(db, admin, { state: '08', min: 1000 });
  updateBrandProfile(db, brand.brand.id, brand.id, profile(brand, { min_order: '1000', shipping_fee: '150', free_shipping_above: '5000' }));
  const p = makeProduct(db, brand, { wholesale: 350, mrp: 799, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { state: '27' });
  addToCart(db, shop.retailer.id, p.id, 10); // ₹3,500 goods → ₹150 freight
  const g = getCart(db, shop.retailer).groups[0];
  assert.equal(g.shipping, 150_00);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  const o = order(id);
  assert.equal(o.shipping_paise, 150_00);
  assert.equal(o.shipping_tax_paise, 7_50); // 5% IGST on freight (principal rate)
  assert.equal(o.total_paise, 3_500_00 + 150_00 + 175_00 + 7_50);
  assert.equal(o.commission_paise, 525_00); // 15% of goods only
  assert.equal(o.tcs_paise, 18_25); // 0.5% of ₹3,650
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'LR 1234/56' });
  const cb = client(app);
  cb.login(brand.email);
  const inv = cb.get(`/invoices/${id}`).body;
  assert.match(inv, /Freight &amp; packing/);
  // Free above threshold
  addToCart(db, shop.retailer.id, p.id, 20); // ₹7,000
  assert.equal(getCart(db, shop.retailer).groups[0].shipping, 0);
});

test('e-way bill number is required above ₹50,000 before dispatch', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 500 });
  const shop = makeRetailer(db, admin, { limit: 200000 });
  addToCart(db, shop.retailer.id, p.id, 60); // ₹63,000
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  acceptOrder(db, brand.brand, brand.id, id);
  assert.throws(() => shipOrder(db, brand.brand, brand.id, id, { courier: 'VRL', tracking: 'LR-99887' }), /e-way bill/);
  shipOrder(db, brand.brand, brand.id, id, { courier: 'VRL', tracking: 'LR-99887', ewaybill: '123456789012' });
  assert.equal(order(id).ewaybill_no, '123456789012');
});

test('reorder minimum applies only to shops that already ordered from the brand', () => {
  const brand = makeBrand(db, admin, { min: 5000 });
  updateBrandProfile(db, brand.brand.id, brand.id, profile(brand, { min_order: '5000', reorder_min: '2000' }));
  const p = makeProduct(db, brand, { wholesale: 500, mrp: 1200, pack: 1, stock: 500 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 5); // ₹2,500
  assert.equal(getCart(db, shop.retailer).groups[0].meetsMin, false);
  addToCart(db, shop.retailer.id, p.id, 5); // ₹5,000
  checkout(db, shop.retailer.id, { terms: 'upfront' });
  addToCart(db, shop.retailer.id, p.id, 5); // ₹2,500 reorder
  const g = getCart(db, shop.retailer).groups[0];
  assert.equal(g.minOrder, 2000_00);
  assert.equal(g.meetsMin, true);
  assert.throws(() => updateBrandProfile(db, brand.brand.id, brand.id, profile(brand, { min_order: '5000', reorder_min: '6000' })), /Reorder minimum/);
});

test('bank details: validation, masked display, payouts blocked until verified', () => {
  const brand = makeBrand(db, admin, { min: 1000, bank: false });
  assert.throws(() => updateBankDetails(db, brand.brand, brand.id, { bank_holder: 'Indigo Loom', bank_account_no: '12345', bank_account_confirm: '12345', bank_ifsc: 'HDFC0001234' }), /9–18 digits/);
  assert.throws(() => updateBankDetails(db, brand.brand, brand.id, { bank_holder: 'Indigo Loom', bank_account_no: '123456789012', bank_account_confirm: '123456789013', bank_ifsc: 'HDFC0001234' }), /do not match/);
  assert.throws(() => updateBankDetails(db, brand.brand, brand.id, { bank_holder: 'Indigo Loom', bank_account_no: '123456789012', bank_account_confirm: '123456789012', bank_ifsc: 'HDFC1234' }), /IFSC/);
  updateBankDetails(db, brand.brand, brand.id, { bank_holder: 'Indigo Loom', bank_account_no: '123456789012', bank_account_confirm: '123456789012', bank_ifsc: 'hdfc0001234' });
  const cb = client(app);
  cb.login(brand.email);
  const settings = cb.get('/brand/settings').body;
  assert.match(settings, /••••9012/);
  assert.doesNotMatch(settings, /123456789012/);
  const p = makeProduct(db, brand, { pack: 1 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC5656' });
  markDelivered(db, { by: 'system' }, id);
  clock.advanceDays(3.1);
  const g = payoutsDue(db)[0];
  assert.throws(() => markPayoutSent(db, admin.id, brand.brand.id, 'UTR12345', { orderIds: String(id), expectedAmount: g.amount }), /not verified/);
});

test('admin order desk: search, cancel unshipped, confirm delivery with proof', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const a = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  addToCart(db, shop.retailer.id, p.id, 10);
  const b = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, b, { courier: 'DTDC', tracking: 'DTDC7878' });
  const ca = client(app);
  ca.login(admin.email);
  assert.match(ca.get(`/admin/orders?q=%23${a}`).body, new RegExp(`#${a}`));
  assert.match(ca.get(`/admin/orders?q=${encodeURIComponent(shop.retailer.shop_name)}`).body, new RegExp(`#${b}`));
  ca.post(`/admin/orders/${a}/cancel`, { reason: 'Shop asked to cancel on call' }, { csrfFrom: `/admin/orders/${a}` });
  assert.equal(order(a).status, 'cancelled');
  ca.post(`/admin/orders/${b}/deliver`, { proof: 'Courier POD screenshot' }, { csrfFrom: `/admin/orders/${b}` });
  assert.equal(order(b).status, 'delivered');
  assert.equal(order(b).delivered_by, 'admin');
});

test('search understands Indian synonyms and MRP bands; packing slip shows the consignee phone', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  makeProduct(db, brand, { name: 'Brass diya set', wholesale: 300, mrp: 699, pack: 1 });
  makeProduct(db, brand, { name: 'Kantha throw', wholesale: 1100, mrp: 2499, pack: 1 });
  const q = (s) => listProducts(db, parseFilters(new URLSearchParams(s))).rows.map((r) => r.name);
  assert.deepEqual(q('q=lamp'), ['Brass diya set']);
  assert.deepEqual(q('q=diya'), ['Brass diya set']);
  assert.deepEqual(q('mrp=1000-2500'), ['Kantha throw']);
  assert.deepEqual(q('mrp=500-1000'), ['Brass diya set']);
  const shop = makeRetailer(db, admin);
  const p = db.prepare("SELECT id FROM products WHERE name = 'Brass diya set'").get();
  addToCart(db, shop.retailer.id, p.id, 5);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  const cb = client(app);
  cb.login(brand.email);
  const slip = cb.get(`/brand/orders/${id}/slip`).body;
  assert.match(slip, /Packing slip/);
  assert.match(slip, /\+91 9123456789/);
});

test('new brands see an onboarding checklist; admin retailers page can suspend', () => {
  const brand = makeBrand(db, admin, { bank: false });
  const cb = client(app);
  cb.login(brand.email);
  assert.match(cb.get('/brand').body, /Get ready to sell/);
  const shop = makeRetailer(db, admin);
  const ca = client(app);
  ca.login(admin.email);
  assert.match(ca.get('/admin/retailers').body, /Suspend/);
  ca.post(`/admin/retailers/${shop.retailer.id}/reject`, {}, { csrfFrom: '/admin/retailers' });
  assert.equal(db.prepare('SELECT kyc_status FROM retailers WHERE id = ?').get(shop.retailer.id).kyc_status, 'approved'); // a reason is required
  ca.post(`/admin/retailers/${shop.retailer.id}/reject`, { reason: 'Shop closed; GSTIN cancelled on the portal' }, { csrfFrom: '/admin/retailers' });
  assert.deepEqual({ ...db.prepare('SELECT kyc_status, kyc_note FROM retailers WHERE id = ?').get(shop.retailer.id) }, { kyc_status: 'rejected', kyc_note: 'Shop closed; GSTIN cancelled on the portal' });
});

test('order now, verify later: held Net 60 orders are invisible to brands until approval', async () => {
  const { decideRetailer, runDailyJobs } = await import('../src/services/admin.js');
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin, { approve: false }); // GST-registered → ₹10,000 provisional
  addToCart(db, shop.retailer.id, p.id, 5);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  assert.equal(order(id).kyc_hold, 1);
  const cb = client(app);
  cb.login(brand.email);
  assert.equal(cb.get(`/brand/orders/${id}`).status, 404);
  assert.doesNotMatch(cb.get('/brand/orders').body, new RegExp(`#${id}<`));
  const cs = client(app);
  cs.login(shop.email);
  assert.match(cs.get(`/orders/${id}`).body, /On hold until your shop is verified/);
  decideRetailer(db, admin.id, shop.retailer.id, { approve: true });
  assert.equal(order(id).kyc_hold, 0);
  assert.equal(cb.get(`/brand/orders/${id}`).status, 200);
  assert.match(db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(brand.id).body, /Please accept within/);
  // A second unverified shop whose verification stalls: holds expire
  const shop2 = makeRetailer(db, admin, { approve: false });
  addToCart(db, shop2.retailer.id, p.id, 4);
  const id2 = checkout(db, shop2.retailer.id, { terms: 'net60' }).orderIds[0];
  clock.advanceDays(3.1);
  assert.equal(runDailyJobs(db).holdsCancelled, 1);
  assert.equal(order(id2).status, 'cancelled');
});

test('report a problem: holds the payout, ops credits the shop and charges the brand', async () => {
  const { reportIssue, resolveIssue } = await import('../src/services/issues.js');
  const { payoutsDue } = await import('../src/services/admin.js');
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 350, mrp: 799, gst: 5, pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 20);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC4321' });
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id);
  const cs = client(app);
  cs.login(shop.email);
  assert.match(cs.get(`/orders/${id}`).body, /Report a problem/);
  const r = reportIssue(db, shop.retailer, shop.id, id, { kind: 'damaged', note: '4 covers torn', [`qty_${item.id}`]: '4' });
  assert.equal(r.amount, 1_470_00);
  assert.equal(order(id).payout_hold, 1);
  assert.throws(() => reportIssue(db, shop.retailer, shop.id, id, { kind: 'damaged', note: 'again please', [`qty_${item.id}`]: '1' }), /already exists/);
  clock.advanceDays(4);
  assert.equal(payoutsDue(db).length, 0); // held
  const issue = db.prepare('SELECT id FROM order_issues WHERE order_id = ?').get(id);
  resolveIssue(db, admin.id, issue.id, { action: 'credit', chargeTo: 'brand', note: 'Photos confirm damage' });
  const o = order(id);
  assert.equal(o.credited_paise, 1_470_00);
  assert.equal(o.payout_paise, 6_069_00 - 1_470_00);
  assert.equal(o.payout_hold, 0);
  assert.equal(payoutsDue(db)[0].amount, 6_069_00 - 1_470_00);
  // window closes after 72h for new reports
  const p2 = makeProduct(db, brand, { pack: 1, stock: 50 });
  addToCart(db, shop.retailer.id, p2.id, 10);
  const id2 = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id2, { courier: 'DTDC', tracking: 'DTDC8765' });
  markDelivered(db, { by: 'system' }, id2);
  clock.advanceDays(3.2);
  const it2 = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id2);
  assert.throws(() => reportIssue(db, shop.retailer, shop.id, id2, { kind: 'short', note: 'one missing', [`qty_${it2.id}`]: '1' }), /within 72 hours/);
});

test('report a problem: lost parcel can be reported after 7 days in transit', async () => {
  const { reportIssue, resolveIssue } = await import('../src/services/issues.js');
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC1357' });
  assert.throws(() => reportIssue(db, shop.retailer, shop.id, id, { kind: 'not_received', note: 'nothing yet' }), /cannot be reported/);
  clock.advanceDays(7.1);
  reportIssue(db, shop.retailer, shop.id, id, { kind: 'not_received', note: 'Courier shows no movement' });
  resolveIssue(db, admin.id, db.prepare('SELECT id FROM order_issues WHERE order_id = ?').get(id).id, { action: 'credit', chargeTo: 'thokly', note: 'Lost in transit' });
  const o = order(id);
  assert.equal(o.payment_status, 'paid'); // fully credited → nothing to pay
  assert.equal(o.status, 'delivered');
  assert.equal(o.payout_paise > 0, true); // Thokly absorbed the loss; brand still paid
});

test('performance: sold counter stays exact through checkout, decline and cancel; hot queries use indexes', async () => {
  const { declineOrder, cancelOrder } = await import('../src/services/orders.js');
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 100 });
  const shop = makeRetailer(db, admin);
  const sold = () => db.prepare('SELECT sold_qty FROM products WHERE id = ?').get(p.id).sold_qty;
  addToCart(db, shop.retailer.id, p.id, 10);
  const a = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  addToCart(db, shop.retailer.id, p.id, 5);
  const b = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  assert.equal(sold(), 15);
  declineOrder(db, brand.brand, brand.id, a, 'Cannot fulfil this week');
  cancelOrder(db, shop.retailer, shop.id, b);
  assert.equal(sold(), 0);
  const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');
  assert.match(plan(`SELECT * FROM products p WHERE p.active = 1 ORDER BY p.sold_qty DESC, p.created_at DESC LIMIT 24`), /idx_products_popular/);
  assert.match(plan(`SELECT 1 FROM orders WHERE retailer_id = 1 AND brand_id = 1 AND status NOT IN ('declined','cancelled')`), /idx_orders_retailer_brand/);
  assert.doesNotMatch(plan(`SELECT * FROM notifications WHERE user_id = 1 ORDER BY id DESC LIMIT 50`), /TEMP B-TREE/);
});

test('nested transactions: an inner failure the caller catches rolls back only the inner work', async () => {
  const { tx } = await import('../src/db.js');
  db.exec('CREATE TABLE t (v TEXT)');
  tx(db, () => {
    db.prepare("INSERT INTO t VALUES ('outer')").run();
    try {
      tx(db, () => {
        db.prepare("INSERT INTO t VALUES ('inner')").run();
        throw new Error('inner boom');
      });
    } catch {
      /* handled by caller */
    }
  });
  assert.deepEqual(db.prepare('SELECT v FROM t').all().map((r) => r.v), ['outer']);
});

test('public brand and product pages: visible without login, wholesale prices hidden', () => {
  const brand = makeBrand(db, admin, { min: 1000, name: 'Public Loom' });
  const p = makeProduct(db, brand, { wholesale: 350, mrp: 799, pack: 4, name: 'Public cushion' });
  const slug = db.prepare('SELECT slug FROM brands WHERE id = ?').get(brand.brand.id).slug;
  const anon = client(app);
  const bp = anon.get(`/brands/${slug}`);
  assert.equal(bp.status, 200);
  assert.match(bp.body, /Public cushion/);
  assert.match(bp.body, /MRP ₹799/);
  assert.doesNotMatch(bp.body, /₹350/);
  assert.match(bp.body, /Join free as a shop/);
  const pp = anon.get(`/products/${p.id}`);
  assert.equal(pp.status, 200);
  assert.doesNotMatch(pp.body, /₹350|\d+% margin|landed cost/i);
  // Logged-in shops still see wholesale
  const shop = makeRetailer(db, admin);
  const c = client(app);
  c.login(shop.email);
  assert.match(c.get(`/products/${p.id}`).body, /₹350/);
});
