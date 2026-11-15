import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { csvCell, toCsv } from '../src/lib/csv.js';
import { istDate, monthRange } from '../src/services/reports.js';
import { parseCsv } from '../src/lib/csvparse.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, shipOrder, markDelivered } from '../src/services/orders.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-10T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

test('csv cells are escaped and protected against formula injection', () => {
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('=HYPERLINK("http://x")'), `"'=HYPERLINK(""http://x"")"`);
  assert.equal(csvCell('+91 98'), "'+91 98");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell(-12.5), '-12.5');
  assert.equal(csvCell(null), '');
  assert.ok(toCsv([], [{ label: 'A', key: 'a' }]).startsWith('﻿A\r\n'));
});

test('IST dates and month ranges', () => {
  assert.equal(istDate('2026-03-31T18:31:00Z'), '01-04-2026');
  const [s, e] = monthRange('2026-11');
  assert.equal(s, '2026-10-31T18:30:00.000Z');
  assert.equal(e, '2026-11-30T18:30:00.000Z');
  assert.equal(monthRange('2026-13'), null);
  assert.deepEqual(monthRange('2026-12').map((x) => x.slice(0, 10)), ['2026-11-30', '2026-12-31']);
});

function shippedOrder({ shopName = 'Asha Gifts' } = {}) {
  const brand = makeBrand(db, admin, { state: '08', min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 350, mrp: 799, gst: 5, pack: 1, hsn: '6304' });
  const shop = makeRetailer(db, admin, { state: '27' });
  db.prepare('UPDATE retailers SET shop_name = ? WHERE id = ?').run(shopName, shop.retailer.id);
  addToCart(db, shop.retailer.id, p.id, 20);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC7777' });
  markDelivered(db, { by: 'system' }, id);
  return { brand, shop, id };
}

test('shop purchase register and brand sales register / HSN summary', () => {
  const { brand, shop } = shippedOrder({ shopName: '=cmd|calc' });
  const cs = client(app);
  cs.login(shop.email);
  const pr = cs.get('/orders.csv');
  assert.equal(pr.status, 200);
  assert.match(pr.headers['Content-Type'], /text\/csv/);
  assert.match(pr.headers['Content-Disposition'], /attachment; filename="thokly-purchases.csv"/);
  assert.match(pr.body, /Invoice no,Invoice date/);
  assert.match(pr.body, /T[0-9A-Z]+\/2627\/00001,10-11-2026/);
  assert.match(pr.body, /,Tax invoice,/);
  assert.match(pr.body, /,5,7000,0,0,0,0,350,7350,/); // rate, taxable, nil/exempt, freight, CGST, SGST, IGST, total
  assert.equal(cs.get('/orders.csv?month=2026-10').body.trim().split('\r\n').length, 1); // header only
  assert.equal(cs.get('/orders.csv?month=2026-11').body.trim().split('\r\n').length, 2);

  const cb = client(app);
  cb.login(brand.email);
  const sr = cb.get('/brand/sales.csv').body;
  assert.match(sr, /'=cmd\|calc/); // formula neutralised
  assert.match(sr, /,1050,189,35,7,0,0,,6069,Scheduled,,Delivered,/); // commission, GST, TCS, TDS, charged to brand, covered by Thokly, refs, payout, payout status, date, status
  const hsn = cb.get('/brand/hsn.csv').body;
  assert.match(hsn, /B2[BC],6304,NOS,20,5,7000,350,0,0,7350/);
});

test('exports are role-scoped', () => {
  const { shop, brand } = shippedOrder();
  const cs = client(app);
  cs.login(shop.email);
  assert.equal(cs.get('/brand/sales.csv').status, 403);
  assert.equal(cs.get('/admin/receivables.csv').status, 403);
  const cb = client(app);
  cb.login(brand.email);
  assert.equal(cb.get('/orders.csv').status, 403);
  clock.advanceDays(3.1); // payouts are due after the 72-hour problem window
  const ca = client(app);
  ca.login(admin.email);
  assert.match(ca.get('/admin/receivables.csv').body, /Amount due/);
  assert.match(ca.get('/admin/payouts.csv').body, /6069/);
});

test('registers give one row per invoice and GST rate, and the rows add up to the invoice (GST-17)', () => {
  const brand = makeBrand(db, admin, { state: '27', min: 1000 });
  db.prepare('UPDATE brands SET shipping_fee_paise = 15000 WHERE id = ?').run(brand.brand.id);
  const a = makeProduct(db, brand, { wholesale: 350, mrp: 799, gst: 5, pack: 1, hsn: '6304' });
  const b = makeProduct(db, brand, { wholesale: 1000, mrp: 2499, gst: 18, pack: 1, hsn: '4202' });
  const c = makeProduct(db, brand, { wholesale: 100, mrp: 150, gst: 0, pack: 1, hsn: '4901' });
  const shop = makeRetailer(db, admin, { state: '27' });
  addToCart(db, shop.retailer.id, a.id, 20);
  addToCart(db, shop.retailer.id, b.id, 10);
  addToCart(db, shop.retailer.id, c.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC8888' });
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

  const cs = client(app);
  cs.login(shop.email);
  const cb = client(app);
  cb.login(brand.email);
  for (const csv of [cs.get('/orders.csv').body, cb.get('/brand/sales.csv').body]) {
    const [head, ...body] = parseCsv(csv.replace(/^\uFEFF/, ''));
    const rows = body.map((r) => Object.fromEntries(head.map((h, j) => [h, r[j]]))).filter((r) => r['Order'] === `#${id}`);
    assert.deepEqual(rows.map((r) => r['Rate (%)']), ['0', '5', '18']);
    assert.deepEqual(rows.map((r) => [r['Taxable value'], r['Nil-rated / exempt value'], r['of which freight'], r['CGST'], r['SGST/UTGST'], r['IGST']]), [
      ['0', '1000', '0', '0', '0', '0'],
      ['7000', '0', '0', '175', '175', '0'],
      ['10150', '0', '150', '913.5', '913.5', '0'], // freight is taxed at the principal line's 18%
    ]);
    const sum = (k) => Math.round(rows.reduce((s, r) => s + Number(r[k]) * 100, 0));
    assert.equal(sum('CGST'), o.cgst_paise);
    assert.equal(sum('SGST/UTGST'), o.sgst_paise);
    assert.equal(sum('Taxable value') + sum('Nil-rated / exempt value'), o.subtotal_paise + o.shipping_paise);
    // Invoice-level amounts appear once, so a column total in a spreadsheet is still right.
    assert.deepEqual(rows.map((r) => r['Invoice total']), [String(o.total_paise / 100), '', '']);
    assert.ok(rows.every((r) => r['Invoice no'] === o.invoice_no));
  }
});

test('GSTR-1 summary: B2CL invoice-wise above ₹1 lakh inter-state, B2CS by place of supply and rate, nil-rated by type', async () => {
  const { gstr1SummaryCsv } = await import('../src/services/reports.js');
  const brand = makeBrand(db, admin, { state: '08', min: 1000 });
  const t5 = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, pack: 1, stock: 500, hsn: '6304' });
  const t0 = makeProduct(db, brand, { wholesale: 100, mrp: 150, gst: 0, pack: 1, stock: 500, hsn: '4901' });
  const order = (shop, lines) => {
    for (const [p, q] of lines) addToCart(db, shop.retailer.id, p.id, q);
    const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
    shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: `DTDC${id}777`, ewaybill: '123456789012' });
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  };
  const smallMh = makeRetailer(db, admin, { state: '27', gst: false, limit: 500000 }); // unregistered, inter-state
  const bigMh = makeRetailer(db, admin, { state: '27', gst: false, limit: 500000 });
  const localRj = makeRetailer(db, admin, { state: '08', gst: false, limit: 500000 }); // unregistered, intra-state
  const regMh = makeRetailer(db, admin, { state: '27', limit: 500000 }); // registered: in the sales register, not here
  const a = order(smallMh, [[t5, 20], [t0, 10]]); // ₹21,000 + ₹1,000 nil
  const b = order(bigMh, [[t5, 100]]); // ₹1,05,000 inter-state B2C: B2CL
  order(localRj, [[t5, 10]]); // ₹10,500 intra-state
  order(regMh, [[t0, 10]]); // nil-rated to a registered shop
  const csv = gstr1SummaryCsv(db, brand.brand.id);
  const [head, ...body] = parseCsv(csv.replace(/^﻿/, ''));
  const rows = body.map((r) => Object.fromEntries(head.map((h, j) => [h, r[j]])));
  const b2cl = rows.filter((r) => r['GSTR-1 table'] === '5 B2CL');
  assert.deepEqual(b2cl.map((r) => [r['Invoice no'], r['Invoice value'], r['Place of supply'], r['Rate (%)'], r['Taxable value'], r['IGST']]), [[b.invoice_no, '105000', '27-Maharashtra', '5', '100000', '5000']]);
  const b2cs = rows.filter((r) => r['GSTR-1 table'] === '7 B2CS');
  assert.deepEqual(b2cs.map((r) => [r['Type'], r['Place of supply'], r['Rate (%)'], r['Taxable value'], r['IGST'], r['CGST'], r['SGST/UTGST']]), [
    ['E', '08-Rajasthan', '5', '10000', '0', '250', '250'],
    ['E', '27-Maharashtra', '5', '20000', '1000', '0', '0'],
  ]);
  assert.ok(b2cs.every((r) => r['E-commerce operator GSTIN'] !== ''));
  const nil = Object.fromEntries(rows.filter((r) => r['GSTR-1 table'].startsWith('8')).map((r) => [r['Type'], r['Nil-rated / exempt value']]));
  assert.deepEqual(nil, { 'Inter-state supplies to unregistered persons': '1000', 'Inter-state supplies to registered persons': '1000' });
  void a;
  const cb = client(app);
  cb.login(brand.email);
  const res = cb.get('/brand/gstr1.csv?month=2026-11');
  assert.equal(res.status, 200);
  assert.match(res.headers['Content-Disposition'], /thokly-gstr1-b2c-nil-2026-11\.csv/);
});
