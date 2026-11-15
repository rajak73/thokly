// "I've paid": a shop reports a UPI / bank payment it made; ops confirms it against the bank statement.
// While a claim is pending (for a few days at most) the order is not auto-cancelled and not chased as overdue.
import { tx } from '../db.js';
import { clock, nowIso, istDayIndex, istDateInput, addDays } from '../lib/dates.js';
import { inr, toPaise } from '../lib/money.js';
import { AppError, notFound } from './errors.js';
import { audit, notify, notifyAdmins, clean } from './accounts.js';
import { recordPayment, checkoutSiblings, recordCheckoutPayment, recordUpfrontPart } from './orders.js';
import { paymentWithReference, otherShopClaim, normRef } from './references.js';
import { recordShopPayment, payableOrders } from './collections.js';
import { addRefund } from './ledger.js';
import { CLAIM_GRACE_DAYS, activeClaims, claimCoveredOrderIds } from './credit.js';

export { CLAIM_GRACE_DAYS, activeClaims, claimCoveredOrderIds };

const METHODS = ['upi', 'neft', 'imps', 'cheque', 'other'];
const graceStart = (now) => addDays(now, -CLAIM_GRACE_DAYS).toISOString();
/** A Pay-now order cancelled for non-payment can still be paid late (the money is then refunded) for this long. */
export const LATE_PAYMENT_DAYS = 30;

/** Money for a Pay-now order that was closed before anything was received: the shop may report it to get it back. */
export function latePayable(o, now = clock.now()) {
  return (
    o.terms === 'upfront' &&
    (o.status === 'cancelled' || o.status === 'declined') &&
    o.payment_status === 'void' &&
    Boolean(o.closed_at) &&
    now.getTime() - new Date(o.closed_at).getTime() <= LATE_PAYMENT_DAYS * 86_400_000
  );
}

function parseClaim(f, { due, max }) {
  const amount = typeof f.amount === 'number' ? f.amount : toPaise(f.amount);
  if (!amount || amount <= 0) throw new AppError('Enter the amount you paid.');
  // Paying a little more than due is fine (the extra is refunded); far more is almost always a typo.
  if (amount > max) throw new AppError(`That is much more than is due (${inr(due)}). Check the amount you paid, or message Thokly support.`);
  const method = METHODS.includes(f.method) ? f.method : null;
  if (!method) throw new AppError('Choose how you paid.');
  const reference = clean(f.reference, 60);
  if (reference.length < 4) throw new AppError('Enter the UTR / UPI reference number from your bank or UPI app.');
  const paidOn = String(f.paid_on || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) throw new AppError('Enter the date you paid.');
  const d = new Date(`${paidOn}T12:00:00+05:30`);
  const now = clock.now();
  if (Number.isNaN(d.getTime()) || istDayIndex(d) > istDayIndex(now)) throw new AppError('The payment date cannot be in the future.');
  if (istDayIndex(now) - istDayIndex(d) > 60) throw new AppError('For payments older than 60 days, please message Thokly support with the bank statement.');
  return { amount, method, reference, paidOn, date: d };
}

/**
 * A shop reports a payment: for one order (orderId), for several Pay-now orders of the order's checkout paid with one
 * transfer (an amount above the order's own due), or towards everything due on its account (orderId null).
 */
export function createClaim(db, retailer, userId, orderId, form) {
  return tx(db, () => {
    const now = clock.now();
    let due;
    let o = null;
    let together = [];
    let late = false;
    if (orderId) {
      o = db.prepare('SELECT * FROM orders WHERE id = ? AND retailer_id = ?').get(Number(orderId) || 0, retailer.id);
      if (!o) throw notFound('Order');
      late = latePayable(o, now);
      const payable =
        late ||
        (o.payment_status === 'unpaid' &&
          ((o.terms === 'upfront' && o.status === 'placed') || (o.terms === 'net60' && (o.status === 'shipped' || o.status === 'delivered'))));
      if (!payable) throw new AppError(o.payment_status === 'paid' ? `Order #${o.id} is already paid. Thank you!` : `Order #${o.id} has nothing to pay right now.`);
      due = late ? o.total_paise : o.total_paise - o.credited_paise - o.allocated_paise;
      together = late ? [] : checkoutSiblings(db, o);
    } else {
      due = payableOrders(db, retailer.id).reduce((s, x) => s + x.due, 0);
      if (!due) throw new AppError('You have no invoices due right now.');
      if (db.prepare("SELECT 1 FROM payment_claims WHERE retailer_id = ? AND order_id IS NULL AND status = 'pending'").get(retailer.id)) {
        throw new AppError('You already told us about a payment. We are checking it.');
      }
    }
    const checkoutDue = due + together.reduce((s, x) => s + x.due, 0);
    const c = parseClaim(form, { due: checkoutDue, max: 2 * checkoutDue });
    // More than this order needs, with other orders of the checkout still unpaid: one transfer for all of them.
    const checkoutRef = together.length && c.amount > due ? o.checkout_ref : null;
    if (o) {
      const ids = [o.id, ...(checkoutRef ? together.map((x) => x.id) : [])];
      const busy = db
        .prepare(
          `SELECT 1 FROM payment_claims WHERE retailer_id = ? AND status = 'pending'
             AND (order_id IN (${ids.map(() => '?').join(', ')}) OR (checkout_ref IS NOT NULL AND checkout_ref = ?))`,
        )
        .get(retailer.id, ...ids, o.checkout_ref || '');
      if (busy) throw new AppError(ids.length > 1 ? 'You already told us about a payment for one of these orders. We are checking it.' : 'You already told us about a payment for this order. We are checking it.');
    }
    const ref = normRef(c.reference);
    if (db.prepare("SELECT 1 FROM payment_claims WHERE retailer_id = ? AND UPPER(REPLACE(reference, ' ', '')) = ?").get(retailer.id, ref) || paymentWithReference(db, c.reference)?.retailer_id === retailer.id) {
      throw new AppError('This UTR / reference was already reported or recorded. If you paid again, use the new transaction’s reference.');
    }
    // One bank credit belongs to one shop: a reference another account already reported (or that is recorded) is refused.
    if (paymentWithReference(db, c.reference) || otherShopClaim(db, retailer.id, c.reference)) {
      throw new AppError('This UTR / reference is already registered with Thokly for another account. Check the number in your bank or UPI app; if one transfer paid for two shops, message Thokly support.');
    }
    if (o && istDayIndex(c.date) < istDayIndex(o.terms === 'net60' ? o.shipped_at : o.placed_at)) throw new AppError('The payment date is before this order was placed or invoiced.');
    const info = db
      .prepare(
        `INSERT INTO payment_claims (retailer_id, order_id, amount_paise, method, reference, paid_on, created_by, created_at, checkout_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(retailer.id, o ? o.id : null, c.amount, c.method, c.reference, c.paidOn, userId, now.toISOString(), checkoutRef);
    const id = Number(info.lastInsertRowid);
    const what = !o
      ? ' towards its dues'
      : checkoutRef
        ? ` for orders #${[o.id, ...together.map((x) => x.id)].join(', #')} (one checkout)`
        : late
          ? ` for order #${o.id}, which was ${o.status} before it was paid: if the money is in the bank, confirming records it and refunds it`
          : ` for order #${o.id}`;
    notifyAdmins(db, `${retailer.shop_name} reports paying ${inr(c.amount)} (${c.method.toUpperCase()} ${c.reference}, ${c.paidOn})${what}. Check the bank and confirm.`, '/admin/payment-claims');
    audit(db, userId, 'payment_claim', 'retailer', retailer.id, { claimId: id, orderId: o ? o.id : null, checkoutRef, late, amount: c.amount, reference: c.reference });
    return { id, amount: c.amount, orders: o ? [o.id, ...(checkoutRef ? together.map((x) => x.id) : [])] : [], late };
  });
}

export function listClaims(db, status = 'pending') {
  return db
    .prepare(
      `SELECT c.*, r.shop_name, r.city, u.phone, o.terms, o.status AS order_status, o.payment_status,
              o.total_paise - o.credited_paise - o.allocated_paise AS order_due
       FROM payment_claims c JOIN retailers r ON r.id = c.retailer_id JOIN users u ON u.id = r.user_id LEFT JOIN orders o ON o.id = c.order_id
       WHERE (? = 'all' OR c.status = ?) ORDER BY c.status != 'pending', c.created_at, c.id LIMIT 300`,
    )
    .all(status, status)
    .map((c) => ({
      ...c,
      accountDue: c.order_id ? null : payableOrders(db, c.retailer_id).reduce((s, x) => s + x.due, 0),
      // One transfer for several Pay-now orders: the orders of that checkout still waiting for payment.
      checkoutOrders: c.checkout_ref
        ? db
            .prepare("SELECT id, total_paise - credited_paise - allocated_paise AS due FROM orders WHERE checkout_ref = ? AND retailer_id = ? AND terms = 'upfront' AND status = 'placed' AND payment_status = 'unpaid' ORDER BY id")
            .all(c.checkout_ref, c.retailer_id)
        : null,
      // The same bank reference already recorded, or reported by another shop: almost always a duplicate.
      duplicate: c.status === 'pending' ? paymentWithReference(db, c.reference) || otherShopClaim(db, c.retailer_id, c.reference) : null,
    }));
}

function pendingClaim(db, claimId) {
  const c = db.prepare('SELECT * FROM payment_claims WHERE id = ?').get(Number(claimId) || 0);
  if (!c) throw notFound('Payment report');
  if (c.status !== 'pending') throw new AppError(`This payment report was already ${c.status}.`);
  return c;
}

/**
 * Money for an order that was cancelled or declined before it arrived: record it as received on the order and
 * queue the full amount as a refund to the shop.
 */
function lateReceipt(db, c, o, adminId) {
  const pay = db
    .prepare('INSERT INTO payments (retailer_id, amount_paise, method, reference, received_on, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(c.retailer_id, c.amount_paise, c.method, c.reference, c.paid_on, adminId, nowIso());
  const paymentId = Number(pay.lastInsertRowid);
  db.prepare('INSERT INTO payment_allocations (payment_id, order_id, amount_paise) VALUES (?, ?, ?)').run(paymentId, o.id, c.amount_paise);
  db.prepare('UPDATE orders SET allocated_paise = allocated_paise + ? WHERE id = ?').run(c.amount_paise, o.id);
  addRefund(db, o.id, c.amount_paise, `Payment received after order #${o.id} was ${o.status}`);
  return paymentId;
}

/**
 * Ops found the money in the bank: record it with the date it reached the bank (prefilled from the shop's report,
 * checked by ops), so on-time payments count as on time and a late one is not passed off as early.
 */
export function confirmClaim(db, adminId, claimId, { receivedOn } = {}) {
  return tx(db, () => {
    const c = pendingClaim(db, claimId);
    const r = db.prepare('SELECT * FROM retailers WHERE id = ?').get(c.retailer_id);
    const bankDate = String(receivedOn || c.paid_on).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(bankDate)) throw new AppError('Enter the date the money reached the bank.');
    const prior = paymentWithReference(db, c.reference);
    if (prior) {
      throw new AppError(`A payment with reference ${c.reference} is already recorded for ${prior.retailer_id === r.id ? r.shop_name : `another shop, ${prior.shop_name}`}. Reject this report as a duplicate.`);
    }
    // Close the report first: recording the payment below closes any other pending report it matches.
    db.prepare("UPDATE payment_claims SET status = 'confirmed', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'").run(adminId, nowIso(), c.id);
    let message;
    let paymentId = null;
    const base = { userId: adminId, method: c.method, reference: c.reference };
    c.paid_on = bankDate;
    const checkoutOpen = c.checkout_ref
      ? db.prepare("SELECT COUNT(*) AS n FROM orders WHERE checkout_ref = ? AND retailer_id = ? AND terms = 'upfront' AND status = 'placed' AND payment_status = 'unpaid'").get(c.checkout_ref, r.id).n
      : 0;
    if (checkoutOpen) {
      // One transfer for several Pay-now orders of one checkout (recordCheckoutPayment tells the shop what it paid).
      paymentId = recordCheckoutPayment(db, r.id, c.checkout_ref, { amount: c.amount_paise, firstOrderId: c.order_id, ...base, paidOn: c.paid_on }).paymentId;
      message = 'checkout';
    } else if (c.order_id) {
      const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(c.order_id);
      if ((o.status === 'cancelled' || o.status === 'declined') && o.payment_status !== 'void') {
        throw new AppError(`Order #${o.id} was ${o.status} after a payment was already recorded (${o.payment_status}); its refund is already queued. Reject this report as a duplicate.`);
      }
      if (o.status === 'cancelled' || o.status === 'declined') {
        paymentId = lateReceipt(db, c, o, adminId);
        message = `We received your payment of ${inr(c.amount_paise)} for order #${o.id}, but the order had been ${o.status}. The full amount will be refunded to you.`;
      } else if (o.payment_status !== 'unpaid') {
        throw new AppError(`Order #${o.id} is already ${o.payment_status}. Reject this report with a note, or refund the money from the refunds queue.`);
      } else {
        const due = o.total_paise - o.credited_paise - o.allocated_paise;
        if (c.amount_paise === due) {
          recordPayment(db, o.id, { ...base, expectedAmount: due, paidOn: c.paid_on });
        } else if (o.terms === 'net60') {
          recordShopPayment(db, { retailerId: r.id, amount: c.amount_paise, ...base, receivedOn: c.paid_on });
        } else if (c.amount_paise > due) {
          // Paid more than the order now needs (e.g. quantities changed): record the due amount, refund the rest.
          recordPayment(db, o.id, { ...base, expectedAmount: due, paidOn: c.paid_on });
          // The extra money is recorded as received on the order too (so payments match the bank), then refunded.
          const extra = c.amount_paise - due;
          const xp = db
            .prepare('INSERT INTO payments (retailer_id, amount_paise, method, reference, received_on, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(r.id, extra, c.method, `${c.reference}-X`, c.paid_on, 'Paid above the order total; refunded', adminId, nowIso());
          db.prepare('INSERT INTO payment_allocations (payment_id, order_id, amount_paise) VALUES (?, ?, ?)').run(Number(xp.lastInsertRowid), o.id, extra);
          db.prepare('UPDATE orders SET allocated_paise = allocated_paise + ? WHERE id = ?').run(extra, o.id);
          addRefund(db, o.id, extra, `Paid ${inr(c.amount_paise)} for order #${o.id}, which needed ${inr(due)}`);
        } else {
          // Less than the order needs: recorded as a part payment; the brand gets the order once the rest arrives.
          paymentId = recordUpfrontPart(db, o.id, { amount: c.amount_paise, ...base, paidOn: c.paid_on }).paymentId;
        }
        message = `Payment of ${inr(c.amount_paise)} for order #${o.id} confirmed. Thank you!`;
      }
    } else {
      paymentId = recordShopPayment(db, { retailerId: r.id, amount: c.amount_paise, ...base, receivedOn: c.paid_on }).paymentId;
      message = `Payment of ${inr(c.amount_paise)} confirmed and applied to your oldest invoices. Thank you!`;
    }
    paymentId ??= db.prepare('SELECT MAX(id) AS id FROM payments WHERE retailer_id = ?').get(r.id).id;
    db.prepare('UPDATE payment_claims SET payment_id = ? WHERE id = ?').run(paymentId, c.id);
    // recordPayment / recordShopPayment already told the shop; only a late receipt needs its own message.
    if (paymentId && message.includes('refunded')) notify(db, r.user_id, message, `/orders/${c.order_id}`);
    audit(db, adminId, 'payment_claim_confirmed', 'retailer', r.id, { claimId: c.id, amount: c.amount_paise });
    return { claimId: c.id, amount: c.amount_paise };
  });
}

/** The money is not in the bank (or does not match): tell the shop why. */
export function rejectClaim(db, adminId, claimId, noteInput) {
  const note = clean(noteInput, 300);
  if (note.length < 5) throw new AppError('Tell the shop why (for example: no payment with that UTR reached us).');
  return tx(db, () => {
    const c = pendingClaim(db, claimId);
    db.prepare("UPDATE payment_claims SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ? AND status = 'pending'").run(adminId, nowIso(), note, c.id);
    const userId = db.prepare('SELECT user_id FROM retailers WHERE id = ?').get(c.retailer_id).user_id;
    notify(db, userId, `We could not match your payment of ${inr(c.amount_paise)} (ref ${c.reference}): ${note}`, c.order_id ? `/orders/${c.order_id}` : '/account');
    audit(db, adminId, 'payment_claim_rejected', 'retailer', c.retailer_id, { claimId: c.id, note });
  });
}

export function pendingClaimsCount(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM payment_claims WHERE status = 'pending'").get().n;
}

/** The shop's latest pending claim for an order (its own, or one transfer for its checkout), or for its account. */
export function claimFor(db, retailerId, orderId) {
  if (!orderId) return db.prepare("SELECT * FROM payment_claims WHERE retailer_id = ? AND order_id IS NULL AND status = 'pending' ORDER BY id DESC LIMIT 1").get(retailerId);
  const o = db.prepare('SELECT checkout_ref FROM orders WHERE id = ? AND retailer_id = ?').get(Number(orderId) || 0, retailerId);
  return db
    .prepare("SELECT * FROM payment_claims WHERE retailer_id = ? AND status = 'pending' AND (order_id = ? OR (checkout_ref IS NOT NULL AND checkout_ref = ?)) ORDER BY id DESC LIMIT 1")
    .get(retailerId, Number(orderId) || 0, o?.checkout_ref || '');
}

export { istDateInput };
