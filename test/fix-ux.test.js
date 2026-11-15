// UX review fixes (2026-11-14): a shop can cancel a late accepted order, Net 60 copy follows the switch, big photos are
// shrunk in the browser or get a real page back, failed forms keep what was typed, phone/PIN typed the Indian way,
// back links that ops and brands can open, one h1 per page, and a forgiving spreadsheet import.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { config, RULES } from '../src/config.js';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, acceptOrder, adjustOrder, shipOrder, markDelivered } from '../src/services/orders.js';
import { importProducts } from '../src/services/catalog.js';
import { issueCommissionInvoices } from '../src/services/commission.js';
import { createServer } from '../src/server.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-01T06:30:00Z');
  config.simulatePayments = true;
  config.net60 = true;
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => {
  clock.set(null);
  config.simulatePayments = true;
  config.net60 = true;
});

const REF = (path) => ({ referer: `http://localhost:3000${path}` });
/** POST like a browser from `page`: that page's CSRF token and Referer. */
const postFrom = (c, page, action, form) => c.post(action, form, { csrfFrom: page, headers: REF(page) });
const follow = (c, res) => c.get(res.headers.Location.split('#')[0]).body;
const status = (id) => db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status;
const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** The HTML of the first form posting to `action`. */
function formHtml(body, action) {
  const i = body.indexOf(`action="${action}"`);
  assert.ok(i >= 0, `no form posting to ${action}`);
  return body.slice(body.lastIndexOf('<form', i), body.indexOf('</form>', i) + 7);
}
const tagOf = (html, name) => new RegExp(`<(?:input|textarea)[^>]*\\sname="${name}"[^>]*>`).exec(html)?.[0];
/** The value of the input named `name`, decoded ('' when it has none). */
function val(html, name) {
  const tag = tagOf(html, name);
  assert.ok(tag, `no field ${name}`);
  const v = /\svalue="([^"]*)"/.exec(tag);
  return v ? decode(v[1]) : '';
}
/** Everything a browser would send from this form as rendered (first radio, selected or first option, checkboxes ticked). */
function formValues(html) {
  const out = {};
  for (const [tag] of html.matchAll(/<input[^>]*>/g)) {
    const name = /\sname="([^"]+)"/.exec(tag)?.[1];
    const type = /\stype="([^"]+)"/.exec(tag)?.[1] || 'text';
    if (!name || name === '_csrf' || type === 'file' || ((type === 'radio' || type === 'checkbox') && name in out && !/\schecked\b/.test(tag))) continue;
    out[name] = decode(/\svalue="([^"]*)"/.exec(tag)?.[1] ?? (type === 'checkbox' ? 'on' : ''));
  }
  for (const m of html.matchAll(/<textarea[^>]*\sname="([^"]+)"[^>]*>([^<]*)<\/textarea>/g)) out[m[1]] = decode(m[2]);
  for (const m of html.matchAll(/<select[^>]*\sname="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const opt = /<option value="([^"]*)"[^>]*\sselected/.exec(m[2]) || /<option value="([^"]*)"/.exec(m[2]);
    if (opt) out[m[1]] = decode(opt[1]);
  }
  return out;
}
const backlink = (body) => /<a class="backlink" href="([^"]+)"/.exec(body)?.[1];

/** A Net 60 shop order from one brand, accepted (and optionally shipped and delivered). */
function order({ brand, shop, qty = 6, ship = false, deliver = false, tracking = 'D7788990' }) {
  const p = makeProduct(db, brand, { wholesale: 500, mrp: 999, pack: 1, stock: 100 });
  addToCart(db, shop.retailer.id, p.id, qty);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  acceptOrder(db, brand.brand, brand.id, id);
  if (ship) shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking });
  if (deliver) markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id, userId: shop.id }, id);
  return id;
}

test('#3 a shop can cancel an accepted order once dispatch is 2 days late; a part-ship notice says how to cancel', () => {
  const brand = makeBrand(db, admin, { min: 1000, lead: 3 });
  const p = makeProduct(db, brand, { wholesale: 500, mrp: 999, pack: 1, stock: 50 });
  const q = makeProduct(db, brand, { wholesale: 400, mrp: 899, pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  addToCart(db, shop.retailer.id, p.id, 4);
  addToCart(db, shop.retailer.id, q.id, 4);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  acceptOrder(db, brand.brand, brand.id, id);
  const items = db.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY id').all(id);
  adjustOrder(db, brand.brand, brand.id, id, { reason: 'Only 1 runner left', [`qty_${items[1].id}`]: '1' });
  // An accepted order has no Cancel button yet, so the notice must not send the shop looking for one
  const note = db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC').get(shop.id).body;
  assert.match(note, /message Thokly support from the order page and we will cancel it\./);
  assert.doesNotMatch(note, /cancel (it )?from the order page/);

  const c = client(app, { ip: '10.9.0.1' });
  c.login(shop.email);
  const cancelForm = `action="/orders/${id}/cancel"`;
  assert.ok(!c.get(`/orders/${id}`).body.includes(cancelForm), 'on time: no Cancel');
  clock.set('2026-11-05T06:30:00Z'); // dispatch was due by 4 Nov; the 2-day grace runs to the end of 6 Nov
  let page = c.get(`/orders/${id}`).body;
  assert.match(page, /is late:<\/strong> dispatch was due by/);
  assert.ok(!page.includes(cancelForm), 'inside the grace: no Cancel yet');
  clock.set('2026-11-10T06:30:00Z');
  page = c.get(`/orders/${id}`).body;
  assert.ok(page.includes(cancelForm), 'past the grace: Cancel is offered');
  assert.match(page, /You can cancel this order now/);
  const r = postFrom(c, `/orders/${id}`, `/orders/${id}/cancel`, {});
  assert.equal(r.status, 303);
  assert.equal(status(id), 'cancelled');
});

test('#4 with Net 60 switched off, shop pages and the terms promise no credit; switched on, they do', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 500, mrp: 999, pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  const c = client(app, { ip: '10.9.1.1' });
  c.login(shop.email);
  const anon = client(app, { ip: '10.9.1.2' });

  config.net60 = false;
  const signup = anon.get('/signup/retailer').body;
  assert.doesNotMatch(signup, /Net 60 limit|Starts with a /);
  assert.match(signup, /GST-registered shops can claim input tax credit on their purchases/);
  assert.match(signup, />Returns terms</);
  const discover = c.get('/shop').body;
  assert.doesNotMatch(discover, /Credit &amp; account|Net 60 available/);
  assert.match(discover, /href="\/account"[^>]*>[^<]*(<[^>]+>[^<]*)*Account</);
  assert.match(c.get('/account').body, /<h1>Account<\/h1>/);
  const product = c.get(`/products/${p.id}`).body;
  assert.ok(product.includes(`Return unsold items up to ${RULES.returnWindowDays} days after delivery.`));
  assert.doesNotMatch(product, /payment due date on Net 60/);
  const terms = anon.get('/legal/terms').body;
  assert.match(terms, /<h2>4\. Payment<\/h2>/);
  assert.doesNotMatch(terms, /Net 60 terms within their credit limit/);

  config.net60 = true;
  assert.match(anon.get('/signup/retailer').body, /Net 60 limit/);
  assert.match(c.get('/shop').body, /Credit &amp; account/);
  assert.match(c.get('/account').body, /<h1>Credit &amp; account<\/h1>/);
  assert.match(anon.get('/legal/terms').body, /4\. Payment and Net 60 credit/);
});

test('#5 the product photo is shrunk in the browser, and an upload over the server limit gets a page with a way back', async () => {
  const brand = makeBrand(db, admin, {});
  const c = client(app, { ip: '10.9.2.1' });
  c.login(brand.email);
  const form = c.get('/brand/products/new').body;
  assert.match(form, /<input id="image"[^>]*data-shrink-photos/);
  const csrf = /name="_csrf" value="([^"]+)"/.exec(form)[1];
  const boundary = '----thoklyux';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrf}\r\n--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="IMG_20261114.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
    Buffer.alloc(config.maxUploadBytes + 512 * 1024, 7),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const cookie = Object.entries(c.jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
  const server = createServer(app);
  const out = await new Promise((resolve) => {
    const req = Readable.from([body]);
    Object.assign(req, { method: 'POST', url: '/brand/products', headers: { host: 'localhost:3000', cookie, 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length) }, socket: { remoteAddress: '127.0.0.1' } });
    req.destroy = () => {};
    const res = { headersSent: false, status: 0, headers: {}, writeHead(s, h) { this.status = s; this.headers = h; this.headersSent = true; }, end(b) { resolve({ status: this.status, headers: this.headers, body: String(b ?? '') }); }, destroy() {} };
    server.emit('request', req, res);
  });
  server.close?.();
  assert.equal(out.status, 413);
  assert.match(out.headers['Content-Type'], /^text\/html/);
  assert.match(out.body, /^<!doctype html>/i);
  assert.match(out.body, /That file is too large/);
  assert.match(out.body, /Go back/);
});

test('#6 a shop form that fails keeps what was typed, for that form and that visit only, never a password or the CSRF token', () => {
  config.simulatePayments = false;
  const brand = makeBrand(db, admin, { min: 1000 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  const id = order({ brand, shop, ship: true, deliver: true });
  const c = client(app, { ip: '10.9.3.1' });
  c.login(shop.email);

  // Refund details: the confirmation differs by one digit
  let res = postFrom(c, '/account', '/account/refund-account', { refund_upi: '', refund_account_name: 'Aditi Kulkarni', refund_account_no: '5010 0123 4567 89', refund_account_confirm: '50100123456788', refund_ifsc: 'hdfc0001234', password: 'Not-kept-1', current: 'Not-kept-2' });
  assert.equal(res.status, 303);
  const kept = JSON.parse(db.prepare('SELECT flash FROM sessions WHERE flash IS NOT NULL').get().flash).form;
  assert.equal(kept.action, '/account/refund-account');
  for (const k of ['password', 'current', '_csrf']) assert.ok(!(k in kept.values), `${k} must not be kept`);
  let page = follow(c, res);
  let f = formHtml(page, '/account/refund-account');
  assert.equal(val(f, 'refund_account_name'), 'Aditi Kulkarni');
  assert.equal(val(f, 'refund_account_no'), '5010 0123 4567 89');
  assert.equal(val(f, 'refund_ifsc'), 'hdfc0001234');
  assert.ok(!page.includes('Not-kept'));
  assert.equal(val(formHtml(page, '/account/profile'), 'address'), db.prepare('SELECT address FROM retailers WHERE id = ?').get(shop.retailer.id).address, 'other forms show what is saved');
  assert.equal(val(formHtml(c.get('/account').body, '/account/refund-account'), 'refund_account_name'), '', 'shown once');

  // "I've paid" dated tomorrow: the report opens again as typed
  res = postFrom(c, `/orders/${id}`, `/orders/${id}/payment-claim`, { amount: '3,150', method: 'neft', reference: 'HDFCN52026110199887', paid_on: '2026-11-02' });
  page = follow(c, res);
  assert.match(page, /<details class="claim mt-10" open/);
  f = formHtml(page, `/orders/${id}/payment-claim`);
  assert.equal(val(f, 'amount'), '3,150');
  assert.equal(val(f, 'reference'), 'HDFCN52026110199887');
  assert.match(f, /<option value="neft" selected>/);

  // Free return of more than was delivered
  const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id).id;
  res = postFrom(c, `/orders/${id}`, `/orders/${id}/return`, { reason: 'Did not sell in my shop', [`qty_${item}`]: '60' });
  f = formHtml(follow(c, res), `/orders/${id}/return`);
  assert.equal(val(f, 'reason'), 'Did not sell in my shop');
  assert.equal(val(f, `qty_${item}`), '60');

  // Profile with a PIN that is too short
  res = postFrom(c, '/account', '/account/profile', { owner_name: 'Aditi Kulkarni', address: 'Shop 4, Lane 6, North Main Road', city: 'Pune', pincode: '4110' });
  f = formHtml(follow(c, res), '/account/profile');
  assert.equal(val(f, 'address'), 'Shop 4, Lane 6, North Main Road');
  assert.equal(val(f, 'pincode'), '4110');
});

test('#6 the ship form keeps courier, AWB and e-way bill after an error', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1450, mrp: 2999, gst: 5, pack: 1, stock: 100, hsn: '7418' });
  const shop = makeRetailer(db, admin, { limit: 100000 });
  addToCart(db, shop.retailer.id, p.id, 40); // above ₹50,000: needs an e-way bill
  const id = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0];
  acceptOrder(db, brand.brand, brand.id, id);
  const c = client(app, { ip: '10.9.4.1' });
  c.login(brand.email);
  const res = postFrom(c, `/brand/orders/${id}`, `/brand/orders/${id}/ship`, { courier: 'Delhivery', tracking: 'DL123456789', ewaybill: '1234' });
  assert.equal(res.status, 303);
  const f = formHtml(follow(c, res), `/brand/orders/${id}/ship`);
  assert.equal(val(f, 'courier'), 'Delhivery');
  assert.equal(val(f, 'tracking'), 'DL123456789');
  assert.equal(val(f, 'ewaybill'), '1234');
  assert.equal(status(id), 'accepted');
});

test('#9 phone numbers and PIN codes typed the Indian way are accepted', () => {
  const anon = client(app, { ip: '10.9.5.1' });
  const sf = formHtml(anon.get('/signup/retailer').body, '/signup/retailer');
  assert.match(tagOf(sf, 'phone'), /inputmode="tel"/);
  assert.ok(Number(/maxlength="(\d+)"/.exec(tagOf(sf, 'phone'))[1]) >= '+91 98765 43210'.length);
  assert.ok(Number(/maxlength="(\d+)"/.exec(tagOf(sf, 'pincode'))[1]) >= '411 001'.length);
  const form = { ...formValues(sf), name: 'Aditi Kulkarni', phone: '+91 98765 43210', email: 'aditi@giftshop.in', shop_name: 'Aditi Gifts', shop_type: 'Gift shop', address: 'Shop 1, Main Road, Camp', city: 'Pune', pincode: '411 001', gstin: '', udyam: 'UDYAM-MH-26-0012345', state_code: '27' };
  for (const k of Object.keys(form)) if (/password|confirm/.test(k)) form[k] = 'longenough1';
  const res = postFrom(anon, '/signup/retailer', '/signup/retailer', form);
  assert.equal(res.status, 303, res.body.slice(0, 300));
  assert.equal(db.prepare('SELECT pincode FROM retailers WHERE shop_name = ?').get('Aditi Gifts').pincode, '411001');
  assert.match(JSON.stringify(db.prepare('SELECT * FROM users WHERE email = ?').get('aditi@giftshop.in')), /"9876543210"/);

  const shop = makeRetailer(db, admin, {});
  const c = client(app, { ip: '10.9.5.2' });
  c.login(shop.email);
  assert.equal(postFrom(c, '/account', '/account/profile', { owner_name: 'Aditi Kulkarni', address: 'Shop 4, Lane 6, North Main Road', city: 'Pune', pincode: '411 004' }).status, 303);
  assert.equal(db.prepare('SELECT pincode FROM retailers WHERE id = ?').get(shop.retailer.id).pincode, '411004');

  const brand = makeBrand(db, admin, {});
  const cb = client(app, { ip: '10.9.5.3' });
  cb.login(brand.email);
  const pf = formHtml(cb.get('/brand/settings').body, '/brand/pickup');
  assert.ok(Number(/maxlength="(\d+)"/.exec(tagOf(pf, 'pickup_pincode'))[1]) >= 7);
  const r = postFrom(cb, '/brand/settings', '/brand/pickup', { ...formValues(pf), pickup_pincode: '110 020' });
  assert.equal(r.status, 303);
  assert.equal(db.prepare('SELECT pickup_pincode FROM brands WHERE id = ?').get(brand.brand.id).pickup_pincode, '110020');
});

test('#10 ops and brands get back links to pages they can open', () => {
  clock.set('2026-10-20T06:30:00Z');
  const brand = makeBrand(db, admin, { min: 1000 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  const id = order({ brand, shop, ship: true, deliver: true });
  makeProduct(db, brand, { sku: 'DIYA-1', name: 'Brass diya' });
  clock.set('2026-11-02T05:00:00Z');
  assert.equal(issueCommissionInvoices(db, '2026-10'), 1);
  const inv = db.prepare('SELECT id FROM commission_invoices').get().id;
  const ca = client(app, { ip: '10.9.6.1' });
  ca.login(admin.email);
  const cb = client(app, { ip: '10.9.6.2' });
  cb.login(brand.email);
  const cs = client(app, { ip: '10.9.6.3' });
  cs.login(shop.email);
  assert.equal(backlink(ca.get(`/invoices/${id}`).body), `/admin/orders/${id}`);
  assert.equal(backlink(ca.get(`/admin/commission-invoices/${inv}`).body), '/admin/commission-invoices');
  assert.equal(backlink(cb.get(`/brand/commission-invoices/${inv}`).body), '/brand/commission-invoices');
  assert.equal(ca.post('/admin/picks', { title: 'Diwali gifting', products: 'DIYA-1', active: '1' }, { csrfFrom: '/admin/picks' }).status, 303);
  assert.equal(backlink(ca.get('/picks/diwali-gifting').body), '/admin/picks');
  assert.equal(backlink(cb.get('/picks/diwali-gifting').body), '/brand');
  assert.equal(backlink(cs.get('/picks/diwali-gifting').body), '/shop');
});

test('#12 a monthly invoice bundle has one h1; the invite step is plain text until the brand is approved', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const shop = makeRetailer(db, admin, { limit: 50000 });
  order({ brand, shop, ship: true, tracking: 'D7788990' });
  order({ brand, shop, ship: true, tracking: 'D7788991' });
  const cs = client(app, { ip: '10.9.7.1' });
  cs.login(shop.email);
  const bundle = cs.get('/invoices/print?month=2026-11').body;
  assert.equal((bundle.match(/<h1[\s>]/g) || []).length, 1);
  assert.equal((bundle.match(/<h2 class="doc-type">/g) || []).length, 2);

  const pending = makeBrand(db, admin, { approve: false });
  const cp = client(app, { ip: '10.9.7.2' });
  cp.login(pending.email);
  const dash = cp.get('/brand').body;
  assert.match(dash, /Invite shops that already stock you <small class="muted">\(once your brand is approved\)<\/small>/);
  assert.ok(!dash.includes('href="#reflink"'));
  const fresh = makeBrand(db, admin, {});
  const cf = client(app, { ip: '10.9.7.3' });
  cf.login(fresh.email);
  assert.match(cf.get('/brand').body, /<a href="#reflink">Invite shops that already stock you<\/a>/);
});

test('the spreadsheet import takes category names, a lower-case unit and "5%" GST, and lists the choices for an unknown category', () => {
  const brand = makeBrand(db, admin, {});
  const row = (over = {}) => ({ name: 'Kantha throw', sku: 'KT-01', category: 'Textiles & Apparel', hsn: '6304', wholesale: '1150', gst_rate: '5%', mrp: '2499', case_pack: '1', stock: '30', uqc: 'nos', ...over });
  let out = importProducts(db, brand.brand, brand.id, [{ line: 2, data: row() }, { line: 3, data: row({ sku: 'DC-01', name: 'Diya set', category: 'home decor', gst_rate: '18.0' }) }]);
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.created, 2);
  const got = Object.fromEntries(db.prepare('SELECT * FROM products WHERE brand_id = ?').all(brand.brand.id).map((x) => [x.sku, [x.category, x.uqc, x.gst_rate_bp / 100]]));
  assert.deepEqual(got, { 'KT-01': ['textiles', 'NOS', 5], 'DC-01': ['home-decor', 'NOS', 18] });
  out = importProducts(db, brand.brand, brand.id, [{ line: 2, data: row({ sku: 'X-1', category: 'Furniture' }) }]);
  assert.equal(out.ok, false);
  assert.match(out.errors[0].message, /^Category "Furniture" is not one we use\. Use one of: home-decor \(Home & D/);
  out = importProducts(db, brand.brand, brand.id, [{ line: 2, data: row({ sku: 'X-2', uqc: 'boxes' }) }]);
  assert.match(out.errors[0].message, /^Unit \(uqc\) "BOXES" is not supported/);
});
