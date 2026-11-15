import { RULES } from '../config.js';
import { clock, addDays } from '../lib/dates.js';
import { roundDiv } from '../lib/money.js';

/**
 * Net-60 exposure for a retailer. Outstanding = every unpaid Net-60 order that is not
 * declined/cancelled (including ones not yet shipped, so credit is reserved at checkout),
 * minus approved credit notes.
 */
export function creditSummary(db, retailerId, now = clock.now()) {
  const r = db.prepare('SELECT credit_limit_paise, kyc_status FROM retailers WHERE id = ?').get(retailerId);
  const open = db
    .prepare(
      `SELECT o.id, o.total_paise - o.credited_paise - o.allocated_paise AS due, o.due_at, o.status, o.placed_at, o.shipped_at, b.name AS brand_name,
              EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested') AS return_pending
       FROM orders o JOIN brands b ON b.id = o.brand_id
       WHERE o.retailer_id = ? AND o.terms = 'net60' AND o.payment_status = 'unpaid' AND o.status NOT IN ('declined','cancelled')
       ORDER BY COALESCE(o.due_at, '9999') ASC, o.id ASC`,
    )
    .all(retailerId);
  const nowS = now.toISOString();
  const soonS = addDays(now, RULES.reminderDaysBefore).toISOString();
  const outstanding = open.reduce((s, o) => s + o.due, 0);
  // Invoices the shop says it has paid (pending ops confirmation, for a few days) are not chased as overdue.
  const claims = activeClaims(db, retailerId, now);
  const claimed = claimCoveredOrderIds(open, claims);
  for (const o of open) o.claimed = claimed.has(o.id);
  const overdue = open.filter((o) => o.due_at && o.due_at < nowS && !o.return_pending && !o.claimed);
  // For new credit, a payment report is not money: Net 60 stays paused until the payment is confirmed.
  const overdueUnconfirmed = open.filter((o) => o.due_at && o.due_at < nowS && !o.return_pending);
  const dueSoon = open.filter((o) => o.due_at && o.due_at >= nowS && o.due_at <= soonS);
  // Shops in verification get a small provisional Net 60 limit; those orders are held until approval.
  const limit = r?.kyc_status === 'pending' ? provisionalLimit(db, retailerId) : (r?.credit_limit_paise ?? 0);
  return {
    kycStatus: r?.kyc_status,
    claims,
    limit,
    outstanding,
    available: Math.max(0, limit - outstanding),
    open,
    overdue,
    overdueAmount: overdue.reduce((s, o) => s + o.due, 0),
    overdueForCredit: overdueUnconfirmed.reduce((s, o) => s + o.due, 0),
    dueSoon,
    dueSoonAmount: dueSoon.reduce((s, o) => s + o.due, 0),
    usedBp: limit ? Math.min(10000, Math.round((outstanding * 10000) / limit)) : outstanding > 0 ? 10000 : 0,
  };
}

/** A pending "I've paid" claim protects the shop for this long; by then ops must have confirmed or rejected it. */
export const CLAIM_GRACE_DAYS = 3;

/** Pending payment claims of a shop that still protect it. */
export function activeClaims(db, retailerId, now = clock.now()) {
  // A report filed after one was rejected (for the same order, or for the account) protects nothing: refiling must
  // not keep an account out of collections.
  return db
    .prepare(
      `SELECT c.* FROM payment_claims c WHERE c.retailer_id = ? AND c.status = 'pending' AND c.created_at >= ?
         AND NOT EXISTS (SELECT 1 FROM payment_claims x WHERE x.retailer_id = c.retailer_id AND x.status = 'rejected' AND x.id < c.id
                           AND (x.order_id = c.order_id OR (x.order_id IS NULL AND c.order_id IS NULL)))
       ORDER BY c.id`,
    )
    .all(retailerId, addDays(now, -CLAIM_GRACE_DAYS).toISOString());
}

/**
 * Order ids a shop's active claims cover: an order claim covers its order; an account claim ("pay all due")
 * covers issued invoices oldest due first, as far as its amount goes. `open` is ordered by due date.
 */
export function claimCoveredOrderIds(open, claims) {
  // Only a report for at least the full amount due protects an invoice.
  const dueOf = new Map(open.map((o) => [o.id, o.due]));
  const covered = new Set(claims.filter((c) => c.order_id && c.amount_paise >= (dueOf.get(c.order_id) ?? Infinity)).map((c) => c.order_id));
  let pool = claims.filter((c) => !c.order_id).reduce((s, c) => s + c.amount_paise, 0);
  for (const o of open) {
    if (!o.due_at || covered.has(o.id)) continue;
    if (pool < o.due) break;
    covered.add(o.id);
    pool -= o.due;
  }
  return covered;
}

export function provisionalLimit(db, retailerId) {
  const r = db.prepare('SELECT gstin FROM retailers WHERE id = ?').get(retailerId);
  return r?.gstin ? RULES.provisionalGstPaise : RULES.provisionalUdyamPaise;
}

export function defaultCreditLimit(retailer) {
  return retailer.gstin ? RULES.creditDefaultGstPaise : RULES.creditDefaultNonGstPaise;
}

/** New limit after an on-time payment: +10%, rounded to ₹100, capped. */
export function bumpedLimit(limit) {
  if (limit <= 0 || limit >= RULES.creditMaxPaise) return limit; // never lower a limit an admin set above the cap
  const raw = limit + roundDiv(limit * RULES.creditBumpBp, 10000);
  const rounded = Math.round(raw / 10000) * 10000;
  return Math.min(RULES.creditMaxPaise, Math.max(limit, rounded));
}

/** Smallest on-time payment (net of credit notes) that earns a limit increase at this limit. */
export function bumpThreshold(limitPaise) {
  return Math.max(RULES.creditBumpMinPaise, Math.ceil((limitPaise * RULES.creditBumpMinShareBp) / 10000));
}

/**
 * Raise a shop's limit after a qualifying on-time payment, and remember what earned it: for each invoice the
 * payment covered, how much it paid (`take`) and how much earlier payments had already paid (`before`).
 * Returns the new limit, or null when the limit is already at the cap.
 */
export function grantBump(db, r, { paymentId, basis, now = clock.now() }) {
  // A shop approved without all KYC checks never grows past the unverified cap on its own.
  const to = r.kyc_checks_done === 0 ? Math.min(bumpedLimit(r.credit_limit_paise), RULES.creditUnverifiedMaxPaise) : bumpedLimit(r.credit_limit_paise);
  if (to <= r.credit_limit_paise) return null;
  const at = now.toISOString();
  db.prepare('UPDATE retailers SET credit_limit_paise = ?, credit_bumped_at = ? WHERE id = ?').run(to, at, r.id);
  db.prepare(
    `INSERT INTO credit_bumps (retailer_id, payment_id, from_paise, to_paise, threshold_paise, basis_json, prev_bumped_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.id, paymentId ?? null, r.credit_limit_paise, to, bumpThreshold(r.credit_limit_paise), JSON.stringify(basis), r.credit_bumped_at || null, at);
  return to;
}

/**
 * What the payment behind an increase still counts for once later credit notes come off its invoices.
 * On each invoice, earlier payments are counted first; a credit note first cancels the part nobody paid yet.
 */
function standingValue(db, basis) {
  const get = db.prepare('SELECT total_paise, credited_paise FROM orders WHERE id = ?');
  return basis.reduce((s, b) => {
    const o = get.get(b.orderId);
    return o ? s + Math.max(0, Math.min(b.take, o.total_paise - o.credited_paise - b.before)) : s;
  }, 0);
}

/**
 * Run after a credit note on an order. Any active increase paid for by money on that order is withdrawn when
 * the payment, net of credit notes, no longer meets the threshold it was granted at (e.g. a full refund after a
 * return). The limit drops by that increase, never below where it started. An admin-set limit is left alone
 * (setting a limit supersedes earlier increases). Returns { from, to } when the shop's limit changed.
 */
export function reviewBumps(db, orderId, now = clock.now()) {
  const o = db.prepare('SELECT retailer_id FROM orders WHERE id = ?').get(orderId);
  if (!o) return null;
  const active = db.prepare("SELECT * FROM credit_bumps WHERE retailer_id = ? AND status = 'active' ORDER BY id").all(o.retailer_id);
  let change = null;
  for (const b of active) {
    const basis = JSON.parse(b.basis_json);
    if (!basis.some((x) => x.orderId === orderId) || standingValue(db, basis) >= b.threshold_paise) continue;
    const r = db.prepare('SELECT credit_limit_paise, credit_bumped_at FROM retailers WHERE id = ?').get(o.retailer_id);
    // Take back exactly the increase (to − from is the real step after the cap); never raise a limit by withdrawing.
    const lim = Math.max(0, r.credit_limit_paise - (b.to_paise - b.from_paise));
    db.prepare("UPDATE credit_bumps SET status = 'withdrawn', closed_at = ? WHERE id = ?").run(now.toISOString(), b.id);
    // Withdrawing the latest increase restarts the cooldown from the newest increase that still stands
    // (or, if none, from whatever the cooldown was before the first recorded increase).
    const latest = !db.prepare("SELECT 1 FROM credit_bumps WHERE retailer_id = ? AND id > ? AND status = 'active'").get(o.retailer_id, b.id);
    let bumpedAt = r.credit_bumped_at;
    if (latest) {
      const standing = db.prepare("SELECT created_at FROM credit_bumps WHERE retailer_id = ? AND id < ? AND status != 'withdrawn' ORDER BY id DESC LIMIT 1").get(o.retailer_id, b.id);
      bumpedAt = standing ? standing.created_at : db.prepare('SELECT prev_bumped_at FROM credit_bumps WHERE retailer_id = ? ORDER BY id LIMIT 1').get(o.retailer_id).prev_bumped_at;
    }
    db.prepare('UPDATE retailers SET credit_limit_paise = ?, credit_bumped_at = ? WHERE id = ?').run(lim, bumpedAt, o.retailer_id);
    change = { from: change ? change.from : r.credit_limit_paise, to: lim };
  }
  return change;
}

/** Money of `paymentId` moved to another invoice: the increases it earned now count that invoice too. */
export function followMovedPayment(db, paymentId, orderId, amount, before) {
  for (const b of db.prepare("SELECT id, basis_json FROM credit_bumps WHERE payment_id = ? AND status = 'active'").all(paymentId)) {
    const basis = JSON.parse(b.basis_json);
    basis.push({ orderId, take: amount, before });
    db.prepare('UPDATE credit_bumps SET basis_json = ? WHERE id = ?').run(JSON.stringify(basis), b.id);
  }
}

/** An admin set the limit by hand (or decided KYC): earlier automatic increases are now part of that decision. */
export function supersedeBumps(db, retailerId, now = clock.now()) {
  db.prepare("UPDATE credit_bumps SET status = 'superseded', closed_at = ? WHERE retailer_id = ? AND status = 'active'").run(now.toISOString(), retailerId);
}
