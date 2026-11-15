// Thokly's own tax invoices to brands for its commission (so GST on commission is claimable as ITC).
import { config, RULES } from '../config.js';
import { tx } from '../db.js';
import { clock, nowIso, financialYear } from '../lib/dates.js';
import { monthRange } from './reports.js';
import { audit, notify } from './accounts.js';
import { AppError } from './errors.js';

/** "2026-11" for the IST month before `now`. */
export function previousMonth(now = clock.now()) {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth(); // 0-based current month = previous month 1-based
  return m === 0 ? `${y - 1}-12` : `${y}-${String(m).padStart(2, '0')}`;
}

function nextNumber(db, when) {
  const fy = financialYear(when).replace('-', '');
  const prefix = `TKC/${fy}/`;
  const n = db.prepare('SELECT COUNT(*) AS n FROM commission_invoices WHERE invoice_no LIKE ?').get(`${prefix}%`).n + 1;
  return `${prefix}${String(n).padStart(5, '0')}`;
}

/**
 * Issue one commission invoice per brand for the month. Orders follow the GST registers' month rule (the invoice date):
 * invoices dated in that IST month, plus invoices dated earlier but dispatched in it that no earlier commission invoice
 * covered (an e-invoice number reserved before the month closed). Each order is billed once. Idempotent.
 */
export function issueCommissionInvoices(db, month = previousMonth()) {
  const range = monthRange(month);
  if (!range) throw new AppError('Month looks like 2026-11.');
  // A month is invoiced once, so it must be over: later shipments would never be covered.
  if (range[1] > clock.now().toISOString()) throw new AppError(`${month} has not ended yet. Commission invoices are issued after the month closes.`);
  let issued = 0;
  tx(db, () => {
    const rows = db
      .prepare(
        `SELECT o.brand_id, SUM(o.commission_paise) AS taxable, SUM(o.commission_gst_paise) AS gst, json_group_array(o.id) AS ids FROM orders o
         WHERE o.invoice_no IS NOT NULL AND o.commission_paise > 0
           AND ((COALESCE(o.invoiced_at, o.shipped_at) >= ? AND COALESCE(o.invoiced_at, o.shipped_at) < ?)
                OR (COALESCE(o.invoiced_at, o.shipped_at) < ? AND o.shipped_at >= ? AND o.shipped_at < ?))
           AND NOT EXISTS (SELECT 1 FROM commission_invoices ci, json_each(ci.order_ids) j WHERE ci.brand_id = o.brand_id AND j.value = o.id)
         GROUP BY o.brand_id`,
      )
      .all(range[0], range[1], range[0], range[0], range[1]);
    for (const r of rows) {
      if (db.prepare('SELECT 1 FROM commission_invoices WHERE brand_id = ? AND month = ?').get(r.brand_id, month)) continue;
      const b = db.prepare('SELECT * FROM brands WHERE id = ?').get(r.brand_id);
      const intra = b.state_code === config.company.stateCode;
      // The GST on this invoice is exactly the GST already deducted from payouts (rounded per order), so ITC matches.
      const tax = r.gst;
      const cgst = intra ? Math.floor(tax / 2) : 0;
      const sgst = intra ? tax - cgst : 0;
      const igst = intra ? 0 : tax;
      const no = nextNumber(db, clock.now());
      // Frozen parties: later profile edits never change an issued tax invoice.
      const snapshot = {
        supplier: { legalName: config.company.legalName, address: config.company.address, gstin: config.company.gstin, stateCode: config.company.stateCode, sac: config.company.commissionSac },
        recipient: { legalName: b.legal_name || b.name, address: b.pickup_address || b.city, pincode: b.pickup_pincode || '', gstin: b.gstin, stateCode: b.state_code },
        rateBp: RULES.commissionGstBp,
      };
      db.prepare(
        'INSERT INTO commission_invoices (brand_id, month, invoice_no, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise, order_ids, created_at, snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(b.id, month, no, r.taxable, cgst, sgst, igst, r.taxable + cgst + sgst + igst, r.ids, nowIso(), JSON.stringify(snapshot));
      notify(db, b.user_id, `Thokly's commission invoice ${no} for ${month} is ready. Use it to claim input tax credit on the GST on commission.`, '/brand/commission-invoices');
      audit(db, null, 'commission_invoice', 'brand', b.id, { month, no });
      issued++;
    }
  });
  return issued;
}

export function listCommissionInvoices(db, brandId) {
  return db.prepare('SELECT * FROM commission_invoices WHERE brand_id = ? ORDER BY month DESC').all(brandId);
}

export function getCommissionInvoice(db, brandId, id) {
  return db.prepare('SELECT * FROM commission_invoices WHERE id = ? AND brand_id = ?').get(Number(id) || 0, brandId) || null;
}

/** All commission invoices with the brand, newest month first (ops). */
export function listAllCommissionInvoices(db) {
  return db.prepare('SELECT c.*, b.name AS brand_name, b.gstin AS brand_gstin FROM commission_invoices c JOIN brands b ON b.id = c.brand_id ORDER BY c.month DESC, b.name LIMIT 500').all();
}

/** "2026-11" -> "November 2026". */
export function monthLabel(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ''));
  if (!m) return String(month || '');
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 15)).toLocaleString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}
