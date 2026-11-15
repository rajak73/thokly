// Regression tests for the security review findings.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { config } from '../src/config.js';
import { clock } from '../src/lib/dates.js';
import { createServer, assertNoDemoAdmin } from '../src/server.js';
import { TokenBucket } from '../src/lib/ratelimit.js';
import { loginThrottled, recordLoginFailure } from '../src/lib/auth.js';
import { createAdmin, notify } from '../src/services/accounts.js';
import { DEMO_PASSWORD } from '../src/seed.js';
import { freshDb, makeAdmin, makeBrand, makeRetailer, client, appFor, PW } from './helpers.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

/** Drive the real http request listener with fake req/res objects (no sockets needed). */
function serverRequest(server, { method = 'GET', url, headers = {}, body = '' }) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    Object.assign(req, { method, url, headers, socket: { remoteAddress: '9.9.9.9' }, destroy() {} });
    const res = {
      headersSent: false,
      status: 0,
      headers: {},
      writeHead(s, h) {
        // Mirror Node's validation that crashed the old server on non-Latin-1 Location headers.
        for (const v of Object.values(h || {})) for (const x of [].concat(v)) if (/[^\t\x20-\x7e\x80-\xff]/.test(String(x))) throw new TypeError('ERR_INVALID_CHAR');
        this.status = s;
        this.headers = h;
        this.headersSent = true;
      },
      end(b) {
        resolve({ status: this.status, headers: this.headers, body: b });
      },
      destroy() {
        resolve({ status: -1 });
      },
    };
    server.listeners('request')[0](req, res);
    process.nextTick(() => {
      if (body) req.emit('data', Buffer.from(body));
      req.emit('end');
    });
  });
}

test('static paths can never crash the server (directory, dot segments, traversal)', async () => {
  const server = createServer(app);
  for (const url of ['/static//', '/static/./', '/static/x/../', '/static/', '/static/../package.json', '/static/%2e%2e/src/config.js']) {
    const r = await serverRequest(server, { url });
    assert.equal(r.status, 404, url);
  }
  const css = await serverRequest(server, { url: '/static/styles.css' });
  assert.equal(css.status, 200);
  assert.match(css.headers['Content-Type'], /text\/css/);
});

test('non-ASCII or tab-smuggled next= is neutralised (no crash, no open redirect)', async () => {
  const shop = makeRetailer(db, admin);
  const c = client(app);
  for (const next of ['/€', '/😀/x', '/\t/evil.example', '/%09/evil.example', '/\\evil.example', '//evil.example']) {
    const c2 = client(app);
    const t = c2.csrf('/login');
    const r = c2.req('POST', '/login', { _csrf: t, email: shop.email, password: PW, next });
    assert.equal(r.status, 303, next);
    const loc = r.headers.Location;
    assert.match(loc, /^\/[\x21-\x7e]*$/, `Location must be a local ASCII path: ${JSON.stringify(loc)}`);
    assert.ok(!loc.startsWith('//'), loc);
  }
  void c;
  // Through the real server listener too
  const server = createServer(app);
  const login = client(app);
  const t = login.csrf('/login');
  const cookie = Object.entries(login.jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const r = await serverRequest(server, {
    method: 'POST',
    url: '/login',
    headers: { host: 'localhost:3000', cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: t, email: shop.email, password: PW, next: '/€' }).toString(),
  });
  assert.equal(r.status, 303);
});

test('prototype-chain keys in filters are ignored, not 500s', () => {
  const shop = makeRetailer(db, admin);
  const c = client(app);
  c.login(shop.email);
  for (const k of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(c.get(`/shop?sort=${k}`).status, 200, k);
    assert.equal(c.get(`/shop?cat=${k}`).status, 200, k);
    assert.equal(c.get(`/brands?cat=${k}`).status, 200, k);
  }
});

test('password hashing is rate-limited per client IP', () => {
  const c = client(app, { ip: '7.7.7.7' });
  let last;
  for (let i = 0; i < 14; i++) last = c.login(`nobody${i}@t.in`, 'wrong-password');
  assert.equal(last.status, 429);
  const other = client(app, { ip: '7.7.7.8' });
  assert.equal(other.login('nobody@t.in', 'wrong-password').status, 401);
});

test('token bucket refills and evicts least-recently-used keys without resetting active ones', () => {
  const b = new TokenBucket({ capacity: 2, refillPerSec: 1, maxKeys: 3 });
  assert.equal(b.take('a'), true);
  assert.equal(b.take('a'), true);
  assert.equal(b.take('a'), false);
  clock.set(new Date(clock.now().getTime() + 1000));
  assert.equal(b.take('a'), true);
  for (const k of ['x', 'y', 'z']) b.take(k);
  assert.ok(b.buckets.size <= 3);
});

test('login lockouts survive key flooding and also apply per account across IPs', () => {
  const email = `victim-${Date.now()}@t.in`;
  for (let i = 0; i < 8; i++) recordLoginFailure('1.1.1.1', email);
  assert.equal(loginThrottled('1.1.1.1', email), 'ip');
  for (let i = 0; i < 10_050; i++) recordLoginFailure(`10.${i}`, `junk${i}@t.in`);
  assert.equal(loginThrottled('1.1.1.1', email), 'ip'); // old code cleared everything at 10,000 keys
  for (let i = 0; i < 30; i++) recordLoginFailure(`20.0.0.${i}`, email);
  assert.equal(loginThrottled('99.99.99.99', email), 'account');
});

test('cross-site POSTs are rejected via Sec-Fetch-Site', () => {
  const shop = makeRetailer(db, admin);
  const c = client(app);
  c.login(shop.email);
  const t = c.csrf('/shop');
  assert.equal(c.req('POST', '/logout', { _csrf: t }, { 'sec-fetch-site': 'cross-site' }).status, 403);
  assert.equal(c.req('POST', '/logout', { _csrf: t }, { 'sec-fetch-site': 'same-origin' }).status, 303);
});

test('viewing notifications does not change state (no GET side effects)', () => {
  const shop = makeRetailer(db, admin);
  notify(db, shop.id, 'Payment due soon', '/account');
  const c = client(app);
  c.login(shop.email);
  c.get('/notifications');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(shop.id).n > 0, true);
  c.post('/notifications/read', {}, { csrfFrom: '/notifications' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(shop.id).n, 0);
});

test('referral: first invite wins; invite code is visible and removable at signup', () => {
  const b1 = makeBrand(db, admin);
  const b2 = makeBrand(db, admin);
  const code = (b) => db.prepare('SELECT referral_code FROM brands WHERE id = ?').get(b.brand.id).referral_code;
  const c = client(app);
  c.get(`/r/${code(b1)}`);
  c.get(`/r/${code(b2)}`); // a second (e.g. forced) link must not overwrite the first
  const page = c.get('/signup/retailer').body;
  assert.match(page, new RegExp(`value="${code(b1)}"`));
  // Clearing the field means no attribution at all
  const t = c.csrf('/signup/retailer');
  c.req('POST', '/signup/retailer', {
    _csrf: t, name: 'N', email: 'nofollow@shop.in', phone: '9876543210', password: 'longenough1', shop_name: 'No Invite Store', shop_type: 'Boutique',
    address: '5 Park Street Kolkata', city: 'Kolkata', pincode: '700016', gstin: '', udyam: 'UDYAM-WB-10-0004321', state_code: '19', invite_code: '',
  });
  const r = db.prepare("SELECT id, referred_by_brand_id FROM retailers WHERE shop_name = 'No Invite Store'").get();
  assert.equal(r.referred_by_brand_id, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM brand_retailer_links WHERE retailer_id = ?').get(r.id).n, 0);
});

test('existing shops can accept an invite only for brands they have never ordered from', () => {
  const brand = makeBrand(db, admin);
  const shop = makeRetailer(db, admin);
  const code = db.prepare('SELECT referral_code, slug FROM brands WHERE id = ?').get(brand.brand.id);
  const c = client(app);
  c.login(shop.email);
  const r = c.get(`/r/${code.referral_code}`);
  assert.equal(r.headers.Location, `/brands/${code.slug}?invite=${code.referral_code}`);
  assert.match(c.get(r.headers.Location).body, /Accept invite/);
  c.post('/invites/accept', { code: code.referral_code }, { csrfFrom: r.headers.Location });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM brand_retailer_links WHERE retailer_id = ? AND brand_id = ?').get(shop.retailer.id, brand.brand.id).n, 1);
});

test('a non-demo server refuses to start while an admin has the demo password', () => {
  const saved = config.demo;
  try {
    config.demo = false;
    assert.doesNotThrow(() => assertNoDemoAdmin(db));
    createAdmin(db, { email: 'demoadmin@t.in', name: 'Demo', password: DEMO_PASSWORD });
    assert.throws(() => assertNoDemoAdmin(db), /demo password/);
    config.demo = true;
    assert.doesNotThrow(() => assertNoDemoAdmin(db));
  } finally {
    config.demo = saved;
  }
});

test('edge cases: HEAD works, 405 carries Allow, // paths are not protocol-relative, stale session redirects to login', () => {
  const shop = makeRetailer(db, admin);
  const c = client(app);
  assert.equal(c.req('HEAD', '/').status, 200);
  const r = c.req('PUT', '/login');
  assert.equal(r.status, 405);
  assert.match(r.headers.Allow, /GET/);
  assert.match(r.headers.Allow, /POST/);
  c.login(shop.email);
  assert.equal(c.get('//brand/orders').status, 404); // not silently /orders
  // Session dies (e.g. password changed elsewhere) while a form is open
  const t = c.csrf('/shop');
  db.prepare('DELETE FROM sessions').run();
  const s = c.req('POST', '/cart/add', { _csrf: t, product_id: '1', qty: '1' }, { referer: 'http://localhost:3000/shop' });
  assert.equal(s.status, 303);
  assert.match(s.headers.Location, /^\/login\?next=%2Fshop/);
});

test('edge cases: invisible/bidi characters are stripped; emoji are never cut in half', async () => {
  const { clean, normCity } = await import('../src/services/accounts.js');
  assert.equal(clean('Gift‮Box​'), 'GiftBox');
  assert.equal(clean('line1\r\nline2'), 'line1\nline2');
  assert.equal(clean('😀😀😀', 2), '😀😀');
  assert.equal(clean('क्ष‍'), 'क्ष‍'); // ZWJ kept for Indic scripts
  assert.equal(normCity('  pune  '), 'Pune');
  assert.equal(normCity('NEW delhi'), 'New Delhi');
});

test('edge cases: huge prices are rejected; pagination clamps; invalid filters are ignored', async () => {
  const { listProducts, parseFilters } = await import('../src/services/catalog.js');
  const brand = makeBrand(db, admin, { min: 1000 });
  const { makeProduct } = await import('./helpers.js');
  assert.throws(() => makeProduct(db, brand, { wholesale: 2_000_000, mrp: 9_000_000 }), /₹10,00,000/);
  makeProduct(db, brand, { pack: 1 });
  const res = listProducts(db, parseFilters(new URLSearchParams('page=500&min_margin=7&max_min=123')));
  assert.equal(res.rows.length, 1);
  const f = parseFilters(new URLSearchParams('min_margin=7&max_min=123'));
  assert.equal(f.minMargin, 0);
  assert.equal(f.maxMin, null);
});
