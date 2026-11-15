// Money on an order after checkout: credit notes, moving overpayments to other invoices, refunds owed to shops.
import { tx } from '../db.js';
import { nowIso } from '../lib/dates.js';
import { inr } from '../lib/money.js';
import { AppError, notFound } from './errors.js';
import { audit, notify, notifyAdmins, clean } from './accounts.js';
import { reviewBumps, followMovedPayment } from './credit.js';

/** Record money Thokly owes a shop. Ops sends it and marks it sent with the bank reference. */
export function addRefund(db, orderId, amount, reason) {
  if (!(amount > 0)) return 0;
  const o = db.prepare('SELECT retailer_id FROM orders WHERE id = ?').get(orderId);
  db.prepare('INSERT INTO refunds (order_id, retailer_id, amount_paise, reason, created_at) VALUES (?, ?, ?, ?, ?)').run(orderId, o.retailer_id, amount, reason, nowIso());
  db.prepare('UPDATE orders SET refunded_paise = refunded_paise + ? WHERE id = ?').run(amount, orderId);
  const r = db.prepare('SELECT user_id, shop_name, refund_upi, refund_account_no FROM retailers WHERE id = ?').get(o.retailer_id);
  notifyAdmins(db, `Refund due: ${inr(amount)} to ${r.shop_name} for order #${orderId} (${reason}).`, '/admin/refunds');
  // Without refund details ops cannot send it: ask the shop straight away.
  if (!r.refund_upi && !r.refund_account_no) notify(db, r.user_id, `We owe you ${inr(amount)} for order #${orderId}. Add your UPI ID or bank account under Credit & account so we can send it.`, '/account');
  return amount;
}

/**
 * Move up to `amount` already paid on order `o` to the shop's other open Net 60 invoices, oldest due
 * first (invoices with a pending return last). Payment allocations follow the money, so statements stay exact.
 */
function reallocate(db, o, amount) {
  const targets = db
    .prepare(
      `SELECT x.id, x.total_paise - x.credited_paise - x.allocated_paise AS due FROM orders x
       WHERE x.retailer_id = ? AND x.id != ? AND x.terms = 'net60' AND x.payment_status = 'unpaid' AND x.status IN ('shipped','delivered')
         AND x.total_paise - x.credited_paise - x.allocated_paise > 0
       ORDER BY EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = x.id AND rt.status = 'requested'), x.due_at, x.id`,
    )
    .all(o.retailer_id, o.id);
  const sources = db.prepare('SELECT payment_id, amount_paise FROM payment_allocations WHERE order_id = ? ORDER BY payment_id DESC').all(o.id);
  const shrink = db.prepare('UPDATE payment_allocations SET amount_paise = amount_paise - ? WHERE payment_id = ? AND order_id = ?');
  const drop = db.prepare('DELETE FROM payment_allocations WHERE payment_id = ? AND order_id = ?');
  const grow = db.prepare(
    'INSERT INTO payment_allocations (payment_id, order_id, amount_paise) VALUES (?, ?, ?) ON CONFLICT (payment_id, order_id) DO UPDATE SET amount_paise = amount_paise + excluded.amount_paise',
  );
  const alloc = db.prepare('UPDATE orders SET allocated_paise = allocated_paise + ? WHERE id = ?');
  const now = nowIso();
  let moved = 0;
  const touched = [];
  for (const t of targets) {
    if (moved >= amount || !sources.length) break;
    let need = Math.min(t.due, amount - moved);
    let into = 0;
    while (need > 0 && sources.length) {
      const s = sources[0];
      const m = Math.min(need, s.amount_paise);
      if (m === s.amount_paise) {
        drop.run(s.payment_id, o.id);
        sources.shift();
      } else {
        shrink.run(m, s.payment_id, o.id);
        s.amount_paise -= m;
      }
      const before = db.prepare('SELECT allocated_paise FROM orders WHERE id = ?').get(t.id).allocated_paise;
      grow.run(s.payment_id, t.id, m);
      alloc.run(-m, o.id);
      alloc.run(m, t.id);
      // A limit increase earned by this payment follows the money to the invoice it now pays.
      followMovedPayment(db, s.payment_id, t.id, m, before);
      need -= m;
      into += m;
    }
    if (!into) continue;
    moved += into;
    touched.push(t.id);
    if (into === t.due) db.prepare("UPDATE orders SET payment_status = 'paid', paid_at = ? WHERE id = ?").run(now, t.id);
  }
  return { moved, touched };
}

/**
 * Apply a credit note to an order (capped at what is still uncredited). The shop owes less; money it
 * already paid beyond the new balance is first used for its other open invoices, and only the rest is refunded.
 */
export function applyCredit(db, orderId, amount, reason) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  const applied = Math.max(0, Math.min(Math.round(amount), o.total_paise - o.credited_paise));
  const out = { applied, adjusted: 0, adjustedTo: [], refund: 0, limit: null };
  if (!applied) return out;
  db.prepare('UPDATE orders SET credited_paise = credited_paise + ? WHERE id = ?').run(applied, o.id);
  const owed = o.total_paise - o.credited_paise - applied;
  const excess = o.allocated_paise - o.refunded_paise - owed;
  if (excess > 0) {
    const { moved, touched } = reallocate(db, o, excess);
    out.adjusted = moved;
    out.adjustedTo = touched;
    out.refund = addRefund(db, o.id, excess - moved, reason);
  }
  if (o.payment_status === 'unpaid') {
    const left = db.prepare('SELECT total_paise - credited_paise - allocated_paise + refunded_paise AS v FROM orders WHERE id = ?').get(o.id).v;
    if (left <= 0) db.prepare("UPDATE orders SET payment_status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE id = ?").run(nowIso(), o.id);
  }
  // A limit increase earned by paying this invoice goes if the credit note takes that payment below the threshold.
  out.limit = reviewBumps(db, o.id);
  if (out.limit) audit(db, null, 'credit_limit_withdrawn', 'retailer', o.retailer_id, { orderId: o.id, ...out.limit, reason });
  return out;
}

/** Plain-language summary of what a credit note did, for notifications. */
export function creditMessage(c) {
  const parts = [`${inr(c.applied)} credit note issued`];
  if (c.adjusted) parts.push(`${inr(c.adjusted)} of what you already paid now counts towards order${c.adjustedTo.length === 1 ? '' : 's'} #${c.adjustedTo.join(', #')}`);
  if (c.refund) parts.push(`${inr(c.refund)} will be refunded to your bank account`);
  if (c.limit) parts.push(`your Net 60 limit is back to ${inr(c.limit.to)}, because the on-time payment that raised it has been credited back`);
  return parts.join('; ');
}

export function listRefunds(db, status = 'due') {
  return db
    .prepare(
      `SELECT f.*, r.shop_name, r.city, r.refund_upi, r.refund_account_name, r.refund_account_no, r.refund_ifsc, r.refund_updated_at, u.phone, o.invoice_no, o.terms FROM refunds f
       JOIN retailers r ON r.id = f.retailer_id JOIN users u ON u.id = r.user_id JOIN orders o ON o.id = f.order_id
       WHERE (? = 'all' OR f.status = ?) ORDER BY f.status = 'sent', f.created_at, f.id LIMIT 500`,
    )
    .all(status, status);
}

export function orderRefunds(db, orderId) {
  return db.prepare('SELECT * FROM refunds WHERE order_id = ? ORDER BY id').all(orderId);
}

/** Ops sent a refund from the bank: store the reference and tell the shop. */
export function markRefundSent(db, adminId, refundId, referenceInput) {
  const reference = clean(referenceInput, 60);
  if (reference.length < 4) throw new AppError('Enter the bank transfer reference (UTR) of the refund.');
  return tx(db, () => {
    const f = db.prepare('SELECT * FROM refunds WHERE id = ?').get(Number(refundId) || 0);
    if (!f) throw notFound('Refund');
    if (f.status !== 'due') throw new AppError('This refund was already marked as sent.');
    db.prepare("UPDATE refunds SET status = 'sent', reference = ?, sent_at = ?, sent_by = ? WHERE id = ? AND status = 'due'").run(reference, nowIso(), adminId, f.id);
    const userId = db.prepare('SELECT user_id FROM retailers WHERE id = ?').get(f.retailer_id).user_id;
    notify(db, userId, `Refund of ${inr(f.amount_paise)} for order #${f.order_id} sent to your bank account. Reference ${reference}.`, `/orders/${f.order_id}`);
    audit(db, adminId, 'refund_sent', 'order', f.order_id, { refundId: f.id, amount: f.amount_paise, reference });
    return f;
  });
}

export function refundsDueTotal(db) {
  return db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_paise), 0) AS amount FROM refunds WHERE status = 'due'").get();
}
