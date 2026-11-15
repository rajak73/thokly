// Accountant-friendly exports: purchase register (shops), sales register + HSN summary (brands), receivables & payouts (ops).
import { toCsv, rupees } from '../lib/csv.js';
import { stateName } from '../lib/gstin.js';
import { receivables, payoutsDue } from './admin.js';
import { config } from '../config.js';
import { AppError } from './errors.js';
import { IMPORT_COLUMNS } from './catalog.js';

/** ISO timestamp -> "dd-mm-yyyy" in IST (the format the GST portal uses). */
export function istDate(iso) {
  if (!iso) return '';
  const d = new Date(new Date(iso).getTime() + 330 * 60_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}-${p(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}`;
}

/** "2026-11" -> [startIso, endIso) in UTC covering that IST calendar month. Null when absent/invalid. */
export function monthRange(month) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const start = new Date(Date.UTC(y, mo - 1, 1) - 330 * 60_000);
  const end = new Date(Date.UTC(mo === 12 ? y + 1 : y, mo === 12 ? 0 : mo, 1) - 330 * 60_000);
  return [start.toISOString(), end.toISOString()];
}

/** Parties and document type as printed on the frozen invoice (live rows only for invoices issued before snapshots). */
function snap(o) {
  try {
    return o.invoice_json ? JSON.parse(o.invoice_json) : null;
  } catch {
    return null;
  }
}

/** Value of nil-rated / exempt goods (and untaxed freight) on an order, reported apart from taxable value. */
function exemptValue(db, o) {
  if ((o.gst_scheme || 'regular') === 'composition') return 0;
  const items = db.prepare('SELECT gst_rate_bp, taxable_paise FROM order_items WHERE order_id = ?').all(o.id);
  return items.reduce((s, i) => s + (i.gst_rate_bp === 0 ? i.taxable_paise : 0), 0) + (o.shipping_rate_bp === 0 ? o.shipping_paise || 0 : 0);
}

/** TCS base of an order: taxable lines plus freight when taxed (stored at checkout; computed for older orders). */
function tcsBase(db, o) {
  if (o.tcs_base_paise !== null && o.tcs_base_paise !== undefined) return o.tcs_base_paise;
  return o.subtotal_paise + (o.shipping_paise || 0) - exemptValue(db, o);
}

/**
 * One entry per GST rate on an invoice (GSTR-1 Tables 4/5/7 and GSTR-2B report taxable value by rate).
 * Freight sits under the rate it was taxed at. A 0% entry carries nil-rated/exempt value instead of taxable value.
 * The entries add up exactly to the order's stored CGST/SGST/IGST; any rounding residue from older orders lands
 * on the largest entry.
 */
function rateRows(db, o) {
  const items = db.prepare('SELECT gst_rate_bp, taxable_paise, tax_paise FROM order_items WHERE order_id = ?').all(o.id);
  const by = new Map();
  const add = (rateBp, value, tax, freight) => {
    const r = by.get(rateBp) || { rateBp, value: 0, tax: 0, freight: 0 };
    r.value += value;
    r.tax += tax;
    r.freight += freight;
    by.set(rateBp, r);
  };
  for (const i of items) add(i.gst_rate_bp, i.taxable_paise, i.tax_paise, 0);
  if (o.shipping_paise) add(o.shipping_rate_bp || 0, o.shipping_paise, o.shipping_tax_paise || 0, o.shipping_paise);
  if (!by.size) add(0, 0, 0, 0);
  const rows = [...by.values()].sort((a, b) => a.rateBp - b.rateBp);
  const composition = (o.gst_scheme || 'regular') === 'composition';
  for (const r of rows) {
    r.composition = composition;
    // Composition supplies are taxable (the supplier pays tax on turnover), not nil-rated or exempt.
    r.taxable = r.rateBp > 0 || composition ? r.value : 0;
    r.exempt = r.rateBp > 0 || composition ? 0 : r.value;
    r.igst = o.inter_state ? r.tax : 0;
    r.cgst = o.inter_state ? 0 : Math.floor(r.tax / 2);
    r.sgst = o.inter_state ? 0 : r.tax - r.cgst;
  }
  const largest = rows.reduce((best, r) => (r.value > best.value ? r : best), rows[0]);
  for (const k of ['cgst', 'sgst', 'igst']) {
    const key = `${k}_paise`;
    largest[k] += (o[key] || 0) - rows.reduce((s, r) => s + r[k], 0);
  }
  return rows;
}

/** Expand invoices into rate rows; invoice-level fields go on the first row only, so every money column sums correctly. */
function byRate(db, orders) {
  return orders.flatMap((o) => rateRows(db, o).map((r, i) => ({ ...o, rate: r, first: i === 0 })));
}

/** A CSV column holding an invoice-level amount: printed on the invoice's first rate row, blank after. */
const once = (label, fn) => ({ label, value: (r) => (r.first ? fn(r) : '') });

const ORDER_STATUS = { placed: 'New', accepted: 'Accepted', shipped: 'Shipped', delivered: 'Delivered', declined: 'Declined', cancelled: 'Cancelled' };
const PAYOUT_STATUS = { pending: 'Due after delivery', eligible: 'Scheduled', paid: 'Paid', void: 'None' };

/** Per-rate tax columns shared by the purchase and sales registers. */
const rateColumns = [
  { label: 'Rate (%)', value: (r) => (r.rate.composition ? 'Composition' : r.rate.rateBp / 100) },
  { label: 'Taxable value', value: (r) => rupees(r.rate.taxable) },
  { label: 'Nil-rated / exempt value', value: (r) => rupees(r.rate.exempt) },
  { label: 'of which freight', value: (r) => rupees(r.rate.freight) },
  { label: 'CGST', value: (r) => rupees(r.rate.cgst) },
  { label: 'SGST/UTGST', value: (r) => rupees(r.rate.sgst) },
  { label: 'IGST', value: (r) => rupees(r.rate.igst) },
];

/** The GST period of an invoice is its invoice date (reserved before dispatch for e-invoices), not the ship date. */
const INVOICE_DATE = 'COALESCE(o.invoiced_at, o.shipped_at)';

/**
 * Invoices of a month: those dated in it, plus any dated in an earlier month but dispatched in this one (the number
 * was reserved for an e-invoice before that month's returns were pulled), which are flagged as amendments.
 */
function periodSql(range, args) {
  if (!range) return '';
  args.push(range[0], range[1], range[0], range[0], range[1]);
  return `AND ((${INVOICE_DATE} >= ? AND ${INVOICE_DATE} < ?) OR (${INVOICE_DATE} < ? AND o.shipped_at >= ? AND o.shipped_at < ?))`;
}

/** True when an invoice pulled into `range` is dated before it (see periodSql). */
const earlier = (o, range) => Boolean(range && (o.invoiced_at || o.shipped_at) < range[0]);
const EARLIER_NOTE = 'Dated in an earlier month and dispatched in this one: report as an amendment if that month is already filed';
const GSTR8_EARLIER_NOTE = 'Dated in an earlier month and dispatched in this one: not in this month’s totals. Its TCS belongs to the GSTR-8 of the invoice month; add it there as an amendment if that return was filed without it';

/**
 * A credit note charged to the brand comes off its payout, never more than the payout itself (payouts are not clawed
 * back): the brand's share is the credit up to the payout it was due; Thokly covers the rest (issues.js chargeSplit).
 */
const BRAND_SHARE = 'MIN(i.credited_paise, MAX(0, o.total_paise - o.commission_paise - o.commission_gst_paise - o.tcs_paise - o.tds_paise))';

/** The buyer's GSTIN as printed on the invoice; older invoices without a frozen copy use the shop's current GSTIN. */
function recipientGstin(o) {
  const s = snap(o);
  return s?.recipient ? s.recipient.gstin || null : o.live_gstin || null;
}

export function purchaseRegisterCsv(db, retailerId, month) {
  const args = [retailerId];
  const range = monthRange(month);
  const period = periodSql(range, args);
  const rows = db
    .prepare(
      `SELECT o.*, b.name AS brand_name, b.gstin AS brand_gstin, b.state_code AS brand_state
       FROM orders o JOIN brands b ON b.id = o.brand_id
       WHERE o.retailer_id = ? AND o.invoice_no IS NOT NULL ${period} ORDER BY ${INVOICE_DATE}, o.id`,
    )
    .all(...args);
  for (const r of rows) {
    const s = snap(r);
    r.doc_type = s?.docType || 'Tax invoice';
    if (s?.supplier) Object.assign(r, { brand_name: s.supplier.legalName || r.brand_name, brand_gstin: s.supplier.gstin, brand_state: s.supplier.stateCode });
    r.note = earlier(r, range) ? EARLIER_NOTE : '';
  }
  return toCsv(byRate(db, rows), [
    { label: 'Invoice no', key: 'invoice_no' },
    { label: 'Invoice date', value: (r) => istDate(r.invoiced_at || r.shipped_at) },
    { label: 'Document type', key: 'doc_type' },
    { label: 'Order', value: (r) => `#${r.id}` },
    { label: 'Supplier', key: 'brand_name' },
    { label: 'Supplier GSTIN', key: 'brand_gstin' },
    { label: 'Supplier state', value: (r) => stateName(r.brand_state) },
    { label: 'Place of supply', value: (r) => `${r.ship_state_code}-${stateName(r.ship_state_code)}` },
    ...rateColumns,
    once('Invoice total', (r) => rupees(r.total_paise)),
    once('Credit notes', (r) => rupees(r.credited_paise)),
    { label: 'Terms', value: (r) => (r.terms === 'net60' ? 'Net 60' : 'Paid upfront') },
    { label: 'Due date', value: (r) => istDate(r.due_at) },
    { label: 'Paid on', value: (r) => istDate(r.paid_at) },
    { label: 'Status', value: (r) => ORDER_STATUS[r.status] || r.status },
    // On every rate row, so filtering on the note keeps or drops the whole invoice.
    { label: 'Note', value: (r) => r.note },
  ]);
}

export function salesRegisterCsv(db, brandId, month) {
  const args = [brandId];
  const range = monthRange(month);
  const period = periodSql(range, args);
  const rows = db
    .prepare(
      `SELECT o.*, r.shop_name, r.gstin AS shop_gstin,
              (SELECT COALESCE(SUM(${BRAND_SHARE}), 0) FROM order_issues i WHERE i.order_id = o.id AND i.status = 'credited' AND i.charged_to = 'brand') AS chargeback,
              (SELECT COALESCE(SUM(i.credited_paise - ${BRAND_SHARE}), 0) FROM order_issues i WHERE i.order_id = o.id AND i.status = 'credited' AND i.charged_to = 'brand') AS chargeback_thokly,
              (SELECT GROUP_CONCAT('CN-P' || i.id) FROM order_issues i WHERE i.order_id = o.id AND i.status = 'credited' AND i.charged_to = 'brand') AS chargeback_refs
       FROM orders o JOIN retailers r ON r.id = o.retailer_id
       WHERE o.brand_id = ? AND o.invoice_no IS NOT NULL ${period} ORDER BY ${INVOICE_DATE}, o.id`,
    )
    .all(...args);
  for (const r of rows) {
    const s = snap(r);
    r.doc_type = s?.docType || 'Tax invoice';
    // The buyer as printed on the issued invoice, even if the shop later changed its GSTIN or name.
    if (s?.recipient) Object.assign(r, { shop_name: s.recipient.name, shop_gstin: s.recipient.gstin || null });
    r.note = earlier(r, range) ? EARLIER_NOTE : '';
  }
  return toCsv(byRate(db, rows), [
    { label: 'Invoice no', key: 'invoice_no' },
    { label: 'Invoice date', value: (r) => istDate(r.invoiced_at || r.shipped_at) },
    { label: 'Document type', key: 'doc_type' },
    { label: 'Order', value: (r) => `#${r.id}` },
    { label: 'Buyer', key: 'shop_name' },
    { label: 'Buyer GSTIN', value: (r) => r.shop_gstin || 'Unregistered (B2C)' },
    { label: 'Place of supply', value: (r) => `${r.ship_state_code}-${stateName(r.ship_state_code)}` },
    ...rateColumns,
    once('Invoice total', (r) => rupees(r.total_paise)),
    once('Thokly commission', (r) => rupees(r.commission_paise)),
    once('GST on commission', (r) => rupees(r.commission_gst_paise)),
    once('TCS (GST s.52)', (r) => rupees(r.tcs_paise)),
    once('TDS (s.194-O)', (r) => rupees(r.tds_paise)),
    once('Credit notes charged to you', (r) => rupees(r.chargeback)),
    // The rest of a brand-charged credit note above the payout: Thokly bears it, nothing is clawed back from the brand.
    once('Credit note part covered by Thokly', (r) => rupees(r.chargeback_thokly)),
    once('Credit note refs', (r) => r.chargeback_refs || ''),
    once('Payout', (r) => rupees(r.payout_status === 'void' ? 0 : r.payout_paise)),
    { label: 'Payout status', value: (r) => PAYOUT_STATUS[r.payout_status] || r.payout_status },
    { label: 'Payout date', value: (r) => istDate(r.payout_paid_at) },
    { label: 'Status', value: (r) => ORDER_STATUS[r.status] || r.status },
    // On every rate row, so filtering on the note keeps or drops the whole invoice.
    { label: 'Note', value: (r) => r.note },
  ]);
}

/** HSN-wise summary (GSTR-1 Table 12 style). Freight of a composite supply is reported under the principal item's HSN. */
export function hsnSummaryCsv(db, brandId, month) {
  const args = [brandId];
  const period = periodSql(monthRange(month), args);
  const orders = db.prepare(`SELECT o.*, rr.gstin AS live_gstin FROM orders o JOIN retailers rr ON rr.id = o.retailer_id WHERE o.brand_id = ? AND o.invoice_no IS NOT NULL ${period}`).all(...args);
  const rows = new Map();
  const add = (type, hsn, uqc, rateBp, qty, taxable, tax, inter) => {
    const key = `${type}|${hsn}|${uqc}|${rateBp}`;
    const r = rows.get(key) || { type, hsn, uqc, rateBp, qty: 0, taxable: 0, igst: 0, cgst: 0, sgst: 0 };
    r.qty += qty;
    r.taxable += taxable;
    if (inter) r.igst += tax;
    else {
      r.cgst += tax / 2;
      r.sgst += tax / 2;
    }
    rows.set(key, r);
  };
  const itemsStmt = db.prepare('SELECT * FROM order_items WHERE order_id = ?');
  for (const o of orders) {
    const items = itemsStmt.all(o.id);
    const type = recipientGstin(o) ? 'B2B' : 'B2C';
    for (const it of items) add(type, it.hsn, it.uqc || 'NOS', it.gst_rate_bp, it.qty, it.taxable_paise, it.tax_paise, o.inter_state);
    if (o.shipping_paise) {
      // Freight goes under the HSN whose rate it was taxed at (stored at checkout), with no quantity.
      const principal = items.reduce((best, it) => (!best || it.taxable_paise > best.taxable_paise || (it.taxable_paise === best.taxable_paise && it.gst_rate_bp > best.gst_rate_bp) ? it : best), null);
      const hsn = o.shipping_hsn || principal?.hsn;
      if (hsn) add(type, hsn, 'OTH', o.shipping_rate_bp, 0, o.shipping_paise, o.shipping_tax_paise, o.inter_state);
    }
  }
  const list = [...rows.values()].sort((a, b) => a.type.localeCompare(b.type) || a.hsn.localeCompare(b.hsn) || a.uqc.localeCompare(b.uqc) || a.rateBp - b.rateBp);
  return toCsv(list, [
    { label: 'Type', key: 'type' },
    { label: 'HSN', key: 'hsn' },
    { label: 'UQC', key: 'uqc' },
    { label: 'Total quantity', key: 'qty' },
    { label: 'Rate (%)', value: (r) => r.rateBp / 100 },
    { label: 'Taxable value', value: (r) => rupees(r.taxable) },
    { label: 'IGST', value: (r) => rupees(r.igst) },
    { label: 'CGST', value: (r) => rupees(r.cgst) },
    { label: 'SGST/UTGST', value: (r) => rupees(r.sgst) },
    { label: 'Total value', value: (r) => rupees(r.taxable + r.igst + r.cgst + r.sgst) },
  ]);
}

/** Inter-state invoices to unregistered buyers above this value are reported invoice by invoice (GSTR-1 Table 5, B2CL). */
export const B2CL_LIMIT_PAISE = 1_00_000_00;

/**
 * GSTR-1 working for what the sales register (Table 4, B2B) does not cover, for one brand and month:
 * Table 5 (B2CL) invoice by invoice and rate, Table 7 (B2CS) by place of supply and rate, and Table 8 nil-rated /
 * exempt value by supply type. Supplies are made through Thokly as an e-commerce operator collecting TCS (s.52),
 * so B2C rows carry Thokly's GSTIN. Composition brands file GSTR-4/CMP-08 instead, so their bills are left out.
 */
export function gstr1SummaryCsv(db, brandId, month) {
  const args = [brandId];
  const range = monthRange(month);
  const period = periodSql(range, args);
  const orders = db
    .prepare(`SELECT o.*, rr.gstin AS live_gstin FROM orders o JOIN retailers rr ON rr.id = o.retailer_id WHERE o.brand_id = ? AND o.invoice_no IS NOT NULL AND COALESCE(o.gst_scheme, 'regular') != 'composition' ${period} ORDER BY ${INVOICE_DATE}, o.id`)
    .all(...args);
  const eco = config.company.gstin;
  const pos = (code) => `${code}-${stateName(code)}`;
  const b2cl = [];
  const b2cs = new Map();
  const nil = new Map();
  // An invoice dated in an earlier month (dispatched in this one) is listed on its own flagged rows, never merged into
  // this month's Table 7 / Table 8 totals, so nothing is counted in two months.
  const flagged = [];
  for (const o of orders) {
    const registered = Boolean(recipientGstin(o));
    const note = earlier(o, range) ? EARLIER_NOTE : '';
    const inter = Boolean(o.inter_state);
    const doc = { invoiceNo: o.invoice_no, date: istDate(o.invoiced_at || o.shipped_at), note };
    for (const r of rateRows(db, o)) {
      if (r.exempt) {
        const key = `${inter ? 'Inter' : 'Intra'}-state supplies to ${registered ? 'registered' : 'unregistered'} persons`;
        if (note) flagged.push({ table: '8 Nil-rated / exempt', description: key, nil: r.exempt, ...doc });
        else nil.set(key, (nil.get(key) || 0) + r.exempt);
      }
      if (registered || !r.taxable) continue; // B2B is in the sales register (Table 4)
      if (inter && o.total_paise > B2CL_LIMIT_PAISE) {
        b2cl.push({ ...r, table: '5 B2CL', invoiceValue: o.total_paise, pos: pos(o.ship_state_code), ...doc });
      } else if (note) {
        flagged.push({ table: '7 B2CS', type: 'E', pos: pos(o.ship_state_code), rateBp: r.rateBp, taxable: r.taxable, igst: r.igst, cgst: r.cgst, sgst: r.sgst, ...doc });
      } else {
        const key = `${o.ship_state_code}|${r.rateBp}`;
        const g = b2cs.get(key) || { table: '7 B2CS', type: 'E', pos: pos(o.ship_state_code), rateBp: r.rateBp, taxable: 0, igst: 0, cgst: 0, sgst: 0 };
        for (const k of ['taxable', 'igst', 'cgst', 'sgst']) g[k] += r[k];
        b2cs.set(key, g);
      }
    }
  }
  const rows = [
    ...b2cl,
    ...[...b2cs.values()].sort((a, b) => a.pos.localeCompare(b.pos) || a.rateBp - b.rateBp),
    ...[...nil.entries()].map(([description, value]) => ({ table: '8 Nil-rated / exempt', description, nil: value })),
    ...flagged,
  ];
  const money = (k) => (r) => (r[k] === undefined ? '' : rupees(r[k]));
  return toCsv(rows, [
    { label: 'GSTR-1 table', key: 'table' },
    { label: 'Type', value: (r) => r.type || (r.description ?? '') },
    { label: 'Invoice no', value: (r) => r.invoiceNo || '' },
    { label: 'Invoice date', value: (r) => r.date || '' },
    { label: 'Invoice value', value: money('invoiceValue') },
    { label: 'Place of supply', value: (r) => r.pos || '' },
    { label: 'Rate (%)', value: (r) => (r.rateBp === undefined ? '' : r.rateBp / 100) },
    { label: 'Taxable value', value: money('taxable') },
    { label: 'IGST', value: money('igst') },
    { label: 'CGST', value: money('cgst') },
    { label: 'SGST/UTGST', value: money('sgst') },
    { label: 'Cess', value: (r) => (r.table === '8 Nil-rated / exempt' ? '' : 0) },
    { label: 'Nil-rated / exempt value', value: money('nil') },
    { label: 'E-commerce operator GSTIN', value: (r) => (r.table === '8 Nil-rated / exempt' ? '' : eco) },
    { label: 'Note', value: (r) => r.note || '' },
  ]);
}

/**
 * GSTR-8 working: TCS per supplier GSTIN on invoices dated in the month (the month of supply). An invoice dated in an
 * earlier month but dispatched in this one is listed on its own flagged row, outside this month's totals: its TCS belongs
 * to the GSTR-8 of its invoice month (amend that return if it was filed without it), so nothing is counted twice.
 */
export function gstr8Csv(db, month) {
  const args = [];
  const range = monthRange(month);
  const period = periodSql(range, args);
  const orders = db
    .prepare(
      `SELECT o.*, b.gstin AS brand_gstin, b.name AS brand_name, rr.gstin AS live_gstin FROM orders o JOIN brands b ON b.id = o.brand_id JOIN retailers rr ON rr.id = o.retailer_id
       WHERE o.invoice_no IS NOT NULL ${period} ORDER BY b.name, o.id`,
    )
    .all(...args);
  // TCS (s.52) is on the net value of taxable supplies only, so that is the value reported here.
  const byBrand = new Map();
  const late = [];
  for (const o of orders) {
    const base = tcsBase(db, o);
    const registered = Boolean(recipientGstin(o));
    const v = { gross: base, b2b: registered ? base : 0, b2c: registered ? 0 : base, tcs_igst: o.inter_state ? o.tcs_paise : 0, tcs_intra: o.inter_state ? 0 : o.tcs_paise };
    if (earlier(o, range)) {
      late.push({ gstin: o.brand_gstin, name: o.brand_name, ...v, invoiceNo: o.invoice_no, invoiceDate: istDate(o.invoiced_at || o.shipped_at), note: GSTR8_EARLIER_NOTE });
      continue;
    }
    const r = byBrand.get(o.brand_id) || { gstin: o.brand_gstin, name: o.brand_name, gross: 0, b2b: 0, b2c: 0, tcs_igst: 0, tcs_intra: 0 };
    for (const k of Object.keys(v)) r[k] += v[k];
    byBrand.set(o.brand_id, r);
  }
  return toCsv([...byBrand.values(), ...late], [
    { label: 'Supplier GSTIN', key: 'gstin' },
    { label: 'Supplier', key: 'name' },
    { label: 'Gross value of taxable supplies', value: (r) => rupees(r.gross) },
    { label: 'Returns', value: () => 0 },
    { label: 'Net value', value: (r) => rupees(r.gross) },
    { label: 'of which to registered persons', value: (r) => rupees(r.b2b) },
    { label: 'of which to unregistered persons', value: (r) => rupees(r.b2c) },
    { label: 'TCS IGST', value: (r) => rupees(r.tcs_igst) },
    { label: 'TCS CGST', value: (r) => rupees(Math.floor(r.tcs_intra / 2)) },
    { label: 'TCS SGST/UTGST', value: (r) => rupees(r.tcs_intra - Math.floor(r.tcs_intra / 2)) },
    { label: 'Invoice no', value: (r) => r.invoiceNo || '' },
    { label: 'Invoice date', value: (r) => r.invoiceDate || '' },
    { label: 'Note', value: (r) => r.note || '' },
  ]);
}

export function receivablesCsv(db) {
  const rec = receivables(db);
  return toCsv(rec.rows, [
    { label: 'Order', value: (r) => `#${r.id}` },
    { label: 'Shop', key: 'shop_name' },
    { label: 'City', key: 'city' },
    { label: 'Brand', key: 'brand_name' },
    { label: 'Invoice no', key: 'invoice_no' },
    { label: 'Due date', value: (r) => istDate(r.due_at) },
    { label: 'Days late', value: (r) => (r.daysLate > 0 ? r.daysLate : 0) },
    { label: 'Bucket', key: 'bucket' },
    { label: 'Amount due', value: (r) => rupees(r.due) },
  ]);
}

export function payoutsCsv(db) {
  const rows = payoutsDue(db).flatMap((g) => g.orders.map((o) => ({ ...o, brand_name: g.brandName, gstin: g.gstin })));
  return toCsv(rows, [
    { label: 'Brand', key: 'brand_name' },
    { label: 'Brand GSTIN', key: 'gstin' },
    { label: 'Order', value: (r) => `#${r.id}` },
    { label: 'Delivered', value: (r) => istDate(r.delivered_at) },
    { label: 'Invoice total', value: (r) => rupees(r.total_paise) },
    { label: 'Commission', value: (r) => rupees(r.commission_paise) },
    { label: 'GST on commission', value: (r) => rupees(r.commission_gst_paise) },
    { label: 'TCS', value: (r) => rupees(r.tcs_paise) },
    { label: 'TDS', value: (r) => rupees(r.tds_paise) },
    { label: 'Payout', value: (r) => rupees(r.payout_paise) },
  ]);
}

/** Bank upload files are often read line by line: no line breaks, quotes or commas inside a field. */
const bankSafe = (v) => String(v ?? '').replace(/[\r\n",]+/g, ' ').trim();

/**
 * Bulk-transfer file for the bank, for exactly the brands, orders and amounts the payouts page showed (`batch` is
 * "brandId:orderId-orderId:amountPaise,..." from that page), so the file and the "Mark paid" forms always agree.
 * Refused if any of it changed since (reload the page). Unverified bank accounts are never included.
 */
export function payoutsBankCsv(db, batch) {
  const wanted = String(batch || '')
    .split(',')
    .filter(Boolean)
    .map((part) => {
      const [b, ids, amt] = part.split(':');
      return { brandId: Number(b), orderIds: String(ids || '').split('-').map(Number).filter(Boolean), amount: Number(amt) };
    });
  if (!wanted.length) throw new AppError('Download the bank transfer file from the Brand payouts page.');
  // Each brand and each order at most once: a repeated entry must never pay twice.
  const brandIds = wanted.map((w) => w.brandId);
  const orderIds = wanted.flatMap((w) => w.orderIds);
  if (new Set(brandIds).size !== brandIds.length || new Set(orderIds).size !== orderIds.length) {
    throw new AppError('That bank file link repeats a brand or an order. Download it again from the Brand payouts page.');
  }
  const due = new Map(payoutsDue(db).map((g) => [g.brandId, g]));
  const rows = wanted.map((w) => {
    const g = due.get(w.brandId);
    const byId = new Map((g?.orders || []).map((o) => [o.id, o]));
    const picked = w.orderIds.map((id) => byId.get(id));
    const amount = picked.reduce((s, o) => s + (o ? o.payout_paise : 0), 0);
    if (!g || !g.bank?.bank_account_no || !g.bank?.bank_verified_at || picked.some((o) => !o) || amount !== w.amount || amount <= 0) {
      throw new AppError('Payouts changed since you opened the page (an order, amount or bank account). Reload Brand payouts and download the file again.');
    }
    return { g, picked, amount };
  });
  return toCsv(rows, [
    { label: 'Beneficiary name', value: (r) => bankSafe(r.g.bank.bank_holder) },
    { label: 'Account number', value: (r) => bankSafe(r.g.bank.bank_account_no) },
    { label: 'IFSC', value: (r) => bankSafe(r.g.bank.bank_ifsc) },
    { label: 'Amount', value: (r) => rupees(r.amount) },
    { label: 'Narration', value: (r) => `Thokly payout ${r.picked.length} order${r.picked.length === 1 ? '' : 's'}`.slice(0, 30) },
    { label: 'Brand', value: (r) => bankSafe(r.g.brandName) },
    { label: 'Brand GSTIN', value: (r) => bankSafe(r.g.gstin) },
    { label: 'Orders', value: (r) => r.picked.map((o) => `#${o.id}`).join(' ') },
  ]);
}

/** A brand's catalogue in exactly the columns the CSV import reads, so it can be edited and imported back. */
export function productsCsv(db, brandId) {
  const rows = db.prepare('SELECT * FROM products WHERE brand_id = ? ORDER BY name, id').all(brandId);
  const value = {
    gst_rate: (p) => p.gst_rate_bp / 100,
    wholesale: (p) => rupees(p.wholesale_paise),
    mrp: (p) => rupees(p.mrp_paise),
    uqc: (p) => p.uqc || 'NOS',
    active: (p) => (p.active ? 1 : 0),
    // Textiles above ₹2,500 at 5% were saved with "confirmed with my CA": keep that so the file imports back.
    gst_override: (p) => (/^6[123]/.test(p.hsn) && !/^(630532|630533|6309)/.test(p.hsn) && p.gst_rate_bp === 500 && p.wholesale_paise > 2_500_00 ? 1 : ''),
  };
  return toCsv(rows, IMPORT_COLUMNS.map((c) => ({ label: c, value: value[c] || ((p) => p[c] ?? '') })));
}
