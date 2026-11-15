import { RULES } from '../config.js';

// All money is integer paise. Never use floats for amounts.

const fmt0 = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 0 });
const fmt2 = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Format paise as Indian rupees: 10000000 -> "₹1,00,000"; 36750 -> "₹367.50". */
export function inr(paise) {
  const p = Math.trunc(Number(paise) || 0);
  // A true minus sign (U+2212) for deductions, as typeset money uses: −₹1,320.
  return (p % 100 === 0 ? fmt0.format(p / 100) : fmt2.format(p / 100)).replace(/^-/, '\u2212');
}

/** Whole rupees for dashboard tiles: ₹11,158 (paise dropped, rounded). */
export function inrShort(paise) {
  return fmt0.format(Math.round((Number(paise) || 0) / 100) || 0).replace(/^-/, '\u2212');
}

/** Parse a rupee string ("1,234.5", "₹ 799") into paise. Returns null when invalid. */
export function toPaise(input) {
  if (input === null || input === undefined) return null;
  const s = String(input).replace(/[,\s₹]/g, '');
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return null;
  const [r, f = ''] = s.split('.');
  return Number(r) * 100 + Number((f + '00').slice(0, 2));
}

/** Paise -> plain rupee string for form inputs ("799" or "367.50"). */
export function paiseToInput(paise) {
  const p = Math.trunc(Number(paise) || 0);
  return p % 100 === 0 ? String(p / 100) : (p / 100).toFixed(2);
}

/** Basis points -> "18%" / "0.5%". */
export function pct(bp) {
  const n = Number(bp) || 0;
  if (n % 100 === 0) return `${n / 100}%`;
  return `${(n / 100).toFixed(2).replace(/0$/, '')}%`;
}

/** Integer division rounding half up (non-negative inputs). */
export function roundDiv(a, b) {
  return Math.floor((a + Math.floor(b / 2)) / b);
}

/**
 * GST for one invoice line. Intra-state: CGST + SGST at half rate each (each rounded).
 * Inter-state: IGST at full rate.
 */
export function lineTax(taxablePaise, rateBp, interState) {
  if (interState) return { cgst: 0, sgst: 0, igst: roundDiv(taxablePaise * rateBp, 10000) };
  const half = roundDiv(taxablePaise * rateBp, 20000);
  return { cgst: half, sgst: half, igst: 0 };
}

/** Landed cost per unit for the retailer (wholesale + GST at full rate). */
export function landedUnitPaise(wholesalePaise, rateBp) {
  return wholesalePaise + roundDiv(wholesalePaise * rateBp, 10000);
}

/** Retailer margin in basis points vs MRP. Negative when landed cost exceeds MRP. */
export function marginBp(wholesalePaise, rateBp, mrpPaise) {
  if (!mrpPaise) return 0;
  const landed = landedUnitPaise(wholesalePaise, rateBp);
  return Math.round(((mrpPaise - landed) * 10000) / mrpPaise);
}

/**
 * Thokly's deductions from the brand payout. Commission is on goods only; TCS (GST s.52) and
 * TDS (s.194-O) are on the full taxable value of the supply (goods + freight).
 */
export function brandDeductions(goodsPaise, commissionBp, taxablePaise = goodsPaise, tcsBasePaise = taxablePaise) {
  const commission = roundDiv(goodsPaise * commissionBp, 10000);
  const commissionGst = roundDiv(commission * RULES.commissionGstBp, 10000);
  // TCS (GST s.52) is collected only on taxable supplies, never on nil-rated/exempt lines.
  const tcs = roundDiv(tcsBasePaise * RULES.tcsBp, 10000);
  const tds = roundDiv(taxablePaise * RULES.tdsBp, 10000);
  return { commission, commissionGst, tcs, tds };
}

/** Shipping charged on a brand order: flat fee unless the goods value reaches the free-shipping threshold. */
export function shippingFor(goodsPaise, feePaise, freeAbovePaise) {
  if (!feePaise || feePaise <= 0) return 0;
  if (freeAbovePaise && goodsPaise >= freeAbovePaise) return 0;
  return feePaise;
}

/**
 * Price a brand order.
 * lines: [{ unitPaise, qty, gstRateBp, ... }]
 */
export function priceOrder(lines, { interState, commissionBp, shippingPaise = 0, scheme = 'regular' }) {
  let subtotal = 0;
  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  const items = lines.map((l) => {
    const taxable = l.unitPaise * l.qty;
    const t = lineTax(taxable, l.gstRateBp, interState);
    subtotal += taxable;
    cgst += t.cgst;
    sgst += t.sgst;
    igst += t.igst;
    return { ...l, taxable, tax: t.cgst + t.sgst + t.igst };
  });
  // Freight is part of a composite supply: taxed at the rate of the principal supply (largest line by value).
  let shippingTax = 0;
  let shipRateBp = 0;
  let shipHsn = null;
  if (shippingPaise > 0) {
    const principal = items.reduce((best, it) => (!best || it.taxable > best.taxable || (it.taxable === best.taxable && it.gstRateBp > best.gstRateBp) ? it : best), null);
    shipRateBp = principal ? principal.gstRateBp : 0;
    shipHsn = principal?.hsn ?? null;
    const t = lineTax(shippingPaise, shipRateBp, interState);
    cgst += t.cgst;
    sgst += t.sgst;
    igst += t.igst;
    shippingTax = t.cgst + t.sgst + t.igst;
  }
  const taxable = subtotal + shippingPaise;
  const tax = cgst + sgst + igst;
  const total = taxable + tax;
  // A composition supplier's goods are taxable supplies even though no GST is charged on the bill of supply,
  // so TCS (s.52) applies to their whole value. For regular suppliers, nil-rated/exempt lines are left out.
  const tcsBase = scheme === 'composition' ? taxable : items.reduce((s, it) => s + (it.gstRateBp > 0 ? it.taxable : 0), 0) + (shipRateBp > 0 ? shippingPaise : 0);
  const d = brandDeductions(subtotal, commissionBp, taxable, tcsBase);
  for (const v of [subtotal, taxable, tax, total, d.commission, d.tcs, d.tds]) if (!Number.isSafeInteger(v)) throw new RangeError('Amount out of range');
  const payout = total - d.commission - d.commissionGst - d.tcs - d.tds;
  return { items, subtotal, shipping: shippingPaise, shippingTax, shipRateBp, shipHsn, tcsBase, taxable, cgst, sgst, igst, tax, total, ...d, payout };
}
