// Collections: partial payments (oldest invoice first), statements of account, promise-to-pay notes.
import { RULES } from '../config.js';
import { tx } from '../db.js';
import { clock, nowIso, istDayIndex, istDateInput, addDays } from '../lib/dates.js';
import { inr, toPaise } from '../lib/money.js';
import { AppError, notFound } from './errors.js';
import { audit, notify, clean } from './accounts.js';
import { qualifiesForBump, hasOverdue } from './orders.js';
import { grantBump } from './credit.js';
import { addRefund } from './ledger.js';
import { assertNewReference } from './references.js';

const METHODS = ['upi', 'neft', 'imps', 'cheque', 'cash', 'other'];

/**
 * Invoiced (shipped/delivered) Net 60 orders with money still due, oldest due date first. Invoices with a
 * pending free return come last, so money is not tied up in an invoice that may be credited.
 */
export function payableOrders(db, retailerId) {
  return db
    .prepare(
      `SELECT o.*, o.total_paise - o.credited_paise - o.allocated_paise AS due,
              EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested') AS return_pending
       FROM orders o
       WHERE o.retailer_id = ? AND o.terms = 'net60' AND o.payment_status = 'unpaid' AND o.status IN ('shipped','delivered')
         AND o.total_paise - o.credited_paise - o.allocated_paise > 0
       ORDER BY return_pending, o.due_at, o.id`,
    )
    .all(retailerId);
}

/**
 * Record money received from a shop and apply it to its invoices, oldest due first.
 * Fully covered invoices become paid (on time if received by their due date). Money beyond what is owed is
 * recorded too (the payment matches the bank) and queued as a refund.
 */
export function recordShopPayment(db, { retailerId, amount: amountInput, method = 'neft', reference = '', receivedOn = null, note = '', userId = null }) {
  const amount = typeof amountInput === 'number' ? amountInput : toPaise(amountInput);
  if (!amount || amount <= 0) throw new AppError('Enter the amount received.');
  if (!METHODS.includes(method)) throw new AppError('Choose how the money was received.');
  const ref = clean(reference, 60);
  if (method !== 'cash' && ref.length < 4) throw new AppError('Enter the payment reference (UTR / UPI ref / cheque no.).');
  return tx(db, () => {
    const r = db.prepare('SELECT * FROM retailers WHERE id = ?').get(Number(retailerId) || 0);
    if (!r) throw notFound('Shop');
    const now = clock.now();
    let paidAt = now;
    if (receivedOn) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(receivedOn))) throw new AppError('Enter the date the money was received.');
      paidAt = new Date(`${receivedOn}T12:00:00+05:30`);
      if (Number.isNaN(paidAt.getTime()) || istDayIndex(paidAt) > istDayIndex(now)) throw new AppError('The received date cannot be in the future.');
    }
    const orders = payableOrders(db, r.id);
    const owed = orders.reduce((s, o) => s + o.due, 0);
    if (!owed) throw new AppError(`${r.shop_name} has no invoices due right now.`);
    // One bank credit is recorded once (a double click, or the same transfer from a shop's report and from here).
    if (ref) assertNewReference(db, r.id, ref);
    else if (db.prepare('SELECT 1 FROM payments WHERE retailer_id = ? AND amount_paise = ? AND reference IS NULL AND created_at >= ?').get(r.id, amount, new Date(now.getTime() - 120_000).toISOString())) {
      throw new AppError(`A payment of ${inr(amount)} without a reference was just recorded for ${r.shop_name}. If this is a second payment, add its reference.`);
    }
    const extra = Math.max(0, amount - owed);
    // Money cannot pay an invoice before it was issued (and would wrongly count as on time).
    let reach = amount;
    for (const o of orders) {
      if (reach <= 0) break;
      reach -= o.due;
      if (istDayIndex(paidAt) < istDayIndex(o.shipped_at)) {
        throw new AppError(`The received date is before invoice ${o.invoice_no} (order #${o.id}) was issued on ${istDateInput(o.shipped_at)}. Check the date, or record only what was owed on that day.`);
      }
    }
    const paidIso = paidAt.toISOString();
    const pay = db
      .prepare('INSERT INTO payments (retailer_id, amount_paise, method, reference, received_on, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, amount, method, ref || null, istDateInput(paidAt), clean(note, 200) || null, userId, nowIso());
    const paymentId = Number(pay.lastInsertRowid);
    // Pending "I've paid" reports towards the account are settled by this payment (orders it fully pays: below).
    db.prepare("UPDATE payment_claims SET status = 'confirmed', decided_by = ?, decided_at = ?, decision_note = 'Recorded directly', payment_id = ? WHERE retailer_id = ? AND order_id IS NULL AND status = 'pending'").run(userId, nowIso(), paymentId, r.id);
    let left = amount;
    const settled = [];
    let onTimeValue = 0;
    let anyLate = false;
    const basis = [];
    for (const o of orders) {
      if (left <= 0) break;
      const take = Math.min(o.due, left);
      left -= take;
      db.prepare('INSERT INTO payment_allocations (payment_id, order_id, amount_paise) VALUES (?, ?, ?)').run(paymentId, o.id, take);
      db.prepare('UPDATE orders SET allocated_paise = allocated_paise + ? WHERE id = ?').run(take, o.id);
      basis.push({ orderId: o.id, take, before: o.allocated_paise });
      if (o.due_at && paidIso <= o.due_at) onTimeValue += take;
      else anyLate = true;
      if (take === o.due) {
        db.prepare("UPDATE orders SET payment_status = 'paid', paid_at = ? WHERE id = ?").run(paidIso, o.id);
        db.prepare("UPDATE payment_claims SET status = 'confirmed', decided_by = ?, decided_at = ?, decision_note = 'Recorded directly', payment_id = ? WHERE order_id = ? AND status = 'pending'").run(userId, nowIso(), paymentId, o.id);
        settled.push(o.id);
      }
    }
    if (extra) {
      // Paid more than every issued invoice: the rest is recorded on the last invoice it paid, and refunded.
      const last = orders[orders.length - 1];
      db.prepare('UPDATE payment_allocations SET amount_paise = amount_paise + ? WHERE payment_id = ? AND order_id = ?').run(extra, paymentId, last.id);
      db.prepare('UPDATE orders SET allocated_paise = allocated_paise + ? WHERE id = ?').run(extra, last.id);
      addRefund(db, last.id, extra, `Paid ${inr(amount)}, ${inr(extra)} more than was owed on issued invoices`);
    }
    // A higher limit is earned only by paying on time: nothing late in this payment, nothing overdue after it,
    // and the threshold is measured on the on-time part alone.
    let newLimit = null;
    if (settled.length && !anyLate && !hasOverdue(db, r.id, now) && qualifiesForBump(r, onTimeValue, now)) {
      newLimit = grantBump(db, r, { paymentId, basis, now });
    }
    if (settled.length) db.prepare('UPDATE retailers SET promise_date = NULL, promise_note = NULL WHERE id = ? AND ? >= (SELECT COALESCE(SUM(total_paise - credited_paise - allocated_paise), 0) FROM orders WHERE retailer_id = ? AND terms = \'net60\' AND payment_status = \'unpaid\' AND status IN (\'shipped\',\'delivered\'))').run(r.id, 0, r.id);
    notify(
      db,
      r.user_id,
      `Payment of ${inr(amount)} received. ${settled.length ? `Paid in full: order${settled.length === 1 ? '' : 's'} #${settled.join(', #')}.` : ''} Remaining on issued invoices: ${inr(Math.max(0, owed - amount))}.${extra ? ` The extra ${inr(extra)} will be refunded to you.` : ''}${newLimit ? ` Your Net 60 limit is now ${inr(newLimit)}.` : ''}`,
      '/account',
    );
    audit(db, userId, 'shop_payment', 'retailer', r.id, { paymentId, amount, settled, method, reference: ref || null, refunded: extra });
    return { paymentId, settled, remaining: Math.max(0, owed - amount), refunded: extra, newLimit };
  });
}

/**
 * Statement of account (Net 60): invoices, credit notes (amounts actually applied), the part of each payment
 * used for Net 60 invoices, and refunds of overpayments. The balance is what the shop owes on issued invoices
 * (negative = Thokly owes the shop).
 *
 * With payNow, the same for Pay-now orders: money paid in advance, the invoice issued at dispatch, credit notes and
 * refunds. Its balance is negative while Thokly holds money for orders not shipped yet, and 0 once all is settled.
 */
export function statement(db, retailerId, { payNow = false } = {}) {
  const rows = [];
  const INVOICED = `o.terms = '${payNow ? 'upfront' : 'net60'}' AND o.invoice_no IS NOT NULL AND o.shipped_at IS NOT NULL`;
  // Pay-now money moves before the invoice (and on orders closed before dispatch); Net 60 money follows issued invoices.
  const NET60 = payNow ? "o.terms = 'upfront'" : INVOICED;
  for (const o of db.prepare(`SELECT o.* FROM orders o WHERE o.retailer_id = ? AND ${INVOICED} ORDER BY o.shipped_at`).all(retailerId)) {
    rows.push({ date: o.shipped_at, kind: 'invoice', ref: o.invoice_no, text: `Invoice for order #${o.id}`, debit: o.total_paise, credit: 0, orderId: o.id });
  }
  for (const r of db.prepare(`SELECT rt.* FROM returns rt JOIN orders o ON o.id = rt.order_id WHERE rt.retailer_id = ? AND rt.status = 'approved' AND rt.credited_paise > 0 AND ${NET60}`).all(retailerId)) {
    rows.push({ date: r.resolved_at, kind: 'credit', ref: `CN-R${r.id}`, text: `Credit note: return on order #${r.order_id}`, debit: 0, credit: r.credited_paise, orderId: r.order_id });
  }
  for (const i of db.prepare(`SELECT i.* FROM order_issues i JOIN orders o ON o.id = i.order_id WHERE i.retailer_id = ? AND i.status = 'credited' AND i.credited_paise > 0 AND ${NET60}`).all(retailerId)) {
    rows.push({ date: i.resolved_at, kind: 'credit', ref: `CN-P${i.id}`, text: `Credit note: delivery problem on order #${i.order_id}`, debit: 0, credit: i.credited_paise, orderId: i.order_id });
  }
  // Only money applied to Net 60 invoices; Pay-now payments belong to their own orders.
  const pays = db
    .prepare(
      `SELECT p.*, SUM(a.amount_paise) AS applied, GROUP_CONCAT(DISTINCT a.order_id) AS orders FROM payments p
       JOIN payment_allocations a ON a.payment_id = p.id JOIN orders o ON o.id = a.order_id
       WHERE p.retailer_id = ? AND ${NET60} GROUP BY p.id ORDER BY p.received_on, p.id`,
    )
    .all(retailerId);
  for (const p of pays) {
    const part = p.applied < p.amount_paise ? ` (${inr(p.applied)} of ${inr(p.amount_paise)})` : '';
    // Recorded the same day it arrived: use the exact time so the order of events is right; else noon IST.
    const date = istDateInput(p.created_at) === p.received_on ? p.created_at : `${p.received_on}T06:30:00.000Z`;
    rows.push({ date, kind: 'payment', ref: p.reference || `PAY-${p.id}`, text: `Payment received (${p.method.toUpperCase()})${payNow && p.orders ? ` for order${String(p.orders).includes(',') ? 's' : ''} #${String(p.orders).split(',').join(', #')}` : ''}${part}`, debit: 0, credit: p.applied, orderId: payNow && p.orders ? Number(String(p.orders).split(',')[0]) : undefined });
  }
  for (const f of db.prepare(`SELECT f.* FROM refunds f JOIN orders o ON o.id = f.order_id WHERE f.retailer_id = ? AND ${NET60} ORDER BY f.id`).all(retailerId)) {
    rows.push({
      date: f.created_at,
      kind: 'refund',
      ref: f.reference || `RF-${f.id}`,
      text: `${payNow ? `Refund for order #${f.order_id}${f.reason ? `: ${f.reason}` : ''}` : `Refund of overpayment on order #${f.order_id}`}${f.status === 'sent' ? '' : ' (being sent)'}`,
      debit: f.amount_paise,
      credit: 0,
      orderId: f.order_id,
    });
  }
  // Same moment: invoices first, then credits and payments, refunds last (Pay now: the money comes before the invoice).
  const rank = payNow ? { payment: 0, invoice: 1, credit: 2, refund: 3 } : { invoice: 0, credit: 1, payment: 2, refund: 3 };
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : rank[a.kind] - rank[b.kind]));
  let balance = 0;
  for (const r of rows) {
    balance += r.debit - r.credit;
    r.balance = balance;
  }
  return { rows, balance };
}

/** One row per shop that owes money: what, how late, how to reach them, what they promised. */
export function collectionsList(db, now = clock.now()) {
  const nowS = now.toISOString();
  return db
    .prepare(
      `SELECT r.id, r.shop_name, r.city, r.promise_date, r.promise_note, r.credit_limit_paise, u.name AS owner, u.phone,
              SUM(o.total_paise - o.credited_paise - o.allocated_paise) AS due,
              SUM(CASE WHEN o.due_at IS NOT NULL AND o.due_at < ? AND NOT EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested') THEN o.total_paise - o.credited_paise - o.allocated_paise ELSE 0 END) AS overdue,
              MIN(CASE WHEN o.due_at IS NOT NULL AND o.due_at < ? AND NOT EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested') THEN o.due_at END) AS oldest_overdue,
              (SELECT MAX(p.received_on) FROM payments p WHERE p.retailer_id = r.id) AS last_payment
       FROM retailers r JOIN users u ON u.id = r.user_id
       JOIN orders o ON o.retailer_id = r.id AND o.terms = 'net60' AND o.payment_status = 'unpaid' AND o.status IN ('shipped','delivered')
       GROUP BY r.id HAVING due > 0
       ORDER BY overdue DESC, due DESC`,
    )
    .all(nowS, nowS)
    .map((x) => ({ ...x, daysLate: x.oldest_overdue ? Math.max(1, istDayIndex(now) - istDayIndex(x.oldest_overdue)) : 0 }));
}

export function setPromise(db, adminId, retailerId, { date, note }) {
  const d = String(date || '').trim();
  if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new AppError('Promise date looks like 2026-11-20.');
  if (d && d < istDateInput(clock.now())) throw new AppError('The promised date is in the past.');
  const n = clean(note, 200);
  const r = db.prepare('SELECT id FROM retailers WHERE id = ?').get(Number(retailerId) || 0);
  if (!r) throw notFound('Shop');
  db.prepare('UPDATE retailers SET promise_date = ?, promise_note = ? WHERE id = ?').run(d || null, n || null, r.id);
  audit(db, adminId, 'promise_to_pay', 'retailer', r.id, { date: d || null });
}

export { RULES, addDays };

/**
 * A statement for a date range (yyyy-mm-dd, IST, inclusive): rows in the range plus the opening balance carried in.
 * Balances stay those of the full statement, so the last row still shows what is owed at that point.
 */
export function statementRange(st, from = '', to = '') {
  const ok = (d) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d))) return false;
    const x = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(x.getTime()) && x.toISOString().slice(0, 10) === d;
  };
  const day = (iso) => istDateInput(iso);
  const f = ok(from) ? from : '';
  const t = ok(to) ? to : '';
  const before = f ? st.rows.filter((r) => day(r.date) < f) : [];
  const rows = st.rows.filter((r) => (!f || day(r.date) >= f) && (!t || day(r.date) <= t));
  const opening = before.length ? before[before.length - 1].balance : 0;
  // The balance at the end of the range (not today's), so a past period reads correctly.
  return { ...st, rows, from: f, to: t, opening, closing: rows.length ? rows[rows.length - 1].balance : opening };
}
