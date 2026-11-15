import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor, PW } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout } from '../src/services/orders.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

test('security headers and no-store on every page', () => {
  const c = client(app);
  const r = c.get('/');
  assert.equal(r.status, 200);
  assert.match(r.headers['Content-Security-Policy'], /default-src 'self'/);
  assert.match(r.headers['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.equal(r.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(r.headers['Cache-Control'], 'no-store');
  assert.ok(r.cookies.some((s) => s.startsWith('tk_csrf=') && /HttpOnly/.test(s) && /SameSite=Lax/.test(s)));
});

test('login: wrong password, success, session cookie flags, logout', () => {
  const shop = makeRetailer(db, admin);
  const c = client(app);
  const bad = c.login(shop.email, 'wrong-password');
  assert.equal(bad.status, 401);
  assert.match(bad.body, /incorrect/);
  const ok = c.login(shop.email);
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.Location, '/shop');
  assert.ok(ok.cookies.some((s) => s.startsWith('tk_sess=') && /HttpOnly/.test(s)));
  assert.equal(c.get('/shop').status, 200);
  const t = c.csrf('/shop');
  assert.equal(c.post('/logout', {}, { token: t }).status, 303);
  assert.equal(c.get('/shop').status, 303); // back to login
});

test('login is throttled after repeated failures', () => {
  const shop = makeRetailer(db, admin);
  const c = client(app, { ip: '10.9.9.9' });
  for (let i = 0; i < 8; i++) c.login(shop.email, 'nope-nope');
  const r = c.login(shop.email);
  assert.equal(r.status, 429);
});

test('open redirect is blocked on login next=', () => {
  const shop = makeRetailer(db, admin);
  const c = client(app);
  const t = c.csrf('/login');
  const r = c.req('POST', '/login', { _csrf: t, email: shop.email, password: PW, next: '//evil.example/steal' });
  assert.equal(r.headers.Location, '/shop');
  const c2 = client(app);
  const t2 = c2.csrf('/login');
  const r2 = c2.req('POST', '/login', { _csrf: t2, email: shop.email, password: PW, next: '/orders' });
  assert.equal(r2.headers.Location, '/orders');
});

test('CSRF: POST without or with a wrong token is rejected', () => {
  const shop = makeRetailer(db, admin);
  const c = client(app);
  c.login(shop.email);
  const r1 = c.req('POST', '/cart/add', { product_id: '1', qty: '1' });
  assert.equal(r1.status, 403);
  const r2 = c.req('POST', '/cart/add', { _csrf: 'x'.repeat(32), product_id: '1', qty: '1' });
  assert.equal(r2.status, 403);
  const r3 = c.req('POST', '/logout', { _csrf: c.csrf('/shop') }, { origin: 'https://evil.example' });
  assert.equal(r3.status, 403);
});

test('role guard: anonymous is redirected to login, wrong role gets 403', () => {
  const brand = makeBrand(db, admin);
  const c = client(app);
  const r = c.get('/orders');
  assert.equal(r.status, 303);
  assert.equal(r.headers.Location, '/login?next=%2Forders');
  c.login(brand.email);
  assert.equal(c.get('/cart').status, 403);
  assert.equal(c.get('/admin').status, 403);
  assert.equal(c.get('/brand').status, 200);
});

test('IDOR: shops and brands cannot see each other’s orders or invoices', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const other = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1 });
  const shop = makeRetailer(db, admin);
  const spy = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];

  const cs = client(app);
  cs.login(spy.email);
  assert.equal(cs.get(`/orders/${id}`).status, 404);
  assert.equal(cs.get(`/invoices/${id}`).status, 404);
  assert.equal(cs.post(`/orders/${id}/cancel`, {}, { csrfFrom: '/shop' }).status, 404);

  const cb = client(app);
  cb.login(other.email);
  assert.equal(cb.get(`/brand/orders/${id}`).status, 404);
  assert.equal(cb.post(`/brand/orders/${id}/accept`, {}, { csrfFrom: '/brand' }).status, 404);
  assert.equal(cb.get(`/brand/products/${p.id}/edit`).status, 404);

  const owner = client(app);
  owner.login(brand.email);
  assert.equal(owner.get(`/brand/orders/${id}`).status, 200);
  assert.equal(owner.post(`/brand/orders/${id}/accept`, {}, { csrfFrom: '/brand' }).status, 303);
});

test('HTML output is escaped (stored XSS via shop name / note)', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, name: '<img src=x onerror=alert(1)>' });
  const shop = makeRetailer(db, admin);
  db.prepare('UPDATE retailers SET shop_name = ? WHERE id = ?').run('<script>alert(1)</script>', shop.retailer.id);
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60', note: '"><svg onload=alert(2)>' }).orderIds[0];
  const cb = client(app);
  cb.login(brand.email);
  const body = cb.get(`/brand/orders/${id}`).body;
  assert.ok(!body.includes('<script>alert(1)</script>'));
  assert.ok(body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!body.includes('<svg onload'));
  assert.ok(!body.includes('<img src=x'));
});

test('end-to-end over HTTP: browse, cart, checkout, ship, invoice, pay', () => {
  const brand = makeBrand(db, admin, { state: '08', min: 3000 });
  const p = makeProduct(db, brand, { wholesale: 350, mrp: 799, gst: 5, pack: 4, stock: 100, name: 'Cushion cover' });
  const shop = makeRetailer(db, admin, { state: '27' });
  const cs = client(app);
  cs.login(shop.email);
  assert.match(cs.get('/shop').body, /Cushion cover/);
  assert.match(cs.get('/shop?q=cushion').body, /1 product/);
  assert.match(cs.get(`/products/${p.id}`).body, /54% margin/);

  const t = cs.csrf(`/products/${p.id}`);
  let r = cs.req('POST', '/cart/add', { _csrf: t, product_id: String(p.id), qty: '3' }, { referer: `http://localhost:3000/products/${p.id}` });
  assert.equal(r.status, 303);
  assert.equal(r.headers.Location, `/products/${p.id}`);
  assert.match(cs.get(`/products/${p.id}`).body, /packs of 4/);
  r = cs.req('POST', '/cart/add', { _csrf: t, product_id: String(p.id), qty: '20' });
  assert.match(cs.get('/cart').body, /Place 1 order/);
  r = cs.post('/checkout', { terms: 'net60' }, { csrfFrom: '/cart' });
  assert.equal(r.status, 303);
  const orderId = Number(r.headers.Location.split('/').pop());
  assert.match(cs.get(`/orders/${orderId}`).body, /Invoice is issued when the brand ships/);

  const cb = client(app);
  cb.login(brand.email);
  assert.match(cb.get('/brand').body, /To act on/);
  r = cb.post(`/brand/orders/${orderId}/ship`, { courier: 'Delhivery', tracking: 'DLV-998877' }, { csrfFrom: `/brand/orders/${orderId}` });
  assert.equal(r.status, 303);
  const inv = cb.get(`/invoices/${orderId}`);
  assert.equal(inv.status, 200);
  assert.match(inv.body, /Tax invoice/);
  assert.match(inv.body, /IGST/);
  assert.match(inv.body, /₹7,350/);

  assert.match(cs.get('/notifications').body, /has shipped via Delhivery/);
  r = cs.post(`/orders/${orderId}/pay`, {}, { csrfFrom: `/orders/${orderId}` });
  assert.equal(r.status, 303);
  assert.match(cs.get(`/orders/${orderId}`).body, /Paid on/);
});

test('business-rule errors on POST redirect back with a flash message', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 6 });
  const shop = makeRetailer(db, admin);
  const c = client(app);
  c.login(shop.email);
  const t = c.csrf(`/products/${p.id}`);
  const r = c.req('POST', '/cart/add', { _csrf: t, product_id: String(p.id), qty: '5' }, { referer: `http://localhost:3000/products/${p.id}` });
  assert.equal(r.status, 303);
  assert.equal(r.headers.Location, `/products/${p.id}`);
  const page = c.get(`/products/${p.id}`).body;
  assert.match(page, /flash-error/);
  assert.match(page, /packs of 6/);
  // flash is shown once
  assert.doesNotMatch(c.get(`/products/${p.id}`).body, /flash-error/);
});

test('signup over HTTP keeps values on error and never echoes the password', () => {
  const c = client(app);
  const t = c.csrf('/signup/retailer');
  const r = c.req('POST', '/signup/retailer', {
    _csrf: t,
    name: 'Asha',
    email: 'asha@shop.in',
    phone: '9876543210',
    password: 'topsecret99',
    shop_name: 'Asha Gifts',
    shop_type: 'Gift shop',
    address: '12 MG Road, Camp',
    city: 'Pune',
    pincode: '411001',
    gstin: '27ABCDE1234F1Z9',
  });
  assert.equal(r.status, 400);
  assert.match(r.body, /checksum/);
  assert.match(r.body, /Asha Gifts/);
  assert.doesNotMatch(r.body, /topsecret99/);
});

test('referral link sets Direct attribution through signup', () => {
  const brand = makeBrand(db, admin);
  const code = db.prepare('SELECT referral_code FROM brands WHERE id = ?').get(brand.brand.id).referral_code;
  const c = client(app);
  const r = c.get(`/r/${code}`);
  assert.match(r.headers.Location, /^\/brands\/[a-z0-9-]+\?invite=/);
  assert.match(c.get(r.headers.Location).body, /invited you to Thokly/);
  assert.match(c.get('/signup/retailer').body, /You were invited by/);
  const t = c.csrf('/signup/retailer');
  const s = c.req('POST', '/signup/retailer', {
    _csrf: t, name: 'Ravi', email: 'ravi@shop.in', phone: '9876543210', password: 'longenough1', shop_name: 'Ravi Store', shop_type: 'Boutique',
    address: '5 Park Street Kolkata', city: 'Kolkata', pincode: '700016', gstin: '', udyam: 'UDYAM-WB-10-0001234', state_code: '19',
  });
  assert.equal(s.status, 303);
  const row = db.prepare("SELECT referred_by_brand_id FROM retailers WHERE shop_name = 'Ravi Store'").get();
  assert.equal(row.referred_by_brand_id, brand.brand.id);
});

test('admin can approve KYC and record payments; others cannot', () => {
  const shop = makeRetailer(db, admin, { approve: false });
  const ca = client(app);
  ca.login(admin.email);
  assert.match(ca.get('/admin/kyc').body, new RegExp(shop.retailer.shop_name));
  const r = ca.post(`/admin/retailers/${shop.retailer.id}/approve`, { limit: '40000', check_name: '1', check_address: '1', check_phone: '1' }, { csrfFrom: '/admin/kyc' });
  assert.equal(r.status, 303);
  assert.equal(db.prepare('SELECT credit_limit_paise FROM retailers WHERE id = ?').get(shop.retailer.id).credit_limit_paise, 40000_00);
  // Without all three checks the limit is capped at ₹10,000.
  const other = makeRetailer(db, admin, { approve: false });
  ca.post(`/admin/retailers/${other.retailer.id}/approve`, { limit: '40000', check_name: '1' }, { csrfFrom: '/admin/kyc' });
  assert.equal(db.prepare('SELECT credit_limit_paise FROM retailers WHERE id = ?').get(other.retailer.id).credit_limit_paise, 10000_00);
  const cs = client(app);
  cs.login(shop.email);
  assert.equal(cs.post(`/admin/retailers/${shop.retailer.id}/approve`, { limit: '900000' }, { csrfFrom: '/shop' }).status, 403);
});

test('unknown routes 404, wrong method 405', () => {
  const c = client(app);
  assert.equal(c.get('/definitely-not-here').status, 404);
  assert.equal(c.req('GET', '/logout').status, 405);
});

test('change password: wrong current rejected, success signs out other devices', () => {
  const shop = makeRetailer(db, admin);
  const phone = client(app);
  phone.login(shop.email);
  const laptop = client(app);
  laptop.login(shop.email);
  let r = laptop.post('/account/password', { current: 'nope-nope', password: 'brand-new-pass', confirm: 'brand-new-pass' }, { csrfFrom: '/account/password' });
  assert.equal(r.status, 400);
  assert.match(r.body, /current password is not correct/);
  r = laptop.post('/account/password', { current: PW, password: 'brand-new-pass', confirm: 'brand-new-pas' }, { csrfFrom: '/account/password' });
  assert.match(r.body, /do not match/);
  r = laptop.post('/account/password', { current: PW, password: 'brand-new-pass', confirm: 'brand-new-pass' }, { csrfFrom: '/account/password' });
  assert.equal(r.status, 303);
  assert.equal(laptop.get('/shop').status, 200); // this device stays in
  assert.equal(phone.get('/shop').status, 303); // other device signed out
  const fresh = client(app);
  assert.equal(fresh.login(shop.email, PW).status, 401);
  assert.equal(fresh.login(shop.email, 'brand-new-pass').status, 303);
});

test('support and sharing links are present and safe', () => {
  const brand = makeBrand(db, admin);
  const cb = client(app);
  cb.login(brand.email);
  const dash = cb.get('/brand').body;
  assert.match(dash, /href="https:\/\/wa\.me\/\?text=[^"]+"/);
  assert.match(dash, /rel="noopener noreferrer"/);
  assert.match(cb.get('/').body + dash, /wa\.me\/\d+\?text=/);
});
