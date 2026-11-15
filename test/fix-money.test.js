// Regressions for the 2026-11-14 money review: GSTR-8 by invoice date (#3), brand charge capped at the payout (#5),
// freight on a whole-order free return (#8), commission by invoice date (#9), verified shop for Pay-now returns (S12).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { clock } from '../src/lib/dates.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, fresh } from './helpers.js';
import { addToCart } from '../src/services/cart.js';
import { checkout, acceptOrder, prepareInvoice, shipOrder, markDelivered } from '../src/services/orders.js';
import { requestReturn, resolveReturn, creditNote } from '../src/services/returns.js';
import { reportIssue, resolveIssue } from '../src/services/issues.js';
import { decideRetailer } from '../src/services/admin.js';
import { issueCommissionInvoices } from '../src/services/commission.js';
import { gstr8Csv, salesRegisterCsv, purchaseRegisterCsv, gstr1SummaryCsv } from '../src/services/reports.js';

let db, admin;
beforeEach(() => {
  clock.set('2026-11-02T05:00:00Z');
  db = freshDb();
  admin = makeAdmin(db);
});
afterEach(() => {
  clock.set(null);
  config.simulatePayments = true;
});
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const lastNote = (userId) => db.prepare('SELECT body FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId)?.body || '';
const paise = (cell) => Math.round(Number(cell || 0) * 100);
/** CSV -> objects (quoted cells may hold commas). */
function rows(csv) {
  const parse = (line) => {
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q && ch === '"' && line[i + 1] === '"') (cur += '"'), i++;
      else if (ch === '"') q = !q;
      else if (ch === ',' && !q) out.push(cur), (cur = '');
      else cur += ch;
    }
    return [...out, cur];
  };
  const [head, ...body] = csv.replace(/^﻿/, '').trim().split('\r\n').map(parse);
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
const qtys = (id, byProduct) => Object.fromEntries(db.prepare('SELECT id, product_id FROM order_items WHERE order_id = ?').all(id).map((it) => [`qty_${it.id}`, String(byProduct[it.product_id] ?? 0)]));
const ship = (b, id) => shipOrder(db, b.brand, b.id, id, { courier: 'DTDC', tracking: `DTDC${5000 + id}` });

test('#3 GSTR-8 counts an invoice in its invoice month only; a later dispatch is a flagged row outside the totals, and every register row carries the note', () => {
  clock.set('2026-10-31T12:00:00Z'); // 31 Oct, 5:30 pm IST
  const brand = makeBrand(db, admin, { state: '08', min: 1000 });
  const p5 = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, stock: 100 });
  const p18 = makeProduct(db, brand, { wholesale: 500, mrp: 1500, gst: 18, hsn: '3304', stock: 100 });
  const p0 = makeProduct(db, brand, { wholesale: 200, mrp: 500, gst: 0, hsn: '4901', stock: 100 });
  const shop = makeRetailer(db, admin, { state: '27', limit: 500000 });
  for (const [p, q] of [[p5, 10], [p18, 10], [p0, 5]]) addToCart(db, shop.retailer.id, p.id, q);
  const early = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  acceptOrder(db, brand.brand, brand.id, early);
  prepareInvoice(db, brand.brand, brand.id, early); // e-invoice number and date reserved on 31 Oct
  clock.set('2026-11-01T05:00:00Z');
  ship(brand, early);
  addToCart(db, shop.retailer.id, p5.id, 4);
  const nov = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  ship(brand, nov);
  clock.set('2026-12-02T05:00:00Z');

  const oct = rows(gstr8Csv(db, '2026-10'));
  assert.equal(oct.length, 1);
  assert.equal(paise(oct[0]['TCS IGST']), order(early).tcs_paise);
  const n8 = rows(gstr8Csv(db, '2026-11'));
  const main = n8.filter((r) => !r['Note']);
  const late = n8.filter((r) => r['Note']);
  assert.equal(main.length, 1);
  assert.equal(paise(main[0]['TCS IGST']), order(nov).tcs_paise, 'November totals hold only November-dated invoices');
  assert.equal(late.length, 1);
  assert.equal(late[0]['Invoice no'], order(early).invoice_no);
  assert.equal(late[0]['Invoice date'], '31-10-2026');
  assert.match(late[0]['Note'], /not in this month’s totals/);

  for (const csv of [salesRegisterCsv(db, brand.brand.id, '2026-11'), purchaseRegisterCsv(db, shop.retailer.id, '2026-11')]) {
    const r = rows(csv).filter((x) => x['Invoice no'] === order(early).invoice_no);
    assert.equal(r.length, 3, 'one row per rate: 0%, 5%, 18%');
    assert.ok(r.every((x) => /earlier month/.test(x['Note'])), 'the note is on every rate row');
  }
  // GSTR-1 Table 8: the October invoice's nil-rated value is a flagged row in November, not added to November's total.
  const nil = (m) => rows(gstr1SummaryCsv(db, brand.brand.id, m)).filter((r) => r['GSTR-1 table'] === '8 Nil-rated / exempt');
  assert.deepEqual(nil('2026-10').map((r) => [paise(r['Nil-rated / exempt value']), r['Note']]), [[1000_00, '']]);
  assert.deepEqual(nil('2026-11').map((r) => [paise(r['Nil-rated / exempt value']), r['Invoice no']]), [[1000_00, order(early).invoice_no]]);
  assert.match(nil('2026-11')[0]['Note'], /earlier month/);
});

test('#5 a brand-charged credit above the payout takes the whole payout and no more; Thokly covers the rest and the register adds up', () => {
  const brand = makeBrand(db, admin, { state: '08', min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 350, mrp: 799, gst: 5, stock: 100 });
  const shop = makeRetailer(db, admin, { state: '27', limit: 100000 });
  addToCart(db, shop.retailer.id, p.id, 20); // PRODUCT.md §5: ₹7,350, payout ₹6,069
  const lost = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  addToCart(db, shop.retailer.id, p.id, 20);
  const damaged = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  ship(brand, lost);
  ship(brand, damaged);
  assert.equal(order(lost).payout_paise, 6_069_00);
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, damaged);
  reportIssue(db, shop.retailer, shop.id, damaged, { kind: 'damaged', note: 'One cover torn', ...qtys(damaged, { [p.id]: 1 }) });
  resolveIssue(db, admin.id, db.prepare('SELECT id FROM order_issues WHERE order_id = ?').get(damaged).id, { action: 'credit', chargeTo: 'brand', note: 'Packing fault' });
  assert.match(lastNote(brand.id), /₹367.50 deducted from your payout\./);
  clock.advanceDays(8);
  reportIssue(db, shop.retailer, shop.id, lost, { kind: 'not_received', note: 'Parcel never came' });
  resolveIssue(db, admin.id, db.prepare('SELECT id FROM order_issues WHERE order_id = ?').get(lost).id, { action: 'credit', chargeTo: 'brand', note: 'Lost by the brand’s courier' });
  assert.equal(order(lost).credited_paise, 7_350_00, 'the shop is credited in full');
  assert.equal(order(lost).payout_paise, 0);
  assert.equal(order(lost).payout_status, 'void');
  assert.match(lastNote(brand.id), /₹6,069 deducted from your payout, which was all of it; Thokly covers the remaining ₹1,281/);
  const detail = JSON.parse(db.prepare("SELECT detail FROM audit_log WHERE action = 'resolve_issue' AND entity_id = ? ORDER BY id DESC").get(lost).detail);
  assert.deepEqual([detail.brandShare, detail.thoklyCovers], [6_069_00, 1_281_00]);

  const reg = new Map(rows(salesRegisterCsv(db, brand.brand.id)).map((r) => [r['Order'], r]));
  for (const [id, charged, covered, payout] of [[lost, 6_069_00, 1_281_00, 0], [damaged, 367_50, 0, 6_069_00 - 367_50]]) {
    const r = reg.get(`#${id}`);
    assert.equal(paise(r['Credit notes charged to you']), charged);
    assert.equal(paise(r['Credit note part covered by Thokly']), covered);
    assert.equal(paise(r['Payout']), payout);
    const net = paise(r['Invoice total']) - ['Thokly commission', 'GST on commission', 'TCS (GST s.52)', 'TDS (s.194-O)', 'Credit notes charged to you'].reduce((s, k) => s + paise(r[k]), 0);
    assert.equal(net, payout, `order #${id}: total - deductions - chargeback = payout`);
  }
});

test('#8 a whole-order free return also credits the freight and its GST; a partial return credits goods only', () => {
  const brand0 = makeBrand(db, admin, { state: '27', min: 1000 });
  db.prepare('UPDATE brands SET shipping_fee_paise = 15000 WHERE id = ?').run(brand0.brand.id);
  const brand = fresh(db, brand0);
  const p1 = makeProduct(db, brand, { wholesale: 333, mrp: 899, gst: 5, stock: 100 });
  const p2 = makeProduct(db, brand, { wholesale: 127.5, mrp: 299, gst: 0, hsn: '4901', stock: 100 });
  const deliveredOrder = () => {
    const shop = makeRetailer(db, admin, { state: '27', limit: 100000 });
    addToCart(db, shop.retailer.id, p1.id, 6);
    addToCart(db, shop.retailer.id, p2.id, 5);
    const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
    ship(brand, id);
    markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
    return { shop, id };
  };
  const approve = (id) => {
    const r = db.prepare('SELECT id FROM returns WHERE order_id = ?').get(id);
    resolveReturn(db, admin.id, r.id, { approve: true, note: 'Collected by the brand' });
    return r.id;
  };
  // Whole order back: ₹2,892.90 = goods ₹2,735.40 + ₹150 freight + ₹7.50 GST on it (5%, the principal line's rate).
  const a = deliveredOrder();
  assert.equal(order(a.id).total_paise, 2_892_90);
  const res = requestReturn(db, a.shop.retailer, a.shop.id, a.id, { reason: 'Did not sell', ...qtys(a.id, { [p1.id]: 6, [p2.id]: 5 }) });
  assert.deepEqual([res.amount, res.freight], [2_892_90, 157_50]);
  const cn = approve(a.id);
  assert.equal(order(a.id).payment_status, 'paid', 'nothing is left to pay, so the order is settled');
  assert.equal(order(a.id).total_paise - order(a.id).credited_paise, 0);
  assert.match(lastNote(a.shop.id), /whole order came back, so this includes ₹157.50 for freight and its GST/);
  assert.ok(creditNote(db, `R${cn}`).items.some((i) => /Freight/.test(i.name)), 'the credit note shows the freight line');
  // Part of the order back: goods only, and the shop is told why the freight stays.
  const b = deliveredOrder();
  const part = requestReturn(db, b.shop.retailer, b.shop.id, b.id, { reason: 'Did not sell', ...qtys(b.id, { [p1.id]: 6 }) });
  assert.deepEqual([part.amount, part.freight], [2_097_90, 0]);
  approve(b.id);
  assert.match(lastNote(b.shop.id), /Freight is credited only when the whole order is returned\. You now owe ₹795/);
  // Units already credited by a problem report count as back: the rest returned is the whole order.
  const c = deliveredOrder();
  reportIssue(db, c.shop.retailer, c.shop.id, c.id, { kind: 'damaged', note: 'Two books torn', ...qtys(c.id, { [p2.id]: 2 }) });
  resolveIssue(db, admin.id, db.prepare('SELECT id FROM order_issues WHERE order_id = ?').get(c.id).id, { action: 'credit', chargeTo: 'thokly', note: 'Courier damage' });
  assert.equal(requestReturn(db, c.shop.retailer, c.shop.id, c.id, { reason: 'Rest did not sell', ...qtys(c.id, { [p1.id]: 6, [p2.id]: 3 }) }).freight, 157_50);
  approve(c.id);
  assert.equal(order(c.id).credited_paise, order(c.id).total_paise);
  assert.equal(order(c.id).payment_status, 'paid');
});

test('#9 commission invoices follow the invoice date, and each order is billed exactly once', () => {
  clock.set('2026-10-31T12:00:00Z');
  const brand = makeBrand(db, admin, { state: '08', min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, stock: 100 });
  const shop = makeRetailer(db, admin, { state: '27', limit: 500000 });
  const place = () => {
    addToCart(db, shop.retailer.id, p.id, 10);
    const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
    acceptOrder(db, brand.brand, brand.id, id);
    return id;
  };
  const [a, b] = [place(), place()];
  prepareInvoice(db, brand.brand, brand.id, a); // both dated 31 Oct
  prepareInvoice(db, brand.brand, brand.id, b);
  clock.set('2026-11-01T05:00:00Z');
  ship(brand, a); // dispatched before October is invoiced
  clock.set('2026-11-02T05:00:00Z');
  assert.equal(issueCommissionInvoices(db, '2026-10'), 1);
  clock.set('2026-11-03T05:00:00Z');
  ship(brand, b); // dispatched after October was invoiced: November's invoice picks it up
  const c = place();
  ship(brand, c);
  clock.set('2026-12-02T05:00:00Z');
  issueCommissionInvoices(db, '2026-11');
  const inv = (m) => db.prepare('SELECT * FROM commission_invoices WHERE month = ?').get(m);
  assert.deepEqual(JSON.parse(inv('2026-10').order_ids), [a]);
  assert.deepEqual(JSON.parse(inv('2026-11').order_ids).sort((x, y) => x - y), [b, c]);
  const billed = inv('2026-10').taxable_paise + inv('2026-11').taxable_paise;
  assert.equal(billed, [a, b, c].reduce((s, id) => s + order(id).commission_paise, 0), 'every order billed once');
});

test('S12 free returns on Pay-now orders need a verified shop (the refund is cash); Net 60 returns are unchanged', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const p = makeProduct(db, brand, { wholesale: 1000, mrp: 2500, gst: 5, stock: 100 });
  const shop = makeRetailer(db, admin, { approve: false }); // still in verification
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'upfront' }).orderIds[0]; // paid (simulated)
  acceptOrder(db, brand.brand, brand.id, id);
  ship(brand, id);
  markDelivered(db, { by: 'retailer', ownerId: shop.retailer.id }, id);
  const form = { reason: 'Did not sell', ...qtys(id, { [p.id]: 10 }) };
  assert.throws(() => requestReturn(db, shop.retailer, shop.id, id, form), /Free returns on Pay-now orders open once your shop is verified/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM returns').get().n, 0);
  decideRetailer(db, admin.id, shop.retailer.id, { approve: true, checks: { name: true, address: true, phone: true } });
  assert.equal(requestReturn(db, shop.retailer, shop.id, id, form).amount, order(id).total_paise);
  // Net 60: a shop suspended after delivery can still return its first order (a credit note, not cash).
  const s2 = makeRetailer(db, admin, { limit: 100000 });
  addToCart(db, s2.retailer.id, p.id, 10);
  const n60 = checkout(db, s2.retailer.id, { terms: 'net60' }).orderIds[0];
  ship(brand, n60);
  markDelivered(db, { by: 'retailer', ownerId: s2.retailer.id }, n60);
  decideRetailer(db, admin.id, s2.retailer.id, { approve: false, reason: 'Address does not match the GST portal' });
  assert.ok(requestReturn(db, s2.retailer, s2.id, n60, { reason: 'Did not sell', ...qtys(n60, { [p.id]: 4 }) }).amount > 0);
});
