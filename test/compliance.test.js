// Indian tax-compliance behaviour (from the compliance review).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { priceOrder } from '../src/lib/money.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';
import { addToCart, getCart } from '../src/services/cart.js';
import { checkout, shipOrder, documentType, prepareInvoice, acceptOrder } from '../src/services/orders.js';
import { updateBrandProfile } from '../src/services/accounts.js';
import { issueCommissionInvoices } from '../src/services/commission.js';
import { gstr8Csv } from '../src/services/reports.js';
import { addressFlags } from '../src/services/admin.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-10T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));
const order = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const profile = (over = {}) => ({ tagline: '', story: '', category: 'textiles', city: 'Jaipur', min_order: '1000', lead_time_days: '3', ...over });

test('TCS is collected only on taxable lines, not nil-rated ones', () => {
  const p = priceOrder(
    [
      { unitPaise: 100_00, qty: 30, gstRateBp: 0 }, // ₹3,000 nil-rated notebooks
      { unitPaise: 100_00, qty: 10, gstRateBp: 1800 }, // ₹1,000 taxable
    ],
    { interState: true, commissionBp: 1500 },
  );
  assert.equal(p.tcs, 5_00); // 0.5% of ₹1,000, not of ₹4,000
  assert.equal(p.tds, 4_00); // TDS stays on the full value
});

test('document type: tax invoice, bill of supply, invoice-cum-bill of supply', () => {
  const t = (rates, reg, scheme = 'regular') => documentType({ scheme, items: rates.map((r) => ({ gst_rate_bp: r })), shippingTaxPaise: 0, recipientRegistered: reg });
  assert.equal(t([500], true), 'Tax invoice');
  assert.equal(t([0, 0], true), 'Bill of supply');
  assert.equal(t([0, 1800], false), 'Invoice-cum-bill of supply');
  assert.equal(t([500], true, 'composition'), 'Bill of supply');
});

test('composition brands: 0% only, same-state sales only, bill of supply', () => {
  const brand = makeBrand(db, admin, { state: '08', min: 1000 });
  updateBrandProfile(db, brand.brand.id, brand.id, profile({ gst_scheme: 'composition' }));
  const fresh = db.prepare('SELECT * FROM brands WHERE id = ?').get(brand.brand.id);
  assert.throws(() => makeProduct(db, { ...brand, brand: fresh }, { gst: 5 }), /composition scheme/);
  const p = makeProduct(db, { ...brand, brand: fresh }, { gst: 0, pack: 1, stock: 50 });
  const far = makeRetailer(db, admin, { state: '27' });
  addToCart(db, far.retailer.id, p.id, 10);
  assert.match(getCart(db, far.retailer).groups[0].items[0].issue, /composition scheme/);
  const near = makeRetailer(db, admin, { state: '08' });
  addToCart(db, near.retailer.id, p.id, 10);
  const id = checkout(db, near.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, fresh, brand.id, id, { courier: 'DTDC', tracking: 'DTDC2468' });
  const c = client(app);
  c.login(brand.email);
  const inv = c.get(`/invoices/${id}`).body;
  assert.match(inv, /<h1>Bill of supply<\/h1>/);
  assert.match(inv, /Composition taxable person/);
  // Composition goods are taxable supplies, so TCS (s.52) is collected on their full value.
  assert.equal(order(id).tcs_paise, Math.floor((order(id).total_paise * 50 + 5000) / 10000));
});

test('issued invoices are frozen: later profile edits do not change them; UQC and signatory print', () => {
  const brand = makeBrand(db, admin, { state: '08', min: 1000 });
  const p = makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin, { state: '27' });
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC1111' });
  db.prepare("UPDATE retailers SET address = 'A completely different address', shop_name = 'Renamed Shop' WHERE id = ?").run(shop.retailer.id);
  db.prepare("UPDATE brands SET legal_name = 'Changed Legal Name' WHERE id = ?").run(brand.brand.id);
  const c = client(app);
  c.login(brand.email);
  const inv = c.get(`/invoices/${id}`).body;
  assert.match(inv, /Shop 4, Lane 6, Koregaon Park/);
  assert.doesNotMatch(inv, /Renamed Shop|Changed Legal Name/);
  assert.match(inv, /10 NOS/);
  assert.match(inv, /Authorised signatory/);
  assert.match(inv, /Original for recipient/);
  assert.doesNotMatch(inv, /Payment terms: Net 60/); // MSME 45-day rule: brand's invoice never shows a 60-day term
  assert.match(c.get(`/invoices/${id}?copy=duplicate`).body, /Duplicate for transporter/);
});

test('e-invoicing brands must enter the IRN when shipping to GST-registered shops', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  updateBrandProfile(db, brand.brand.id, brand.id, profile({ einvoice: '1' }));
  const p = makeProduct(db, brand, { pack: 1, stock: 50 });
  const shop = makeRetailer(db, admin);
  addToCart(db, shop.retailer.id, p.id, 10);
  const id = checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds[0];
  assert.throws(() => shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC2222' }), /IRN/);
  // The invoice number is reserved first (after acceptance), so the IRN is generated for the document that gets printed.
  acceptOrder(db, brand.brand, brand.id, id);
  const { invoiceNo } = prepareInvoice(db, brand.brand, brand.id, id);
  assert.equal(order(id).invoice_no, null); // not issued until dispatch
  assert.throws(() => shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC2222' }), new RegExp(`IRN.*${invoiceNo.replace(/\//g, '\\/')}`));
  assert.throws(() => shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC2222', irn: 'a'.repeat(64), irnAckNo: '112233445566', irnAckDate: '2026-11-09' }), /acknowledgement date/);
  const o = order(id);
  const parties = { SellerGstin: brand.brand.gstin, BuyerGstin: shop.retailer.gstin, TotInvVal: o.total_paise / 100 };
  // The IRP's signed QR code is printed on the e-invoice, so it is required and must be for this document.
  assert.throws(() => shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC2222', irn: 'a'.repeat(64), irnAckNo: '112233445566', irnAckDate: '2026-11-10' }), /signed QR code/);
  const other = signedQr({ ...parties, DocNo: 'T1/2627/00099', Irn: 'a'.repeat(64) });
  assert.throws(() => shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC2222', irn: 'a'.repeat(64), irnAckNo: '112233445566', irnAckDate: '2026-11-10', irnQr: other }), /different document \(invoice number/);
  // Pasting the whole IRP response is enough: IRN, ack no. and ack date are read from it.
  const response = JSON.stringify({ Status: 1, Data: { AckNo: 112233445566, AckDt: '2026-11-10 10:15:00', Irn: 'a'.repeat(64), SignedQRCode: signedQr({ ...parties, DocNo: invoiceNo, Irn: 'a'.repeat(64) }), Status: 'ACT' } });
  shipOrder(db, brand.brand, brand.id, id, { courier: 'DTDC', tracking: 'DTDC2222', irnQr: response });
  assert.equal(order(id).invoice_no, invoiceNo);
  assert.equal(order(id).irn_ack_no, '112233445566');
  assert.equal(order(id).irn_ack_date, '2026-11-10');
  const c = client(app);
  c.login(brand.email);
  const inv = c.get(`/invoices/${id}`).body;
  assert.match(inv, /IRN a{64}/);
  assert.match(inv, /<svg class="qr"[^>]*aria-label="E-invoice QR code signed by the IRP"/);
});

/** A stand-in for the IRP's signed QR code: a JWT whose `data` claim is the invoice summary. */
function signedQr(data) {
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ data: JSON.stringify({ DocTyp: 'INV', DocDt: '10/11/2026', ItemCnt: 1, MainHsnCode: '6304', IrnDt: '2026-11-10 10:15:00', ...data }), iss: 'NIC' })}.c2lnbmF0dXJl`;
}

test('monthly commission invoice per brand: intra-state CGST+SGST, inter-state IGST; idempotent', () => {
  const ka = makeBrand(db, admin, { state: '29', min: 1000 }); // same state as Thokly (29)
  const rj = makeBrand(db, admin, { state: '08', min: 1000 });
  const shop = makeRetailer(db, admin, { state: '27' });
  for (const b of [ka, rj]) {
    const p = makeProduct(db, b, { wholesale: 1000, mrp: 2500, pack: 1, stock: 50 });
    addToCart(db, shop.retailer.id, p.id, 10);
  }
  for (const id of checkout(db, shop.retailer.id, { terms: 'net60' }).orderIds) {
    const o = order(id);
    const b = db.prepare('SELECT * FROM brands WHERE id = ?').get(o.brand_id);
    shipOrder(db, b, b.user_id, id, { courier: 'DTDC', tracking: `DTDC${3000 + id}` });
  }
  clock.set('2026-12-01T05:00:00Z');
  assert.equal(issueCommissionInvoices(db, '2026-11'), 2);
  assert.equal(issueCommissionInvoices(db, '2026-11'), 0);
  const kaInv = db.prepare('SELECT * FROM commission_invoices WHERE brand_id = ?').get(ka.brand.id);
  const rjInv = db.prepare('SELECT * FROM commission_invoices WHERE brand_id = ?').get(rj.brand.id);
  assert.equal(kaInv.taxable_paise, 1_500_00);
  assert.equal(kaInv.cgst_paise, 135_00);
  assert.equal(kaInv.igst_paise, 0);
  assert.equal(rjInv.igst_paise, 270_00);
  assert.match(kaInv.invoice_no, /^TKC\/2627\/0000[12]$/);
  const c = client(app);
  c.login(ka.email);
  assert.match(c.get('/brand/commission-invoices').body, /TKC\/2627/);
  assert.match(c.get(`/brand/commission-invoices/${kaInv.id}`).body, /CGST 9%/);
  assert.match(gstr8Csv(db, '2026-11'), /TCS IGST/);
});

test('textile ₹2,500 rule and KYC soft flags', () => {
  const brand = makeBrand(db, admin);
  assert.throws(() => makeProduct(db, brand, { hsn: '6204', gst: 5, wholesale: 2600, mrp: 5999 }), /₹2,500 per piece/);
  makeProduct(db, brand, { hsn: '6204', gst: 18, wholesale: 2600, mrp: 5999 });
  assert.deepEqual(addressFlags({ pincode: '411004', state_code: '27', udyam: null }), []);
  assert.match(addressFlags({ pincode: '411004', state_code: '07', udyam: null })[0], /PIN 411004/);
  assert.match(addressFlags({ pincode: '110001', state_code: '07', udyam: 'UDYAM-MH-26-0000001' })[0], /Udyam/);
});
