// Render key pages (as each demo user) to static HTML files for visual review/screenshots.
// Usage: node scripts/snapshots.js [outDir]
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { openDb } from '../src/db.js';
import { seedDemo, DEMO_PASSWORD } from '../src/seed.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';

// Snapshots show the demo experience.
config.demo = true;
config.simulatePayments = true;

const out = resolve(process.argv[2] || 'snapshots');
mkdirSync(out, { recursive: true });
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));

const db = openDb(':memory:');
seedDemo(db);
const app = createApp(db, { demo: true });
const jar = {};

function req(method, url, form) {
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
  const headers = { host: 'localhost:3000', cookie };
  if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
  const res = app({ method, url, headers, body: form ? new URLSearchParams(form).toString() : '', ip: '127.0.0.1' });
  for (const c of res.cookies) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    if (/Max-Age=0/.test(c)) delete jar[kv.slice(0, i)];
    else jar[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
  }
  return res;
}
const csrfOf = (h) => (h.match(/name="_csrf" value="([^"]+)"/) || [])[1];
function login(email) {
  for (const k of Object.keys(jar)) delete jar[k];
  const p = req('GET', '/login');
  req('POST', '/login', { _csrf: csrfOf(p.body), email, password: DEMO_PASSWORD });
}

const plan = [
  [null, [['landing', '/'], ['signup-shop', '/signup/retailer'], ['login', '/login'], ['privacy', '/legal/privacy']]],
  ['shop@thokly.in', [['shop-discover', '/shop'], ['shop-brand', '/brands/indigo-loom'], ['shop-product', '/products/1'], ['shop-orders', '/orders'], ['shop-order', '/orders/2'], ['shop-account', '/account'], ['shop-invoice', '/invoices/1'], ['shop-notifications', '/notifications'], ['shop-statement', '/account/statement'], ['shop-pick', '/picks/diwali-festive-gifting'], ['shop-brands', '/brands'], ['shop-search', '/shop?q=chai'], ['shop-terms', '/legal/credit-returns']]],
  ['brand@thokly.in', [['brand-dashboard', '/brand'], ['brand-orders', '/brand/orders'], ['brand-order', '/brand/orders/12'], ['brand-slip', '/brand/orders/12/slip'], ['brand-products', '/brand/products'], ['brand-product-form', '/brand/products/1/edit'], ['brand-payouts', '/brand/payouts'], ['brand-settings', '/brand/settings'], ['brand-import', '/brand/products/import'], ['brand-commission', '/brand/commission-invoices'], ['brand-sales', '/brand/sales.csv'], ['brand-hsn', '/brand/hsn.csv']]],
  ['admin@thokly.in', [['admin-overview', '/admin'], ['admin-orders', '/admin/orders'], ['admin-order', '/admin/orders/8'], ['admin-receivables', '/admin/receivables'], ['admin-payouts', '/admin/payouts'], ['admin-kyc', '/admin/kyc'], ['admin-returns', '/admin/returns'], ['admin-issues', '/admin/issues'], ['admin-retailers', '/admin/retailers'], ['admin-users', '/admin/users'], ['admin-collections', '/admin/collections'], ['admin-picks', '/admin/picks'], ['admin-refunds', '/admin/refunds?status=all'], ['admin-gstr8', '/admin/gstr8.csv']]],
];

// Put something in the demo shop's cart so the cart page is interesting.
login('shop@thokly.in');
const prod = req('GET', '/products/30');
req('POST', '/cart/add', { _csrf: csrfOf(prod.body), product_id: '30', qty: '5' });
const prod2 = req('GET', '/products/1');
req('POST', '/cart/add', { _csrf: csrfOf(prod2.body), product_id: '1', qty: '8' });
plan[1][1].push(['shop-cart', '/cart']);

const failed = [];
for (const [who, pages] of plan) {
  if (who) login(who);
  else for (const k of Object.keys(jar)) delete jar[k];
  for (const [name, url] of pages) {
    const r = req('GET', url);
    const html = r.body.replaceAll('href="/static/', `href="file://${publicDir}`).replaceAll('src="/static/', `src="file://${publicDir}`);
    writeFileSync(join(out, `${name}.html`), html);
    console.log(`${r.status} ${name}`);
    if (r.status !== 200) failed.push(`${r.status} ${name} ${url}`);
  }
}
if (failed.length) {
  console.error(`Pages that did not render: ${failed.join(', ')}`);
  process.exit(1);
}
