// Launch readiness: production settings are checked before the server starts for real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { productionConfigProblems } from '../src/config.js';
import { makeGstin } from '../src/lib/gstin.js';

const good = {
  THOKLY_GSTIN: makeGstin('29', 'AAICT1234K'),
  THOKLY_STATE_CODE: '29',
  THOKLY_LEGAL_NAME: 'Thokly Commerce Private Limited',
  THOKLY_ADDRESS: '2nd Floor, 12 MG Road, Bengaluru 560001',
  THOKLY_PAY_UPI: 'thokly.collect@hdfcbank',
  THOKLY_PAY_ACCOUNT_NAME: 'Thokly Commerce Private Limited',
  THOKLY_PAY_ACCOUNT_NO: '50200012345678',
  THOKLY_PAY_IFSC: 'HDFC0001234',
  THOKLY_GRIEVANCE_NAME: 'A. Sharma',
  THOKLY_GRIEVANCE_EMAIL: 'grievance@example.in',
  THOKLY_GRIEVANCE_PHONE: '+91 80 1234 5678',
  THOKLY_SUPPORT_WA: '919812345678',
  THOKLY_SUPPORT_EMAIL: 'help@example.in',
  PUBLIC_URL: 'https://thokly.example.in',
  THOKLY_JURISDICTION: 'Bengaluru',
  THOKLY_WA_PROVIDER: 'off',
};

test('a complete production configuration passes', async () => {
  assert.deepEqual(await productionConfigProblems(good), []);
});

test('missing or placeholder business details are named in plain words', async () => {
  const problems = await productionConfigProblems({
    ...good,
    THOKLY_GSTIN: '29AAICT1234K1Z0', // bad check digit
    THOKLY_PAY_ACCOUNT_NO: '000000000000',
    THOKLY_PAY_IFSC: 'ICIC0000000',
    THOKLY_GRIEVANCE_NAME: '',
    PUBLIC_URL: 'http://thokly.example.in',
    THOKLY_SIMULATE_PAYMENTS: '1',
  });
  const text = problems.join('\n');
  for (const re of [/THOKLY_GSTIN is not a valid GSTIN/, /THOKLY_PAY_ACCOUNT_NO/, /THOKLY_PAY_IFSC/, /THOKLY_GRIEVANCE_NAME is not set/, /PUBLIC_URL must be/, /THOKLY_SIMULATE_PAYMENTS/]) assert.match(text, re);
  assert.match((await productionConfigProblems({ ...good, THOKLY_STATE_CODE: '27' })).join(), /does not match/);
  assert.equal((await productionConfigProblems({})).length >= 14, true);
});

test('THOKLY_NET60=off: checkout refuses Net 60 and offers Pay now only', async () => {
  const { config } = await import('../src/config.js');
  const { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } = await import('./helpers.js');
  const { addToCart } = await import('../src/services/cart.js');
  const { checkout } = await import('../src/services/orders.js');
  const db = freshDb();
  const admin = makeAdmin(db);
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  config.net60 = false;
  try {
    assert.throws(() => checkout(db, shop.retailer.id, { terms: 'net60' }), /not available yet/);
    const c = client(appFor(db));
    c.login(shop.email);
    const cart = c.get('/cart').body;
    assert.doesNotMatch(cart, /value="net60"/); // only Pay now is offered
    assert.match(cart, /name="terms" value="upfront"/);
    assert.equal(checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds.length, 1);
  } finally {
    config.net60 = true;
  }
});

test('THOKLY_NET60=off: no page a shop or brand sees promises credit', async () => {
  const { config } = await import('../src/config.js');
  const { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } = await import('./helpers.js');
  const db = freshDb();
  const admin = makeAdmin(db);
  const brand = makeBrand(db, admin, { min: 1000 });
  makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin);
  const pending = makeRetailer(db, admin, { approve: false });
  config.net60 = false;
  try {
    const app = appFor(db);
    const promise = /Pay in 60 days|Order on Net 60|Net 60 credit;|provisional Net 60|60 days to pay|Net 60 is unlocked|on Net 60\b(?! credit\s*<\/h2>)/;
    const anon = client(app);
    for (const url of ['/', '/signup/retailer', '/signup/brand']) assert.doesNotMatch(anon.get(url).body, promise, url);
    const cs = client(app);
    cs.login(shop.email);
    for (const url of ['/shop', '/account', '/cart']) assert.doesNotMatch(cs.get(url).body, promise, url);
    const cp = client(app);
    cp.login(pending.email);
    assert.doesNotMatch(cp.get('/shop').body, promise);
    const cb = client(app);
    cb.login(brand.email);
    assert.doesNotMatch(cb.get('/brand').body, promise);
  } finally {
    config.net60 = true;
  }
});

test('self-service password reset by email: same reply for unknown emails, one-time link, 3 per hour', async () => {
  const { config } = await import('../src/config.js');
  const { freshDb, makeAdmin, makeRetailer, client, appFor } = await import('./helpers.js');
  const { processEmailOutbox } = await import('../src/services/outbox.js');
  const db = freshDb();
  const admin = makeAdmin(db);
  const shop = makeRetailer(db, admin);
  const before = config.email.provider;
  config.email.provider = 'log';
  try {
    const app = appFor(db);
    const c = client(app);
    assert.match(c.get('/forgot').body, /Email me a reset link/);
    const r = c.post('/forgot', { email: shop.email }, { csrfFrom: '/forgot' });
    assert.match(r.headers.Location, /\/forgot\?sent=1/);
    const unknown = c.post('/forgot', { email: 'nobody@nowhere.in' }, { csrfFrom: '/forgot' });
    assert.equal(unknown.headers.Location, r.headers.Location); // no account enumeration
    const mail = db.prepare('SELECT * FROM email_outbox').all();
    assert.equal(mail.length, 1);
    assert.equal(mail[0].to_email, shop.email);
    const link = /\/reset\/([A-Za-z0-9_-]+)/.exec(mail[0].body)[0];
    assert.equal(c.get(link).status, 200);
    const sent = [];
    await processEmailOutbox(db, async (m) => sent.push(m.to_email));
    assert.deepEqual(sent, [shop.email]);
    for (let i = 0; i < 4; i++) c.post('/forgot', { email: shop.email }, { csrfFrom: '/forgot' });
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM email_outbox').get().n <= 3); // at most 3 links an hour
    c.post('/forgot', { email: admin.email }, { csrfFrom: '/forgot' });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM email_outbox WHERE to_email = ?').get(admin.email).n, 0); // ops accounts reset only via create-admin
  } finally {
    config.email.provider = before;
  }
  const { productionConfigProblems } = await import('../src/config.js');
  assert.match((await productionConfigProblems({ ...good, THOKLY_EMAIL_PROVIDER: 'resend' })).join(), /THOKLY_EMAIL_KEY/);
  assert.match((await productionConfigProblems({ ...good, THOKLY_EMAIL_PROVIDER: 'log' })).join(), /prints password-reset links/);
});
