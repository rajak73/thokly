// Regression tests for the security-review fixes (bank/legal-name changes, upload limit, lockout, suspension,
// unverified Pay-now cap, pending-brand quota, unpaid Pay-now visibility, ops-alert flood, client IP, hash budget).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { clock } from '../src/lib/dates.js';
import { createServer, clientIp } from '../src/server.js';
import { payoutsDue, markPayoutSent } from '../src/services/admin.js';
import { makeGstin } from '../src/lib/gstin.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor, PW } from './helpers.js';

let db, app, admin, uploadsBefore, tmpUploads;
beforeEach(() => {
  clock.set('2026-11-03T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
  uploadsBefore = config.uploadsDir;
  tmpUploads = mkdtempSync(join(tmpdir(), 'thokly-fixsec-'));
  config.uploadsDir = `${tmpUploads}/`;
});
afterEach(() => {
  clock.set(null);
  config.simulatePayments = true;
  config.trustProxy = false;
  config.uploadsDir = uploadsBefore;
  rmSync(tmpUploads, { recursive: true, force: true });
});

const ops = () => {
  const c = client(app, { ip: '198.51.100.7' });
  c.login(admin.email);
  return c;
};

test('client IP: the right-most X-Forwarded-For hop is used, so prepended (spoofed) hops are ignored', () => {
  config.trustProxy = true;
  const req = (xff) => ({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(clientIp(req('198.51.100.23')), '198.51.100.23');
  assert.equal(clientIp(req('1.2.3.4, 5.6.7.8, 198.51.100.23')), '198.51.100.23');
  config.trustProxy = false;
  assert.equal(clientIp(req('1.2.3.4')), '127.0.0.1');
});

function serverPost(server, { url, headers, bodyBytes }) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    let destroyed = false;
    Object.assign(req, { method: 'POST', url, headers, socket: { remoteAddress: '203.0.113.9' }, destroy() { destroyed = true; } });
    const res = {
      headersSent: false,
      writeHead(s, h) { this.status = s; this.headers = h; this.headersSent = true; },
      end(b) { resolve({ status: this.status, headers: this.headers, body: String(b || '') }); },
      destroy() { resolve({ status: -1 }); },
    };
    server.listeners('request')[0](req, res);
    process.nextTick(() => {
      if (!destroyed) req.emit('data', Buffer.alloc(Math.min(bodyBytes, 1024), 0x41));
      if (!destroyed) req.emit('end');
    });
  });
}

test('13 MB problem-photo limit needs a real session (checked before buffering); refusals are a friendly HTML page', async () => {
  const server = createServer(app);
  const ct = 'multipart/form-data; boundary=x';
  const big = 12 * 1024 * 1024;
  const fake = await serverPost(server, { url: '/orders/1/problem', headers: { 'content-type': ct, 'content-length': String(big), cookie: 'tk_sess=forged-token' }, bodyBytes: big });
  assert.equal(fake.status, 413);
  assert.match(fake.headers['Content-Type'], /text\/html/);
  assert.match(fake.body, /too large/i);
  assert.match(fake.body, /3 MB/);
  assert.match(fake.body, /Go back/);
  const shop = makeRetailer(db, admin);
  const c = client(app);
  c.login(shop.email);
  const real = await serverPost(server, { url: '/orders/1/problem', headers: { 'content-type': ct, 'content-length': String(5 * 1024 * 1024), cookie: `tk_sess=${c.jar.tk_sess}` }, bodyBytes: 5 * 1024 * 1024 });
  assert.notEqual(real.status, 413, 'a valid session may send up to 13 MB');
});

test('lockout: a browser that logged in before still gets in during an attack; new browsers and per-IP guessing stay limited', () => {
  const shop = makeRetailer(db, admin);
  const mine = client(app, { ip: '10.9.0.1' });
  assert.equal(mine.login(shop.email).status, 303);
  assert.ok(mine.jar.tk_kd, 'known-device cookie set after a successful login');
  mine.post('/logout', {}, { csrfFrom: '/shop' });
  for (let ip = 1; ip <= 4; ip++) {
    const a = client(app, { ip: `203.0.113.${ip}` });
    for (let i = 0; i < 8; i++) a.login(shop.email, `wrong-${i}`);
  }
  const fresh = client(app, { ip: '10.9.0.2' });
  assert.equal(fresh.login(shop.email).status, 429, 'a new browser is still locked out');
  // a forged known-device cookie does not help
  const forged = client(app, { ip: '10.9.0.3' });
  forged.jar.tk_kd = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  assert.equal(forged.login(shop.email).status, 429);
  assert.equal(mine.login(shop.email).status, 303, 'the known browser logs in with the right password');
  // the known-device cookie never lifts the per-(ip,email) cap
  mine.post('/logout', {}, { csrfFrom: '/shop' });
  for (let i = 0; i < 8; i++) mine.login(shop.email, `oops-${i}`);
  assert.equal(mine.login(shop.email).status, 429);
});

test('global password-hash budget answers 429 with the login page once the burst is spent', () => {
  let last;
  for (let i = 0; i < 61; i++) last = client(app, { ip: `10.20.${Math.floor(i / 200)}.${i % 200}` }).login(`nobody${i}@example.com`, 'x');
  assert.equal(last.status, 429);
  assert.match(last.body, /Too many attempts/);
});

test('bank and legal-name changes need the current password, alert the owner and are audited', () => {
  const brand = makeBrand(db, admin, { name: 'Jaipur Blocks' });
  const b = client(app);
  b.login(brand.email);
  const bank = { bank_holder: 'R K Traders', bank_account_no: '999988887777', bank_account_confirm: '999988887777', bank_ifsc: 'SBIN0001234' };
  assert.equal(b.post('/brand/bank', bank, { csrfFrom: '/brand/settings' }).status, 400);
  assert.equal(b.post('/brand/bank', { ...bank, current_password: 'wrong-pass' }, { csrfFrom: '/brand/settings' }).status, 400);
  assert.equal(db.prepare('SELECT bank_account_no FROM brands WHERE id = ?').get(brand.brand.id).bank_account_no, '123456789012');
  assert.equal(b.post('/brand/bank', { ...bank, current_password: PW }, { csrfFrom: '/brand/settings' }).status, 303);
  assert.equal(db.prepare('SELECT bank_account_no FROM brands WHERE id = ?').get(brand.brand.id).bank_account_no, '999988887777');
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND body LIKE '%payout bank account was changed%'").get(brand.id), 'owner told');

  const profile = { legal_name: 'R K Traders', category: 'textiles', city: 'Jaipur', min_order: '3000', lead_time_days: '3', gst_scheme: 'regular' };
  db.prepare("UPDATE brands SET bank_verified_at = '2026-11-03T05:00:00.000Z' WHERE id = ?").run(brand.brand.id);
  assert.equal(b.post('/brand/settings', profile, { csrfFrom: '/brand/settings' }).status, 400);
  assert.equal(db.prepare('SELECT legal_name FROM brands WHERE id = ?').get(brand.brand.id).legal_name, 'Jaipur Blocks');
  assert.equal(b.post('/brand/settings', { ...profile, current_password: PW }, { csrfFrom: '/brand/settings' }).status, 303);
  const after = db.prepare('SELECT legal_name, bank_verified_at FROM brands WHERE id = ?').get(brand.brand.id);
  assert.equal(after.legal_name, 'R K Traders');
  assert.equal(after.bank_verified_at, null, 'a legal-name change re-opens bank verification');
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND body LIKE '%legal name on Thokly was changed%'").get(brand.id));
  assert.match(db.prepare("SELECT detail FROM audit_log WHERE action = 'update_profile' ORDER BY id DESC").get().detail, /"legalTo":"R K Traders"/);
  // other settings saves still need no password
  assert.equal(b.post('/brand/settings', { ...profile, city: 'Ajmer' }, { csrfFrom: '/brand/settings' }).status, 303);
  const page = ops().get('/admin/brands').body;
  assert.match(page, /legal name on the GST portal/);
  assert.match(page, /Legal name changed/);
});

test('suspending a brand signs it out, blocks login, hides products and holds payouts; reinstating undoes it', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 500, mrp: 1500 });
  const shop = makeRetailer(db, admin);
  const s = client(app);
  s.login(shop.email);
  s.post('/cart/add', { product_id: p.id, qty: 4 }, { csrfFrom: `/products/${p.id}` });
  s.post('/checkout', { terms: 'upfront' }, { csrfFrom: '/cart' });
  const oid = db.prepare('SELECT id FROM orders').get().id;
  const b = client(app);
  b.login(brand.email);
  b.post(`/brand/orders/${oid}/ship`, { courier: 'DTDC', tracking: 'AWB12345' }, { csrfFrom: `/brand/orders/${oid}` });
  s.post(`/orders/${oid}/delivered`, {}, { csrfFrom: `/orders/${oid}` });
  clock.set('2026-11-07T05:00:00Z');
  assert.equal(payoutsDue(db).length, 1);

  const o = ops();
  assert.equal(o.post(`/admin/brands/${brand.brand.id}/suspend`, { reason: 'Counterfeit goods reported' }, { csrfFrom: '/admin/brands' }).status, 303);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(brand.id).n, 0, 'sessions killed');
  assert.equal(b.get('/brand').status, 303, 'old session no longer works');
  const again = client(app, { ip: '10.7.0.1' }).login(brand.email);
  assert.equal(again.status, 403);
  assert.match(again.body, /suspended/i);
  assert.equal(s.get(`/products/${p.id}`).status, 404, 'catalogue hidden');
  assert.equal(payoutsDue(db).length, 0, 'payouts held');
  assert.throws(() => markPayoutSent(db, admin.id, brand.brand.id, 'UTR12345'), /suspended/);
  assert.match(o.get('/admin/brands').body, /Suspended/);

  assert.equal(o.post(`/admin/brands/${brand.brand.id}/reinstate`, {}, { csrfFrom: '/admin/brands' }).status, 303);
  assert.equal(client(app, { ip: '10.7.0.2' }).login(brand.email).status, 303);
  assert.equal(s.get(`/products/${p.id}`).status, 200);
  assert.equal(payoutsDue(db).length, 1);
});

test('suspending a shop flashes, returns to its page and signs it out; reinstating keeps its limit and KYC checks', () => {
  const shop = makeRetailer(db, admin, { limit: 25000 });
  db.prepare('UPDATE retailers SET kyc_checks_done = 1 WHERE id = ?').run(shop.retailer.id);
  const s = client(app);
  s.login(shop.email);
  const o = ops();
  const r = o.post(`/admin/retailers/${shop.retailer.id}/suspend`, { reason: 'Fraud check' }, { csrfFrom: `/admin/retailers/${shop.retailer.id}` });
  assert.equal(r.status, 303);
  assert.equal(r.headers.Location, `/admin/retailers/${shop.retailer.id}`);
  assert.match(o.get(r.headers.Location).body, /Shop suspended\./);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(shop.id).n, 0);
  assert.equal(client(app, { ip: '10.8.0.1' }).login(shop.email).status, 403);
  const page = o.get(`/admin/retailers/${shop.retailer.id}`).body;
  assert.match(page, /keeps its Net 60 limit and KYC checks/);
  o.post(`/admin/retailers/${shop.retailer.id}/reinstate`, {}, { csrfFrom: `/admin/retailers/${shop.retailer.id}` });
  const after = db.prepare('SELECT credit_limit_paise, kyc_checks_done, kyc_status, suspended_at FROM retailers WHERE id = ?').get(shop.retailer.id);
  assert.deepEqual({ ...after }, { credit_limit_paise: 25000_00, kyc_checks_done: 1, kyc_status: 'approved', suspended_at: null });
  assert.equal(client(app, { ip: '10.8.0.2' }).login(shop.email).status, 303);
});

function signupShop(ip, email, udyam) {
  const c = client(app, { ip });
  const t = c.csrf('/signup/retailer');
  c.req('POST', '/signup/retailer', { _csrf: t, name: 'New Shop', email, phone: '9000000009', password: PW, shop_name: `Shop ${email}`, shop_type: 'Gift shop', city: 'Pune', pincode: '411001', address: 'Lane 5, Koregaon Park', gstin: '', udyam, state_code: '27' });
  return c;
}

test('an unverified shop can hold at most 2 unpaid Pay-now checkouts and ₹50,000 unpaid', () => {
  config.simulatePayments = false;
  const brands = [1, 2, 3, 4].map(() => makeBrand(db, admin, { min: 1000 }));
  const ps = brands.map((b) => makeProduct(db, b, { wholesale: 500, mrp: 1500, stock: 500 }));
  const c = signupShop('10.30.0.1', 'newshop@example.com', 'UDYAM-MH-26-0777777');
  for (const p of ps.slice(0, 3)) c.post('/cart/add', { product_id: p.id, qty: 4 }, { csrfFrom: `/products/${p.id}` });
  assert.equal(c.post('/checkout', { terms: 'upfront' }, { csrfFrom: '/cart' }).status, 303, 'first checkout from 3 brands is fine');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 3);
  c.post('/cart/add', { product_id: ps[3].id, qty: 4 }, { csrfFrom: `/products/${ps[3].id}` });
  assert.equal(c.post('/checkout', { terms: 'upfront' }, { csrfFrom: '/cart' }).status, 303, 'second checkout is fine');
  c.post('/cart/add', { product_id: ps[0].id, qty: 4 }, { csrfFrom: `/products/${ps[0].id}` });
  c.post('/checkout', { terms: 'upfront' }, { csrfFrom: '/cart' });
  assert.equal(db.prepare('SELECT COUNT(DISTINCT checkout_ref) AS n FROM orders').get().n, 2, 'third checkout refused');
  assert.match(c.get('/cart').body, /Pay or cancel your earlier unpaid order first/);

  const d = signupShop('10.30.0.2', 'bigshop@example.com', 'UDYAM-MH-26-0666666');
  d.post('/cart/add', { product_id: ps[0].id, qty: 100 }, { csrfFrom: `/products/${ps[0].id}` });
  d.post('/checkout', { terms: 'upfront' }, { csrfFrom: '/cart' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders o JOIN retailers r ON r.id = o.retailer_id WHERE r.udyam = 'UDYAM-MH-26-0666666'").get().n, 0);
  assert.match(d.get('/cart').body, /at most ₹50,000/);
  // a verified shop has no value cap
  const v = makeRetailer(db, admin);
  const vc = client(app, { ip: '10.30.0.3' });
  vc.login(v.email);
  vc.post('/cart/add', { product_id: ps[1].id, qty: 100 }, { csrfFrom: `/products/${ps[1].id}` });
  assert.equal(vc.post('/checkout', { terms: 'upfront' }, { csrfFrom: '/cart' }).status, 303);
});

test('a brand that is not approved yet is limited to 20 products and 30 MB of photos', () => {
  const brand = makeBrand(db, admin, { approve: false, bank: false });
  const c = client(app);
  c.login(brand.email);
  const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2 * 1024 * 1024 - 8, 0x42)]);
  const form = (i) => ({ name: `Item ${i}`, sku: `X-${i}`, category: 'textiles', hsn: '6304', gst_rate: '5', wholesale: '100', mrp: '500', case_pack: '1', stock: '1', uqc: 'NOS' });
  for (let i = 0; i < 15; i++) assert.equal(c.upload('/brand/products', form(i), [{ field: 'image', filename: 'a.jpg', type: 'image/jpeg', data: photo }], { csrfFrom: '/brand/products/new' }).status, 303);
  const over = c.upload('/brand/products', form(15), [{ field: 'image', filename: 'a.jpg', type: 'image/jpeg', data: photo }], { csrfFrom: '/brand/products/new' });
  assert.equal(over.status, 400);
  assert.match(over.body, /at most 30 MB/);
  for (let i = 15; i < 20; i++) assert.equal(c.post('/brand/products', form(i), { csrfFrom: '/brand/products/new' }).status, 303);
  const tooMany = c.post('/brand/products', form(20), { csrfFrom: '/brand/products/new' });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body, /up to 20 products/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products').get().n, 20);
});

test('unpaid Pay-now orders are invisible to the brand until paid (list, detail, slip, decline)', () => {
  config.simulatePayments = false;
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 500, mrp: 1500 });
  const shop = makeRetailer(db, admin);
  const s = client(app);
  s.login(shop.email);
  s.post('/cart/add', { product_id: p.id, qty: 4 }, { csrfFrom: `/products/${p.id}` });
  s.post('/checkout', { terms: 'upfront' }, { csrfFrom: '/cart' });
  const oid = db.prepare('SELECT id FROM orders').get().id;
  const b = client(app);
  b.login(brand.email);
  assert.doesNotMatch(b.get('/brand/orders').body, new RegExp(`Order #${oid}\\b`));
  assert.equal(b.get(`/brand/orders/${oid}`).status, 404);
  assert.equal(b.get(`/brand/orders/${oid}/slip`).status, 404);
  assert.equal(b.post(`/brand/orders/${oid}/decline`, { reason: 'not wanted now' }, { csrfFrom: '/brand/orders' }).status, 404);
  assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(oid).status, 'placed');
  db.prepare("UPDATE orders SET payment_status = 'paid', paid_at = ?, released_at = ? WHERE id = ?").run('2026-11-03T06:00:00Z', '2026-11-03T06:00:00Z', oid);
  assert.equal(b.get(`/brand/orders/${oid}`).status, 200);
  assert.match(b.get('/brand/orders').body, new RegExp(`Order #${oid}\\b`));
});

test('ops alerts: at most one per shop per kind per 10 minutes', () => {
  const s = signupShop('10.40.0.1', 'noisy@example.com', 'UDYAM-MH-26-0555555');
  const before = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?').get(admin.id).n;
  const t = s.csrf('/account');
  for (let i = 0; i < 6; i++) s.req('POST', '/account/profile', { _csrf: t, owner_name: 'Ravi', address: `Shop ${i % 2 ? 'A' : 'B'} street, Pune`, city: 'Pune', pincode: '411001' });
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND body LIKE '%changed its address%'").get(admin.id).n;
  assert.equal(count(), 1);
  clock.set('2026-11-03T05:11:00Z');
  s.req('POST', '/account/profile', { _csrf: t, owner_name: 'Ravi', address: 'Shop C street, Pune', city: 'Pune', pincode: '411001' });
  assert.equal(count(), 2);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?').get(admin.id).n - before <= 3);
});
