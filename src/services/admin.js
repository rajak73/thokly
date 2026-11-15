import { RULES, config } from '../config.js';
import { tx } from '../db.js';
import { clock, nowIso, addDays, istDayIndex, endOfIstDay, fmtDate } from '../lib/dates.js';
import { panOf } from '../lib/gstin.js';
import { toPaise, inr } from '../lib/money.js';
import { AppError, notFound } from './errors.js';
import { audit, notify, notifyAdmins, clean } from './accounts.js';
import { defaultCreditLimit, supersedeBumps, creditSummary, CLAIM_GRACE_DAYS } from './credit.js';
import { markDelivered, voidUnshippedNet60, cancelUnpaidUpfront, cancelUnaccepted, releaseHeldOrders, cancelStaleHolds, dispatchBy } from './orders.js';
import { issueCommissionInvoices, previousMonth } from './commission.js';

const ADMIN_LIMIT_CAP = 10_00_000_00; // ₹10 lakh: manual limits above the auto-growth cap

export function pendingKyc(db) {
  const brandPans = new Map(db.prepare('SELECT name, gstin FROM brands').all().map((b) => [panOf(b.gstin), b.name]));
  const retailers = db
    .prepare(
      `SELECT r.*, u.name AS owner, u.email, u.phone,
              (SELECT COUNT(*) FROM users u2 WHERE u2.phone = u.phone AND u2.id != u.id) AS phone_reuse,
              (SELECT COUNT(*) FROM orders o WHERE o.retailer_id = r.id AND o.kyc_hold = 1 AND o.status = 'placed') AS held_orders,
              (SELECT COALESCE(SUM(o.total_paise), 0) FROM orders o WHERE o.retailer_id = r.id AND o.kyc_hold = 1 AND o.status = 'placed') AS held_amount
       FROM retailers r JOIN users u ON u.id = r.user_id WHERE r.kyc_status = 'pending' ORDER BY r.id`,
    )
    .all()
    .map((r) => {
      const flags = [];
      if (r.gstin && brandPans.has(panOf(r.gstin))) flags.push(`Same PAN as brand “${brandPans.get(panOf(r.gstin))}”`);
      if (r.phone_reuse) flags.push(`Mobile number used by ${r.phone_reuse} other account${r.phone_reuse === 1 ? '' : 's'}`);
      flags.push(...addressFlags(r));
      return { ...r, flags };
    });
  return {
    retailers,
    brands: db
      .prepare(
        `SELECT b.*, u.name AS owner, u.email, u.phone, (SELECT COUNT(*) FROM products p WHERE p.brand_id = b.id) AS product_count
         FROM brands b JOIN users u ON u.id = b.user_id WHERE b.status = 'pending' ORDER BY b.id`,
      )
      .all(),
  };
}

export function listRetailers(db, { limit = 100, offset = 0, q = '' } = {}) {
  const now = clock.now().toISOString();
  const term = String(q || '').trim().slice(0, 60);
  const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return db
    .prepare(
      `SELECT r.*, u.email, u.phone,
              (SELECT COALESCE(SUM(o.total_paise - o.credited_paise - o.allocated_paise), 0) FROM orders o
                WHERE o.retailer_id = r.id AND o.terms = 'net60' AND o.payment_status = 'unpaid' AND o.status NOT IN ('declined','cancelled')) AS outstanding,
              (SELECT COALESCE(SUM(o.total_paise - o.credited_paise - o.allocated_paise), 0) FROM orders o
                WHERE o.retailer_id = r.id AND o.terms = 'net60' AND o.payment_status = 'unpaid' AND o.status NOT IN ('declined','cancelled')
                  AND o.due_at IS NOT NULL AND o.due_at < ? AND NOT EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested')) AS overdue
       FROM retailers r JOIN users u ON u.id = r.user_id
       WHERE (? = '' OR r.shop_name LIKE ? ESCAPE '\\' OR r.city LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\')
       ORDER BY overdue DESC, r.id DESC LIMIT ? OFFSET ?`,
    )
    .all(now, term, like, like, like, like, limit, offset);
}

export function countRetailers(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM retailers').get().n;
}

/** KYC checks ops confirms before granting full credit (a valid GSTIN alone can be someone else's). */
export const KYC_CHECKS = [
  ['name', 'Legal name matches the GST portal (or Udyam certificate)'],
  ['address', 'Address matches the registration'],
  ['phone', 'Called the mobile number and spoke to the owner'],
];

/**
 * Approve or reject a shop's KYC. From the KYC page, `checks` carries the boxes ops ticked: without all three the
 * limit is capped at ₹10,000. A rejection needs a reason, which the shop sees.
 */
export function decideRetailer(db, adminId, retailerId, { approve, limit, checks, reason }) {
  return tx(db, () => {
    const r = db.prepare('SELECT * FROM retailers WHERE id = ?').get(Number(retailerId) || 0);
    if (!r) throw notFound('Retailer');
    if (approve && r.kyc_status === 'approved') throw new AppError(`${r.shop_name} is already approved. Change the limit from the Retailers page.`);
    if (!approve && r.kyc_status === 'rejected') throw new AppError(`${r.shop_name} is already rejected.`);
    if (approve) {
      let lim = limit === undefined || limit === '' || limit === null ? defaultCreditLimit(r) : toPaise(limit);
      if (lim === null || lim < 0 || lim > ADMIN_LIMIT_CAP) throw new AppError('Credit limit must be between ₹0 and ₹10,00,000.');
      const verified = checks ? KYC_CHECKS.every(([k]) => checks[k]) : true;
      if (!verified) lim = Math.min(lim, RULES.creditUnverifiedMaxPaise);
      // kyc_checks_done: 1 all checks ticked, 0 approved without them (limit capped), NULL approved before checks existed.
      db.prepare("UPDATE retailers SET kyc_status = 'approved', credit_limit_paise = ?, kyc_note = NULL, kyc_checks_done = ? WHERE id = ?").run(lim, checks ? (verified ? 1 : 0) : null, r.id);
      supersedeBumps(db, r.id);
      const released = releaseHeldOrders(db, r.id);
      notify(db, r.user_id, `Your shop is verified!${config.net60 ? ` Net 60 is unlocked with a limit of ${inr(lim)}.` : ' You can order now.'}${released ? ` ${released} held order${released === 1 ? ' was' : 's were'} sent to the brands.` : ''}`, '/account');
      audit(db, adminId, 'approve', 'retailer', r.id, { limit: lim, released, checks: checks ? Object.fromEntries(KYC_CHECKS.map(([k]) => [k, Boolean(checks[k])])) : 'n/a' });
    } else {
      const note = clean(reason, 300) || null;
      if (reason !== undefined && (!note || note.length < 5)) throw new AppError('Tell the shop what could not be verified, so they can fix it.');
      db.prepare("UPDATE retailers SET kyc_status = 'rejected', credit_limit_paise = 0, kyc_note = ? WHERE id = ?").run(note, r.id);
      supersedeBumps(db, r.id);
      const voided = voidUnshippedNet60(db, r.id, adminId, 'shop verification was revoked');
      notify(
        db,
        r.user_id,
        `We could not verify your shop details${note ? `: ${note}` : ''}. Please message Thokly support on WhatsApp (link at the bottom of every page) to fix them.${voided ? ` ${voided} unshipped Net 60 order${voided === 1 ? ' was' : 's were'} cancelled.` : ''}`,
        '/account',
      );
      audit(db, adminId, 'reject', 'retailer', r.id, { voided, reason: note });
    }
  });
}

export function setCreditLimit(db, adminId, retailerId, limitInput, { checksDone = false } = {}) {
  const lim = toPaise(limitInput);
  if (lim === null || lim < 0 || lim > ADMIN_LIMIT_CAP) throw new AppError('Credit limit must be between ₹0 and ₹10,00,000.');
  const r = db.prepare('SELECT * FROM retailers WHERE id = ?').get(Number(retailerId) || 0);
  if (!r) throw notFound('Retailer');
  if (r.kyc_status !== 'approved') throw new AppError('Approve the shop before setting a credit limit.');
  if (checksDone) db.prepare('UPDATE retailers SET kyc_checks_done = 1 WHERE id = ?').run(r.id);
  if (r.kyc_checks_done === 0 && !checksDone && lim > RULES.creditUnverifiedMaxPaise) {
    throw new AppError(`${r.shop_name} was approved without all KYC checks, so the limit stays at most ${inr(RULES.creditUnverifiedMaxPaise)}. Tick "KYC checks done" once you have verified the name, address and phone.`);
  }
  db.prepare('UPDATE retailers SET credit_limit_paise = ? WHERE id = ?').run(lim, r.id);
  supersedeBumps(db, r.id);
  notify(db, r.user_id, `Your Net 60 limit is now ${inr(lim)}.`, '/account');
  audit(db, adminId, 'set_limit', 'retailer', r.id, { from: r.credit_limit_paise, to: lim });
}

export function decideBrand(db, adminId, brandId, { approve, reason }) {
  const b = db.prepare('SELECT * FROM brands WHERE id = ?').get(Number(brandId) || 0);
  if (!b) throw notFound('Brand');
  if (approve && b.status === 'approved') throw new AppError(`${b.name} is already live.`);
  if (!approve && b.status === 'rejected') throw new AppError(`${b.name} is already rejected.`);
  const note = clean(reason, 300) || null;
  if (!approve && reason !== undefined && (!note || note.length < 5)) throw new AppError('Tell the brand what could not be verified, so they can fix it.');
  db.prepare('UPDATE brands SET status = ?, kyc_note = ? WHERE id = ?').run(approve ? 'approved' : 'rejected', approve ? null : note, b.id);
  notify(
    db,
    b.user_id,
    approve ? 'Your brand is live on Thokly! Share your invite link with shops that already stock you: their Pay-now orders carry 0% commission.' : `We could not approve your brand yet${note ? `: ${note}` : ''}. Please message Thokly support on WhatsApp (link at the bottom of every page).`,
    '/brand',
  );
  audit(db, adminId, approve ? 'approve' : 'reject', 'brand', b.id, approve ? null : { reason: note });
}

/** Ops kill switch for a live brand: signed out, cannot log in, hidden from shops, payouts held. Open orders stay for ops. */
export function suspendBrand(db, adminId, brandId, reasonInput) {
  const reason = clean(reasonInput, 300) || null;
  return tx(db, () => {
    const b = db.prepare('SELECT * FROM brands WHERE id = ?').get(Number(brandId) || 0);
    if (!b) throw notFound('Brand');
    if (b.suspended_at) throw new AppError(`${b.name} is already suspended.`);
    if (b.status !== 'approved') throw new AppError(`${b.name} is not live (${b.status}); only live brands can be suspended.`);
    // 'rejected' hides the catalogue everywhere shops look; suspended_at marks it as a suspension (reinstate restores 'approved').
    db.prepare("UPDATE brands SET status = 'rejected', suspended_at = ? WHERE id = ?").run(nowIso(), b.id);
    const signedOut = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(b.user_id).changes;
    const openOrders = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE brand_id = ? AND status IN ('placed','accepted','shipped')").get(b.id).n;
    audit(db, adminId, 'suspend', 'brand', b.id, { reason, signedOut, openOrders });
    return { openOrders };
  });
}

export function reinstateBrand(db, adminId, brandId) {
  const b = db.prepare('SELECT * FROM brands WHERE id = ?').get(Number(brandId) || 0);
  if (!b) throw notFound('Brand');
  if (!b.suspended_at) throw new AppError(`${b.name} is not suspended.`);
  db.prepare("UPDATE brands SET status = 'approved', suspended_at = NULL WHERE id = ?").run(b.id);
  audit(db, adminId, 'reinstate', 'brand', b.id);
}

/** Ops suspension of a shop: signed out and cannot log in. Its credit limit and KYC checks are left exactly as they are. */
export function suspendRetailer(db, adminId, retailerId, reasonInput) {
  const reason = clean(reasonInput, 300) || null;
  const r = db.prepare('SELECT * FROM retailers WHERE id = ?').get(Number(retailerId) || 0);
  if (!r) throw notFound('Shop');
  if (r.suspended_at) throw new AppError(`${r.shop_name} is already suspended.`);
  db.prepare('UPDATE retailers SET suspended_at = ? WHERE id = ?').run(nowIso(), r.id);
  const signedOut = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(r.user_id).changes;
  audit(db, adminId, 'suspend', 'retailer', r.id, { reason, signedOut, limit: r.credit_limit_paise, checks: r.kyc_checks_done });
}

/** Lift a shop suspension: the limit and KYC checks are as they were before (suspension never changes them). */
export function reinstateRetailer(db, adminId, retailerId) {
  const r = db.prepare('SELECT * FROM retailers WHERE id = ?').get(Number(retailerId) || 0);
  if (!r) throw notFound('Shop');
  if (!r.suspended_at) throw new AppError(`${r.shop_name} is not suspended.`);
  db.prepare('UPDATE retailers SET suspended_at = NULL WHERE id = ?').run(r.id);
  audit(db, adminId, 'reinstate', 'retailer', r.id, { limit: r.credit_limit_paise, checks: r.kyc_checks_done });
  return { limit: r.credit_limit_paise, checks: r.kyc_checks_done };
}

/** Net-60 receivables with ageing buckets. */
export function receivables(db, now = clock.now(), { limit = 300 } = {}) {
  const rows = db
    .prepare(
      `SELECT o.*, o.total_paise - o.credited_paise - o.allocated_paise AS due, r.shop_name, r.city, b.name AS brand_name,
              NOT NOT EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested') AS return_pending
       FROM orders o JOIN retailers r ON r.id = o.retailer_id JOIN brands b ON b.id = o.brand_id
       WHERE o.terms = 'net60' AND o.payment_status = 'unpaid' AND o.status NOT IN ('declined','cancelled')
       ORDER BY COALESCE(o.due_at, '9999'), o.id LIMIT ?`,
    )
    .all(limit);
  const buckets = { unshipped: 0, current: 0, d1_30: 0, d31_60: 0, d60p: 0 };
  for (const o of rows) {
    if (!o.due_at) {
      o.bucket = 'unshipped';
    } else {
      // A pending free return pauses the due date (as the shop sees it), so it is not chased as overdue.
      const late = now.toISOString() > o.due_at && !o.return_pending ? istDayIndex(now) - istDayIndex(o.due_at) : 0;
      o.daysLate = late;
      o.bucket = late <= 0 ? 'current' : late <= 30 ? 'd1_30' : late <= 60 ? 'd31_60' : 'd60p';
    }
  }
  // Bucket totals come from SQL over all rows, not just the rows shown. Due dates are ends of IST days, so
  // "1–30 days late" is due before the end of today and on or after the end of the day 30 days ago (same as the rows).
  const end = (d) => endOfIstDay(now, -d).toISOString();
  const b = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN due_at IS NULL THEN due END), 0) AS unshipped,
         COALESCE(SUM(CASE WHEN due_at >= ? OR (due_at IS NOT NULL AND pending) THEN due END), 0) AS current,
         COALESCE(SUM(CASE WHEN NOT pending AND due_at < ? AND due_at >= ? THEN due END), 0) AS d1_30,
         COALESCE(SUM(CASE WHEN NOT pending AND due_at < ? AND due_at >= ? THEN due END), 0) AS d31_60,
         COALESCE(SUM(CASE WHEN NOT pending AND due_at < ? THEN due END), 0) AS d60p,
         COUNT(*) AS n
       FROM (SELECT o.due_at, o.total_paise - o.credited_paise - o.allocated_paise AS due, NOT NOT EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested') AS pending
             FROM orders o WHERE o.terms = 'net60' AND o.payment_status = 'unpaid' AND o.status NOT IN ('declined','cancelled'))`,
    )
    .get(end(0), end(0), end(30), end(30), end(60), end(60));
  Object.assign(buckets, { unshipped: b.unshipped, current: b.current, d1_30: b.d1_30, d31_60: b.d31_60, d60p: b.d60p });
  return { rows, buckets, total: b.unshipped + b.current + b.d1_30 + b.d31_60 + b.d60p, count: b.n };
}

/**
 * Mark a brand's bank account verified (penny drop matched). `expectedUpdatedAt` is the bank_updated_at the
 * admin saw: if the account changed after the page loaded, the new one is never verified unchecked.
 */
export function verifyBank(db, adminId, brandId, { expectedUpdatedAt } = {}) {
  const b = db.prepare('SELECT * FROM brands WHERE id = ?').get(Number(brandId) || 0);
  if (!b) throw notFound('Brand');
  if (!b.bank_account_no) throw new AppError(`${b.name} has not added a bank account yet.`);
  if (expectedUpdatedAt !== undefined && String(expectedUpdatedAt) !== String(b.bank_updated_at ?? '')) {
    throw new AppError(`${b.name} changed the bank account after this page loaded. Reload and check the new account before verifying.`);
  }
  db.prepare('UPDATE brands SET bank_verified_at = ? WHERE id = ?').run(nowIso(), b.id);
  notify(db, b.user_id, `Your payout bank account (••••${b.bank_account_no.slice(-4)}) is verified.`, '/brand/settings');
  audit(db, adminId, 'verify_bank', 'brand', b.id, { last4: b.bank_account_no.slice(-4) });
}

/** Admin order search: by number (#12, 12, TK12), shop or brand name. */
export function searchOrders(db, { q = '', status = '' } = {}) {
  const where = [];
  const args = [];
  const term = String(q).trim();
  const num = /^(?:#|TK)?(\d{1,9})$/i.exec(term);
  const shopRef = /^TKS(\d{1,9})$/i.exec(term); // the reference on a shop's "pay all due" transfer
  if (num) {
    where.push('o.id = ?');
    args.push(Number(num[1]));
  } else if (shopRef) {
    where.push('o.retailer_id = ?');
    args.push(Number(shopRef[1]));
  } else if (term) {
    const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(`(r.shop_name LIKE ? ESCAPE '\\' OR b.name LIKE ? ESCAPE '\\' OR r.city LIKE ? ESCAPE '\\')`);
    args.push(like, like, like);
  }
  if (['placed', 'accepted', 'shipped', 'delivered', 'declined', 'cancelled'].includes(status)) {
    where.push('o.status = ?');
    args.push(status);
  }
  return db
    .prepare(
      `SELECT o.*, r.shop_name, r.city, b.name AS brand_name FROM orders o JOIN retailers r ON r.id = o.retailer_id JOIN brands b ON b.id = o.brand_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY o.id DESC LIMIT 200`,
    )
    .all(...args);
}

const PIN_ZONES = {
  1: ['01', '02', '03', '04', '06', '07', '38'],
  2: ['05', '09'],
  3: ['08', '24', '26'],
  4: ['22', '23', '27', '30'],
  5: ['29', '36', '37'],
  6: ['31', '32', '33', '34'],
  7: ['11', '12', '13', '14', '15', '16', '17', '18', '19', '21', '35'],
  8: ['10', '20'],
};
const UDYAM_STATES = { AN: '35', AP: '37', AR: '12', AS: '18', BR: '10', CH: '04', CG: '22', CT: '22', DN: '26', DD: '26', DH: '26', DL: '07', GA: '30', GJ: '24', HR: '06', HP: '02', JK: '01', JH: '20', KA: '29', KL: '32', LA: '38', LD: '31', MP: '23', MH: '27', MN: '14', ML: '17', MZ: '15', NL: '13', OD: '21', OR: '21', PY: '34', PB: '03', RJ: '08', SK: '11', TN: '33', TS: '36', TG: '36', TR: '16', UP: '09', UK: '05', UT: '05', WB: '19' };

/** Soft KYC checks shown to ops (never auto-rejecting): PIN vs state, Udyam state letters. */
export function addressFlags(r) {
  const flags = [];
  const zone = PIN_ZONES[String(r.pincode || '')[0]];
  if (zone && !zone.includes(r.state_code)) flags.push(`PIN ${r.pincode} looks outside ${r.state_code}`);
  const letters = /^UDYAM-([A-Z]{2})-/.exec(r.udyam || '');
  if (letters && UDYAM_STATES[letters[1]] && UDYAM_STATES[letters[1]] !== r.state_code) flags.push(`Udyam is registered in ${letters[1]}, not the chosen state`);
  return flags;
}

/** Pay-now orders waiting for the shop's transfer (production mode). */
export function awaitingUpfront(db) {
  return db
    .prepare(
      `SELECT o.*, r.shop_name, r.city, b.name AS brand_name FROM orders o JOIN retailers r ON r.id = o.retailer_id JOIN brands b ON b.id = o.brand_id
       WHERE o.terms = 'upfront' AND o.payment_status = 'unpaid' AND o.status = 'placed' ORDER BY o.id`,
    )
    .all();
}

/** Payouts become payable once the shop's window to report a delivery problem has passed. */
export function issueWindowCutoff(now = clock.now()) {
  return new Date(now.getTime() - RULES.issueWindowHours * 3600_000).toISOString();
}

/** Delivered orders whose brand payout has not been sent yet, grouped by brand. */
export function payoutsDue(db) {
  const rows = db
    .prepare(
      `SELECT o.id, o.brand_id, o.payout_paise, o.total_paise, o.commission_paise, o.commission_gst_paise, o.tcs_paise, o.tds_paise, o.delivered_at, o.delivered_by,
              b.name AS brand_name, b.gstin
       FROM orders o JOIN brands b ON b.id = o.brand_id
       WHERE o.payout_status = 'eligible' AND o.payout_hold = 0 AND o.payout_paise > 0 AND o.delivered_at <= ? AND b.suspended_at IS NULL ORDER BY o.delivered_at, o.id`,
    )
    .all(issueWindowCutoff());
  const byBrand = new Map();
  for (const r of rows) {
    r.waitingDays = Math.max(0, istDayIndex(clock.now()) - istDayIndex(r.delivered_at));
    if (!byBrand.has(r.brand_id)) {
      const bank = db.prepare('SELECT bank_holder, bank_account_no, bank_ifsc, bank_verified_at, bank_updated_at FROM brands WHERE id = ?').get(r.brand_id);
      byBrand.set(r.brand_id, { brandId: r.brand_id, brandName: r.brand_name, gstin: r.gstin, orders: [], amount: 0, oldestDays: r.waitingDays, bank });
    }
    const g = byBrand.get(r.brand_id);
    g.orders.push(r);
    g.amount += r.payout_paise;
  }
  return [...byBrand.values()];
}

/**
 * Record a bank payout. `orderIds` + `expectedAmount` must match exactly what the admin saw, so orders
 * that became eligible after the page loaded are never marked paid by a transfer that did not include them.
 */
export function markPayoutSent(db, adminId, brandId, referenceInput, { orderIds = null, expectedAmount = null } = {}) {
  const reference = clean(referenceInput, 60);
  if (reference.length < 4) throw new AppError('Enter the bank transfer reference (UTR).');
  return tx(db, () => {
    const b = db.prepare('SELECT * FROM brands WHERE id = ?').get(Number(brandId) || 0);
    if (!b) throw notFound('Brand');
    if (!b.bank_account_no || !b.bank_verified_at) throw new AppError(`${b.name}'s bank account is missing or not verified yet. Verify it before sending money.`);
    if (b.suspended_at) throw new AppError(`${b.name} is suspended: its payouts are on hold until it is reinstated.`);
    let orders = db.prepare("SELECT id, payout_paise FROM orders WHERE brand_id = ? AND payout_status = 'eligible' AND payout_hold = 0 AND payout_paise > 0 AND delivered_at <= ?").all(b.id, issueWindowCutoff());
    if (orderIds !== null) {
      const ids = String(orderIds).split(',').map((x) => Number.parseInt(x, 10)).filter((x) => Number.isInteger(x) && x > 0);
      const wanted = new Set(ids);
      const picked = orders.filter((o) => wanted.has(o.id));
      const sum = picked.reduce((s, o) => s + o.payout_paise, 0);
      if (!ids.length || picked.length !== wanted.size || sum !== Number(expectedAmount)) {
        throw new AppError(`Payouts for ${b.name} changed since this page loaded. Reload, check the list and record again.`);
      }
      orders = picked;
    }
    if (!orders.length) throw new AppError('No payouts are due for this brand.');
    const amount = orders.reduce((s, o) => s + o.payout_paise, 0);
    if (amount <= 0) throw new AppError('Nothing to pay out for this brand.');
    const now = nowIso();
    const p = db
      .prepare('INSERT INTO payouts (brand_id, amount_paise, utr, order_ids, account_last4, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(b.id, amount, reference, JSON.stringify(orders.map((o) => o.id)), b.bank_account_no.slice(-4), adminId, now);
    const payoutId = Number(p.lastInsertRowid);
    const up = db.prepare("UPDATE orders SET payout_status = 'paid', payout_paid_at = ?, payout_id = ? WHERE id = ? AND payout_status = 'eligible'");
    for (const o of orders) up.run(now, payoutId, o.id);
    notify(db, b.user_id, `Payout of ${inr(amount)} sent for ${orders.length} order(s). UTR ${reference}.`, '/brand/payouts');
    audit(db, adminId, 'payout', 'brand', b.id, { amount, orders: orders.map((o) => o.id), reference });
    return { amount, count: orders.length };
  });
}

export function platformMetrics(db, now = clock.now()) {
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const since30 = addDays(now, -30).toISOString();
  const nowS = now.toISOString();
  // One pass over orders for the money tiles (instead of five scans plus loading every receivable row).
  const agg = one(
    `SELECT
       COALESCE(SUM(CASE WHEN status NOT IN ('declined','cancelled') THEN total_paise END), 0) AS gmv,
       COALESCE(SUM(CASE WHEN status NOT IN ('declined','cancelled') AND placed_at >= ? THEN total_paise END), 0) AS gmv30,
       COUNT(CASE WHEN status NOT IN ('declined','cancelled') THEN 1 END) AS orders,
       COALESCE(SUM(CASE WHEN status = 'delivered' THEN commission_paise END), 0) AS take,
       COALESCE(SUM(CASE WHEN status IN ('placed','accepted','shipped') THEN commission_paise END), 0) AS takePipeline,
       COALESCE(SUM(CASE WHEN terms = 'net60' AND payment_status = 'unpaid' AND status NOT IN ('declined','cancelled') THEN total_paise - credited_paise - allocated_paise END), 0) AS outstanding,
       COALESCE(SUM(CASE WHEN terms = 'net60' AND payment_status = 'unpaid' AND status NOT IN ('declined','cancelled') AND due_at IS NOT NULL AND due_at < ?
                          AND NOT EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested') THEN total_paise - credited_paise - allocated_paise END), 0) AS overdue
     FROM orders o`,
    since30,
    nowS,
  );
  return {
    ...agg,
    returnsCost: one(`SELECT COALESCE(SUM(COALESCE(credited_paise, amount_paise)), 0) AS v FROM returns WHERE status = 'approved'`).v,
    refundsDue: one(`SELECT COALESCE(SUM(amount_paise), 0) AS v FROM refunds WHERE status = 'due'`).v,
    payoutsDue: one(`SELECT COALESCE(SUM(payout_paise), 0) AS v FROM orders WHERE payout_status = 'eligible' AND payout_hold = 0 AND delivered_at <= ?`, issueWindowCutoff(now)).v,
    openIssues: one(`SELECT COUNT(*) AS v FROM order_issues WHERE status = 'open'`).v,
    retailers: one(`SELECT COUNT(*) AS v FROM retailers WHERE kyc_status = 'approved'`).v,
    brands: one(`SELECT COUNT(*) AS v FROM brands WHERE status = 'approved'`).v,
    pendingKyc: one(`SELECT (SELECT COUNT(*) FROM retailers WHERE kyc_status='pending') + (SELECT COUNT(*) FROM brands WHERE status='pending') AS v`).v,
    pendingReturns: one(`SELECT COUNT(*) AS v FROM returns WHERE status = 'requested'`).v,
    pendingClaims: one(`SELECT COUNT(*) AS v FROM payment_claims WHERE status = 'pending'`).v,
    repeatRetailers: one(`SELECT COUNT(*) AS v FROM (SELECT retailer_id FROM orders WHERE status NOT IN ('declined','cancelled') GROUP BY retailer_id HAVING COUNT(*) >= 2)`).v,
  };
}

/**
 * SQL: a pending payment report that protects the unpaid Pay-now order `o` (reminder and auto-cancel) for a few days:
 * its own report or one for its whole checkout, for at least what the order still needs, and not filed after a rejected
 * report for it (so refiling cannot hold the stock forever). Takes one parameter: the start of the grace period.
 */
const PROTECTING_CLAIM = `EXISTS (SELECT 1 FROM payment_claims pc WHERE pc.retailer_id = o.retailer_id AND pc.status = 'pending' AND pc.created_at >= ?
    AND (pc.order_id = o.id OR (pc.checkout_ref IS NOT NULL AND pc.checkout_ref = o.checkout_ref))
    AND pc.amount_paise >= o.total_paise - o.credited_paise - o.allocated_paise
    AND NOT EXISTS (SELECT 1 FROM payment_claims x WHERE x.retailer_id = o.retailer_id AND x.status = 'rejected' AND x.id < pc.id
                      AND (x.order_id = o.id OR (x.checkout_ref IS NOT NULL AND x.checkout_ref = o.checkout_ref))))`;

export function recentAudit(db, limit = 15) {
  return db
    .prepare(`SELECT a.*, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ?`)
    .all(limit);
}

/** One-time nudges, as bits in orders.nudge_flags. */
const NUDGE = { accept24: 1, accept40: 2, dispatchLate: 4, shopMayCancel: 8, confirmDelivery: 16, payNow24: 32 };

/**
 * Deadline nudges so orders do not lapse silently: the brand before the 48-hour acceptance cut-off and when
 * dispatch is late; the shop when a late order becomes cancellable and when a parcel should have arrived.
 */
function sendNudges(db, now) {
  let sent = 0;
  const nowMs = now.getTime();
  const claim = db.prepare('UPDATE orders SET nudge_flags = nudge_flags | ? WHERE id = ? AND (nudge_flags & ?) = 0');
  const once = (o, bit, fn) => {
    if (claim.run(bit, o.id, bit).changes === 1) {
      fn();
      sent++;
    }
  };
  const rows = db
    .prepare(
      `SELECT o.*, b.user_id AS brand_user, b.lead_time_days, r.user_id AS shop_user, r.shop_name FROM orders o
       JOIN brands b ON b.id = o.brand_id JOIN retailers r ON r.id = o.retailer_id
       WHERE o.status IN ('placed','accepted','shipped') AND o.kyc_hold = 0 AND NOT (o.terms = 'upfront' AND o.payment_status = 'unpaid')`,
    )
    .all();
  // Pay-now orders still unpaid after a day: one reminder before the 48-hour auto-cancel.
  const unpaidUpfront = db
    .prepare(
      `SELECT o.*, r.user_id AS shop_user FROM orders o JOIN retailers r ON r.id = o.retailer_id
       WHERE o.terms = 'upfront' AND o.payment_status = 'unpaid' AND o.status = 'placed' AND o.placed_at <= ?
         AND NOT ${PROTECTING_CLAIM}`,
    )
    .all(new Date(nowMs - 24 * 3_600_000).toISOString(), addDays(now, -CLAIM_GRACE_DAYS).toISOString());
  tx(db, () => {
    for (const o of unpaidUpfront) {
      once(o, NUDGE.payNow24, () => notify(db, o.shop_user, `Order #${o.id} is waiting for your payment of ${inr(o.total_paise - o.credited_paise - o.allocated_paise)} (reference TK${o.id}). Pay by UPI from the order page within a day, or it is cancelled. Already paid? Send us the UTR there.`, `/orders/${o.id}`));
    }
    for (const o of rows) {
      if (o.status === 'placed') {
        const since = (nowMs - new Date(o.released_at || o.placed_at).getTime()) / 3_600_000;
        const left = Math.max(1, Math.round(RULES.acceptWithinHours - since));
        if (since >= 40) once(o, NUDGE.accept40, () => notify(db, o.brand_user, `Only ${left} hours left to accept order #${o.id} from ${o.shop_name} (${inr(o.total_paise)}), or it is cancelled automatically.`, `/brand/orders/${o.id}`));
        else if (since >= 24) once(o, NUDGE.accept24, () => notify(db, o.brand_user, `Order #${o.id} from ${o.shop_name} (${inr(o.total_paise)}) is waiting for you. Accept or decline within ${left} hours.`, `/brand/orders/${o.id}`));
      } else if (o.status === 'accepted') {
        const due = dispatchBy(o, o.lead_time_days);
        if (now.toISOString() > due) once(o, NUDGE.dispatchLate, () => notify(db, o.brand_user, `Order #${o.id} is late: it was due for dispatch by ${fmtDate(due)}. Ship it today, or tell the shop when it will go.`, `/brand/orders/${o.id}`));
        if (now.toISOString() > endOfIstDay(due, RULES.shopCancelGraceDays).toISOString()) {
          once(o, NUDGE.shopMayCancel, () => notify(db, o.shop_user, `Order #${o.id} has not shipped yet. If you no longer need it, you can cancel it from the order page.`, `/orders/${o.id}`));
        }
      } else if (o.status === 'shipped' && nowMs - new Date(o.shipped_at).getTime() >= 4 * 86_400_000 && nowMs - new Date(o.shipped_at).getTime() < RULES.autoDeliverDays * 86_400_000) {
        // (Older parcels are confirmed automatically, so asking would be noise.)
        once(o, NUDGE.confirmDelivery, () => notify(db, o.shop_user, `Has order #${o.id} arrived? Tap "Received" on the order page, or report a problem within ${RULES.issueWindowHours} hours of delivery.`, `/orders/${o.id}`));
      }
    }
  });
  return sent;
}

/** Follow-up reminders for unpaid Net 60 invoices, by days after the due date (negative: before it). */
const DUNNING = [
  { stage: 1, day: -1, text: (amt, id, late) => `${amt} for order #${id} is due ${late < 0 ? 'tomorrow' : 'today'}. Pay by UPI or bank transfer from the order page.` },
  { stage: 2, day: 3, text: (amt, id) => `${amt} for order #${id} is 3 days overdue. Please pay today to keep Net 60 open.` },
  { stage: 3, day: 7, text: (amt, id) => `${amt} for order #${id} is a week overdue. Net 60 stays paused until it is paid.` },
  { stage: 4, day: 15, text: (amt, id) => `${amt} for order #${id} is 15 days overdue. Please pay now or reply to tell us when you will.` },
  { stage: 5, day: 30, escalate: true, text: (amt, id) => `${amt} for order #${id} is 30 days overdue. Our team will call you; please pay to avoid suspension of your account.` },
];

/**
 * Daily housekeeping. Idempotent; safe to run many times a day.
 * - payment reminders 7 days before due
 * - overdue notices (once)
 * - auto-deliver orders shipped > 14 days ago
 */
export function runDailyJobs(db, now = clock.now()) {
  const out = { reminders: 0, overdue: 0, dunning: 0, autoDelivered: 0 };
  const nowS = now.toISOString();
  const soonS = addDays(now, RULES.reminderDaysBefore).toISOString();
  // Issued Net 60 invoices still unpaid that are due soon or late. Each notice is "claimed" with a conditional
  // UPDATE, so overlapping runs never double-send.
  const open = db
    .prepare(
      `SELECT o.*, r.user_id AS retailer_user, r.shop_name FROM orders o JOIN retailers r ON r.id = o.retailer_id
       WHERE o.terms = 'net60' AND o.payment_status = 'unpaid' AND o.due_at IS NOT NULL AND o.due_at <= ? AND o.status NOT IN ('declined','cancelled')
         AND (o.overdue_notified = 0 OR o.reminder_sent = 0 OR o.dunning_stage < ?)
         AND NOT EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested')`,
    )
    .all(soonS, DUNNING[DUNNING.length - 1].stage);
  // Invoices a shop says it has paid (pending confirmation) are not chased; their notices wait.
  const claimedByShop = new Map();
  const isClaimed = (o) => {
    if (!claimedByShop.has(o.retailer_id)) claimedByShop.set(o.retailer_id, new Set(creditSummary(db, o.retailer_id, now).open.filter((x) => x.claimed).map((x) => x.id)));
    return claimedByShop.get(o.retailer_id).has(o.id);
  };
  tx(db, () => {
    const claimOverdue = db.prepare('UPDATE orders SET overdue_notified = 1, reminder_sent = 1 WHERE id = ? AND overdue_notified = 0');
    const claimReminder = db.prepare('UPDATE orders SET reminder_sent = 1 WHERE id = ? AND reminder_sent = 0');
    const claimStage = db.prepare('UPDATE orders SET dunning_stage = ? WHERE id = ? AND dunning_stage < ?');
    for (const o of open) {
      if (isClaimed(o)) continue;
      const due = o.total_paise - o.credited_paise - o.allocated_paise;
      const late = istDayIndex(now) - istDayIndex(o.due_at); // 0 on the due date, 1 the day after
      if (o.due_at < nowS && claimOverdue.run(o.id).changes === 1) {
        notify(db, o.retailer_user, `Payment of ${inr(due)} for order #${o.id} is overdue. Net 60 is paused until it is cleared.`, `/orders/${o.id}`);
        out.overdue++;
      } else if (o.due_at >= nowS && late < -1 && claimReminder.run(o.id).changes === 1) {
        notify(db, o.retailer_user, `Reminder: ${inr(due)} for order #${o.id} is due soon.`, `/orders/${o.id}`);
        out.reminders++;
      }
      // Follow-ups: only the latest step that applies is sent, so a shop is never sent a burst of old reminders.
      const step = [...DUNNING].reverse().find((d) => late >= d.day && d.stage > o.dunning_stage && (d.day >= 1 || late <= 0));
      if (step && claimStage.run(step.stage, o.id, step.stage).changes === 1) {
        // The first overdue notice already went out today, so a follow-up the same day would be noise.
        if (step.day < 1 || o.overdue_notified) {
          notify(db, o.retailer_user, step.text(inr(due), o.id, late), `/orders/${o.id}`);
          out.dunning++;
        }
        if (step.escalate) notifyAdmins(db, `Call ${o.shop_name}: ${inr(due)} on order #${o.id} is ${late} days overdue.`, '/admin/collections');
      }
    }
  });
  // Housekeeping: expired sessions and old read notifications.
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowS);
  db.prepare('DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at < ?').run(addDays(now, -180).toISOString());
  // Pay-now orders that were never paid release their stock after 48 hours (4 days once part of the money arrived)...
  const unpaidCutoff = addDays(now, -2).toISOString();
  // ...unless the shop has told us it paid (ops confirms within the claim grace period).
  const unpaid = db
    .prepare(
      `SELECT o.id FROM orders o WHERE o.terms = 'upfront' AND o.payment_status = 'unpaid' AND o.status = 'placed' AND o.placed_at <= ?
         AND (o.allocated_paise = 0 OR o.placed_at <= ?)
         AND NOT ${PROTECTING_CLAIM}`,
    )
    .all(unpaidCutoff, addDays(now, -4).toISOString(), addDays(now, -CLAIM_GRACE_DAYS).toISOString());
  out.unpaidCancelled = 0;
  for (const u of unpaid) {
    cancelUnpaidUpfront(db, u.id);
    out.unpaidCancelled++;
  }
  // Orders a brand never accepted are cancelled so the shop's credit and stock are released.
  const acceptCutoff = new Date(now.getTime() - RULES.acceptWithinHours * 3600_000).toISOString();
  const unaccepted = db
    .prepare(`SELECT id FROM orders WHERE status = 'placed' AND kyc_hold = 0 AND COALESCE(released_at, placed_at) <= ? AND NOT (terms = 'upfront' AND payment_status = 'unpaid')`)
    .all(acceptCutoff);
  out.unacceptedCancelled = 0;
  for (const u of unaccepted) {
    cancelUnaccepted(db, u.id);
    out.unacceptedCancelled++;
  }
  out.holdsCancelled = cancelStaleHolds(db, now);
  out.nudges = sendNudges(db, now);
  out.commissionInvoices = issueCommissionInvoices(db, previousMonth(now));
  const cutoff = addDays(now, -RULES.autoDeliverDays).toISOString();
  const stale = db.prepare(`SELECT id FROM orders WHERE status = 'shipped' AND shipped_at <= ?`).all(cutoff);
  for (const st of stale) {
    markDelivered(db, { by: 'system' }, st.id);
    out.autoDelivered++;
  }
  // Keep planner statistics fresh as the data grows (cheap; only re-analyses what changed).
  db.exec('PRAGMA optimize');
  return out;
}

/** KPIs for the brand dashboard. */
/** Orders a brand can act on now, per status (held and unpaid Pay-now orders are not the brand's to act on yet). */
export function brandOrderCounts(db, brandId) {
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS n FROM orders WHERE brand_id = ? AND kyc_hold = 0 AND status IN ('placed','accepted') AND NOT (terms = 'upfront' AND payment_status = 'unpaid') GROUP BY status`)
    .all(brandId);
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

export function brandStats(db, brandId, now = clock.now()) {
  // Unpaid Pay-now orders are not sales yet: they reach the brand only once paid, and lapse after 48 hours.
  const live = `status NOT IN ('declined','cancelled') AND NOT (terms = 'upfront' AND payment_status = 'unpaid')`;
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const since30 = addDays(now, -30).toISOString();
  const counts = brandOrderCounts(db, brandId);
  return {
    gmv30: one(`SELECT COALESCE(SUM(total_paise), 0) AS v FROM orders WHERE brand_id = ? AND kyc_hold = 0 AND ${live} AND placed_at >= ?`, brandId, since30).v,
    orders30: one(`SELECT COUNT(*) AS v FROM orders WHERE brand_id = ? AND kyc_hold = 0 AND ${live} AND placed_at >= ?`, brandId, since30).v,
    toAct: (counts.placed || 0) + (counts.accepted || 0),
    toAccept: counts.placed || 0,
    stockists: one(`SELECT COUNT(DISTINCT retailer_id) AS v FROM orders WHERE brand_id = ? AND kyc_hold = 0 AND ${live}`, brandId).v,
    payoutPending: one(`SELECT COALESCE(SUM(payout_paise), 0) AS v FROM orders WHERE brand_id = ? AND payout_status = 'eligible'`, brandId).v,
    payoutInTransit: one(`SELECT COALESCE(SUM(payout_paise), 0) AS v FROM orders WHERE brand_id = ? AND kyc_hold = 0 AND status IN ('placed','accepted','shipped') AND NOT (terms = 'upfront' AND payment_status = 'unpaid')`, brandId).v,
    directShops: one(`SELECT COUNT(*) AS v FROM brand_retailer_links WHERE brand_id = ?`, brandId).v,
    topProducts: db
      .prepare(
        `SELECT oi.name, SUM(oi.qty) AS units, SUM(oi.taxable_paise) AS value FROM order_items oi JOIN orders o ON o.id = oi.order_id
         WHERE o.brand_id = ? AND o.status NOT IN ('declined','cancelled') GROUP BY oi.product_id ORDER BY units DESC LIMIT 5`,
      )
      .all(brandId),
    topCities: db
      .prepare(
        `SELECT MIN(r.city) AS city, COUNT(DISTINCT o.retailer_id) AS shops, SUM(o.subtotal_paise) AS value FROM orders o JOIN retailers r ON r.id = o.retailer_id
         WHERE o.brand_id = ? AND o.status NOT IN ('declined','cancelled') AND NOT (o.terms = 'upfront' AND o.payment_status = 'unpaid') GROUP BY LOWER(TRIM(r.city)) ORDER BY value DESC LIMIT 5`,
      )
      .all(brandId),
    activeProducts: one(`SELECT COUNT(*) AS v FROM products WHERE brand_id = ? AND active = 1`, brandId).v,
    withPhotos: one(`SELECT COUNT(*) AS v FROM products WHERE brand_id = ? AND active = 1 AND image_path IS NOT NULL`, brandId).v,
    totalOrders: one(`SELECT COUNT(*) AS v FROM orders WHERE brand_id = ?`, brandId).v,
    lowStock: db.prepare(`SELECT id, name, stock, case_pack FROM products WHERE brand_id = ? AND active = 1 AND stock < case_pack * 3 ORDER BY stock LIMIT 5`).all(brandId),
  };
}

export function brandPayoutLedger(db, brandId, { limit = 100, offset = 0 } = {}) {
  return db
    .prepare(
      `SELECT o.*, r.shop_name, p.utr AS payout_utr,
              (SELECT COALESCE(SUM(MIN(i.credited_paise, MAX(0, o.total_paise - o.commission_paise - o.commission_gst_paise - o.tcs_paise - o.tds_paise))), 0) FROM order_issues i WHERE i.order_id = o.id AND i.status = 'credited' AND i.charged_to = 'brand') AS chargeback_paise
       FROM orders o JOIN retailers r ON r.id = o.retailer_id LEFT JOIN payouts p ON p.id = o.payout_id
       WHERE o.brand_id = ? AND o.kyc_hold = 0 AND o.status NOT IN ('declined','cancelled') AND NOT (o.terms = 'upfront' AND o.payment_status = 'unpaid')
       ORDER BY o.id DESC LIMIT ? OFFSET ?`,
    )
    .all(brandId, limit, offset);
}

/** Payout totals across all of a brand's orders (the ledger itself is paginated). */
export function brandPayoutTotals(db, brandId) {
  return db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN payout_status = 'paid' THEN payout_paise END), 0) AS paid,
              COALESCE(SUM(CASE WHEN payout_status = 'eligible' THEN payout_paise END), 0) AS eligible,
              COALESCE(SUM(CASE WHEN payout_status = 'pending' THEN payout_paise END), 0) AS pending
       FROM orders WHERE brand_id = ? AND kyc_hold = 0 AND status NOT IN ('declined','cancelled') AND NOT (terms = 'upfront' AND payment_status = 'unpaid')`,
    )
    .get(brandId);
}

export function listNotifications(db, userId, limit = 50) {
  return db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit);
}

export function unreadCount(db, userId) {
  return db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(userId).n;
}

export function markAllRead(db, userId) {
  db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(nowIso(), userId);
}

/** Shops that buy from a brand, best customers first: how often, how much, how recently, and whether via Direct. */
export function brandShops(db, brandId, now = clock.now()) {
  return db
    .prepare(
      `SELECT r.id, r.shop_name, r.city, r.shop_type,
              COUNT(o.id) AS orders, COALESCE(SUM(o.total_paise), 0) AS gmv, MIN(o.placed_at) AS first_at, MAX(o.placed_at) AS last_at,
              EXISTS (SELECT 1 FROM brand_retailer_links l WHERE l.brand_id = ? AND l.retailer_id = r.id) AS direct
       FROM orders o JOIN retailers r ON r.id = o.retailer_id
       WHERE o.brand_id = ? AND o.kyc_hold = 0 AND o.status NOT IN ('declined','cancelled') AND NOT (o.terms = 'upfront' AND o.payment_status = 'unpaid')
       GROUP BY r.id ORDER BY gmv DESC, last_at DESC LIMIT 500`,
    )
    .all(brandId, brandId)
    .map((x) => ({ ...x, daysSince: Math.max(0, istDayIndex(now) - istDayIndex(x.last_at)) }));
}

/** Every brand for ops: status, catalogue, orders and the payout bank account (verify it before the first payout). */
export function adminBrandList(db) {
  return db
    .prepare(
      `SELECT b.id, b.name, b.slug, b.city, b.state_code, b.gstin, b.status, b.created_at, b.bank_holder, b.bank_account_no, b.bank_ifsc, b.bank_verified_at, b.bank_updated_at,
              (SELECT COUNT(*) FROM products p WHERE p.brand_id = b.id AND p.active = 1) AS live_products,
              (SELECT COUNT(*) FROM orders o WHERE o.brand_id = b.id AND o.status NOT IN ('declined','cancelled')) AS orders,
              u.email, u.phone
       FROM brands b JOIN users u ON u.id = b.user_id ORDER BY (b.bank_account_no IS NOT NULL AND b.bank_verified_at IS NULL) DESC, b.status = 'approved' DESC, b.name`,
    )
    .all();
}

/** Everything ops needs about one shop on one page (support calls, collections, KYC follow-ups). */
export function shopDetail(db, retailerId) {
  const r = db
    .prepare('SELECT r.*, u.name AS owner, u.email, u.phone, u.created_at AS joined_at, u.terms_version, u.terms_accepted_at, u.wa_opt_in FROM retailers r JOIN users u ON u.id = r.user_id WHERE r.id = ?')
    .get(Number(retailerId) || 0);
  if (!r) throw notFound('Shop');
  const orders = db
    .prepare(
      `SELECT o.*, b.name AS brand_name, EXISTS (SELECT 1 FROM refunds f WHERE f.order_id = o.id AND f.status = 'due') AS refund_due
       FROM orders o JOIN brands b ON b.id = o.brand_id WHERE o.retailer_id = ? ORDER BY o.id DESC LIMIT 50`,
    )
    .all(r.id);
  const claims = db.prepare('SELECT * FROM payment_claims WHERE retailer_id = ? ORDER BY id DESC LIMIT 10').all(r.id);
  const refunds = db.prepare('SELECT * FROM refunds WHERE retailer_id = ? ORDER BY id DESC LIMIT 10').all(r.id);
  const payments = db.prepare('SELECT * FROM payments WHERE retailer_id = ? ORDER BY id DESC LIMIT 10').all(r.id);
  const history = db
    .prepare(
      `SELECT a.*, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
       WHERE (a.entity = 'retailer' AND a.entity_id = ?) OR (a.entity = 'order' AND a.entity_id IN (SELECT id FROM orders WHERE retailer_id = ?))
       ORDER BY a.id DESC LIMIT 25`,
    )
    .all(r.id, r.id);
  return { r, orders, claims, refunds, payments, history };
}
