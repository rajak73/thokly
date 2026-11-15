// Bank references (UTR, UPI / IMPS ref, cheque no.): one bank credit is recorded once, for one shop.
import { AppError } from './errors.js';

/** How references are compared: case and spaces don't make a different transfer. */
export const normRef = (s) => String(s ?? '').toUpperCase().replace(/ /g, '');
// The same expression as the idx_payments_ref / idx_claims_ref indexes in db.js, so these lookups use them.
const norm = (col) => `UPPER(REPLACE(${col}, ' ', ''))`;

/** The payment (any shop) already recorded with this reference, or null. */
export function paymentWithReference(db, reference) {
  const ref = normRef(reference);
  if (ref.length < 4) return null;
  return (
    db
      .prepare(
        `SELECT p.id, p.retailer_id, p.amount_paise, r.shop_name, (SELECT MIN(a.order_id) FROM payment_allocations a WHERE a.payment_id = p.id) AS order_id
         FROM payments p JOIN retailers r ON r.id = p.retailer_id WHERE ${norm('p.reference')} = ? ORDER BY p.id LIMIT 1`,
      )
      .get(ref) || null
  );
}

/** Another shop's open or confirmed payment report with this reference, or null. */
export function otherShopClaim(db, retailerId, reference) {
  const ref = normRef(reference);
  if (ref.length < 4) return null;
  return (
    db
      .prepare(
        `SELECT c.id, c.retailer_id, r.shop_name FROM payment_claims c JOIN retailers r ON r.id = c.retailer_id
         WHERE ${norm('c.reference')} = ? AND c.status != 'rejected' AND c.retailer_id != ? ORDER BY c.id LIMIT 1`,
      )
      .get(ref, retailerId) || null
  );
}

/** Ops recording money: a reference can be recorded once (one bank credit; several orders share it through allocations). */
export function assertNewReference(db, retailerId, reference) {
  const p = paymentWithReference(db, reference);
  if (p) {
    const where = p.retailer_id === retailerId ? `for this shop${p.order_id ? ` (order #${p.order_id})` : ''}` : `for another shop, ${p.shop_name}`;
    throw new AppError(`Reference ${String(reference).trim()} is already recorded ${where}. One bank credit is recorded once: check the bank statement for the right UTR.`);
  }
  const c = otherShopClaim(db, retailerId, reference);
  if (c) throw new AppError(`${c.shop_name} has reported a payment with reference ${String(reference).trim()} (Money → Payments reported). One bank credit belongs to one shop: check which one it is first.`);
}
