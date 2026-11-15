// "Report a problem" after delivery: damaged, short, wrong items, or a parcel that never arrived.
import { RULES, config } from '../config.js';
import { checkImage, storePrivateImage } from './catalog.js';
import { tx } from '../db.js';
import { clock, nowIso, addDays } from '../lib/dates.js';
import { roundDiv, inr } from '../lib/money.js';
import { AppError, notFound } from './errors.js';
import { audit, notify, notifyAdmins, clean } from './accounts.js';
import { applyCredit, creditMessage } from './ledger.js';
import { claimedUnits } from './returns.js';

export const ISSUE_KINDS = {
  damaged: 'Damaged items',
  short: 'Items missing (short delivery)',
  wrong: 'Wrong items',
  not_received: 'Parcel not received',
};

/** Which kinds of problem the shop can report on this order right now. */
export function issueOptions(o, now = clock.now()) {
  if (o.issue) return { kinds: [], why: 'A problem report already exists for this order.' };
  if (o.status === 'delivered' && o.delivered_at) {
    const until = new Date(new Date(o.delivered_at).getTime() + RULES.issueWindowHours * 3600_000);
    if (now <= until) return { kinds: ['damaged', 'short', 'wrong'], until: until.toISOString() };
    return { kinds: [], why: `Problems must be reported within ${RULES.issueWindowHours} hours of delivery.` };
  }
  if (o.status === 'shipped' && o.shipped_at && now >= addDays(o.shipped_at, RULES.notReceivedAfterDays)) return { kinds: ['not_received'] };
  return { kinds: [] };
}

export function reportIssue(db, retailer, userId, orderId, form, files = []) {
  // Up to 3 photos of the damage, checked by their real content (not the file name).
  const photos = (files || []).filter((f) => f.field === 'photos' && f.data?.length).slice(0, 4);
  if (photos.length > 3) throw new AppError('Add at most 3 photos.');
  const kinds = photos.map((f) => checkImage(f, config.maxIssuePhotoBytes));
  const kind = String(form.kind || '');
  const note = clean(form.note, 500);
  if (!Object.hasOwn(ISSUE_KINDS, kind)) throw new AppError('Choose what went wrong.');
  if (note.length < 5) throw new AppError('Describe the problem in a few words.');
  return tx(db, () => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ? AND retailer_id = ?').get(Number(orderId) || 0, retailer.id);
    if (!o) throw notFound('Order');
    o.issue = db.prepare('SELECT 1 FROM order_issues WHERE order_id = ?').get(o.id);
    const opts = issueOptions(o);
    if (!opts.kinds.includes(kind)) throw new AppError(opts.why || 'This problem cannot be reported on this order now.');
    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(o.id);
    const claimed = claimedUnits(db, o.id, { issues: false });
    let picked = [];
    let amount = 0;
    if (o.total_paise - o.credited_paise <= 0) throw new AppError('This order has already been fully credited.');
    if (kind === 'not_received') {
      picked = items.map((i) => ({ itemId: i.id, name: i.name, qty: i.qty }));
      amount = o.total_paise - o.credited_paise;
    } else {
      for (const it of items) {
        const raw = String(form[`qty_${it.id}`] ?? '0').trim();
        const q = /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
        const max = Math.max(0, it.qty - (claimed.get(it.id) || 0));
        if (!Number.isInteger(q) || q < 0 || q > max) throw new AppError(max < it.qty ? `You can report up to ${max} of ${it.name} (the rest is already in your return request).` : `Quantity for ${it.name} must be between 0 and ${it.qty}.`);
        if (q > 0) {
          const value = roundDiv((it.taxable_paise + it.tax_paise) * q, it.qty);
          picked.push({ itemId: it.id, name: it.name, qty: q, value });
          amount += value;
        }
      }
      if (!picked.length) throw new AppError('Choose the affected items and quantities.');
      amount = Math.min(amount, o.total_paise - o.credited_paise);
    }
    const stored = photos.map((f, i) => storePrivateImage(f, kinds[i]));
    db.prepare('INSERT INTO order_issues (order_id, retailer_id, kind, items_json, note, amount_paise, created_at, photos_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      o.id,
      retailer.id,
      kind,
      JSON.stringify(picked),
      note,
      amount,
      nowIso(),
      stored.length ? JSON.stringify(stored) : null,
    );
    if (o.payout_status !== 'paid') db.prepare('UPDATE orders SET payout_hold = 1 WHERE id = ?').run(o.id);
    const brandUser = db.prepare('SELECT user_id FROM brands WHERE id = ?').get(o.brand_id).user_id;
    notify(db, brandUser, `${retailer.shop_name} reported a problem on order #${o.id}: ${ISSUE_KINDS[kind]} (${inr(amount)}). Thokly will review; the payout for this order is on hold.`, `/brand/orders/${o.id}`);
    notifyAdmins(db, `Problem on order #${o.id} (${ISSUE_KINDS[kind]}) by ${retailer.shop_name}: ${inr(amount)}`, '/admin/issues');
    audit(db, userId, 'report_issue', 'order', o.id, { kind, amount });
    return { amount };
  });
}

/**
 * How a credit note charged to the brand splits: the brand bears it up to the payout it was due (order total less
 * commission, GST on commission, TCS and TDS), and Thokly covers the rest, since payouts are never clawed back.
 * The sales register reports the same split (reports.js BRAND_SHARE).
 */
export function chargeSplit(o, credit) {
  const due = Math.max(0, o.total_paise - o.commission_paise - o.commission_gst_paise - o.tcs_paise - o.tds_paise);
  const brand = Math.min(credit, due, Math.max(0, o.payout_paise ?? due));
  return { brand, thokly: credit - brand };
}

/**
 * Resolve: credit (credit note to the shop, charged to the brand's payout or absorbed by Thokly),
 * reship (brand sends replacements), or reject. Releases the payout hold, except for a reship: that waits until the
 * brand records the replacement's courier and tracking number (recordReship).
 */
export function resolveIssue(db, adminId, issueId, { action, chargeTo, note, amount: amountInput }) {
  const adminNote = clean(note, 300) || null;
  if (!['credit', 'reship', 'reject'].includes(action)) throw new AppError('Choose how to resolve the problem.');
  if (action === 'credit' && !['brand', 'thokly'].includes(chargeTo)) throw new AppError('Choose who bears the cost (brand or Thokly).');
  return tx(db, () => {
    const is = db.prepare('SELECT * FROM order_issues WHERE id = ?').get(Number(issueId) || 0);
    if (!is) throw notFound('Problem report');
    if (is.status !== 'open') throw new AppError(`This report is already ${is.status}.`);
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(is.order_id);
    const now = nowIso();
    const shopUser = db.prepare('SELECT user_id FROM retailers WHERE id = ?').get(o.retailer_id).user_id;
    const brandUser = db.prepare('SELECT user_id FROM brands WHERE id = ?').get(o.brand_id).user_id;
    let msg;
    let brandMsg;
    let split = { brand: 0, thokly: 0 };
    if (action === 'credit') {
      let amount = is.amount_paise;
      if (amountInput !== undefined && String(amountInput).trim() !== '') {
        amount = Math.round(Number(amountInput));
        if (!Number.isInteger(amount) || amount <= 0 || amount > is.amount_paise) throw new AppError(`Credit must be between ₹0.01 and ${inr(is.amount_paise)}.`);
      }
      if (chargeTo === 'brand' && o.payout_status === 'paid') throw new AppError('This payout was already sent. Charge it to Thokly, or recover it from the brand separately.');
      const c = applyCredit(db, o.id, amount, `Problem credit CN-P${is.id}`);
      if (!c.applied) throw new AppError('Nothing is left to credit on this order.');
      const applied = c.applied;
      db.prepare('UPDATE order_issues SET credited_paise = ? WHERE id = ?').run(applied, is.id);
      if (is.kind === 'not_received' && o.status === 'shipped') {
        // Closed as lost in transit: no delivery, no free-return window.
        db.prepare("UPDATE orders SET status = 'delivered', delivered_at = ?, delivered_by = 'admin', payout_status = 'eligible' WHERE id = ?").run(now, o.id);
      }
      if (chargeTo === 'brand') {
        // The brand bears the credit up to its payout; any rest is Thokly's (shown as "covered by Thokly" in the sales
        // register and recorded in the audit log), so the brand is never charged more than it was due.
        split = chargeSplit(o, applied);
        db.prepare('UPDATE orders SET payout_paise = payout_paise - ? WHERE id = ?').run(split.brand, o.id);
        // Nothing left to pay out: close the payout instead of leaving a ₹0 transfer in the queue.
        db.prepare("UPDATE orders SET payout_status = 'void' WHERE id = ? AND payout_paise = 0 AND payout_status IN ('pending','eligible')").run(o.id);
      }
      msg = creditMessage(c);
      brandMsg =
        chargeTo === 'brand'
          ? `${inr(applied)} credit note issued to the shop: ${inr(split.brand)} deducted from your payout${split.thokly ? `, which was all of it; Thokly covers the remaining ${inr(split.thokly)}` : ''}`
          : `${inr(applied)} credit note issued to the shop (covered by Thokly; your payout is unchanged)`;
    } else if (action === 'reship') {
      msg = 'the brand will reship the affected items; you will get the tracking number here';
      brandMsg = 'please reship the affected items and enter the courier and tracking number on the order page. The payout is released once you do';
    } else {
      msg = 'the report was not accepted';
      brandMsg = 'the report was not accepted; your payout is released';
    }
    db.prepare('UPDATE order_issues SET status = ?, charged_to = ?, admin_note = ?, resolved_at = ? WHERE id = ?').run(
      action === 'credit' ? 'credited' : action === 'reship' ? 'reshipped' : 'rejected',
      action === 'credit' ? chargeTo : null,
      adminNote,
      now,
      is.id,
    );
    if (action !== 'reship') db.prepare('UPDATE orders SET payout_hold = 0 WHERE id = ?').run(o.id);
    notify(db, shopUser, `Problem on order #${o.id} resolved: ${msg}.${adminNote ? ` ${adminNote}` : ''}`, `/orders/${o.id}`);
    notify(db, brandUser, `Problem on order #${o.id} resolved: ${brandMsg}.${adminNote ? ` ${adminNote}` : ''}`, `/brand/orders/${o.id}`);
    audit(db, adminId, 'resolve_issue', 'order', o.id, { action, chargeTo: chargeTo || null, ...(action === 'credit' && chargeTo === 'brand' ? { brandShare: split.brand, thoklyCovers: split.thokly } : {}) });
  });
}

/** The brand sent the replacement for a reship decision: record it, tell the shop, release the payout hold. */
export function recordReship(db, brand, userId, orderId, { courier, tracking }) {
  const c = clean(courier, 60);
  const t = clean(tracking, 60).replace(/\s+/g, ' ');
  if (c.length < 2) throw new AppError('Enter the courier name.');
  if (!/^[A-Za-z0-9][A-Za-z0-9 \/-]{3,39}$/.test(t)) throw new AppError('Enter the tracking / AWB number (4–40 letters, digits, spaces, - or /).');
  return tx(db, () => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ? AND brand_id = ?').get(Number(orderId) || 0, brand.id);
    if (!o) throw notFound('Order');
    const is = db.prepare("SELECT * FROM order_issues WHERE order_id = ? AND status = 'reshipped' AND reship_tracking IS NULL").get(o.id);
    if (!is) throw new AppError('There is no reship waiting for a tracking number on this order.');
    db.prepare('UPDATE order_issues SET reship_courier = ?, reship_tracking = ?, reshipped_at = ? WHERE id = ?').run(c, t, nowIso(), is.id);
    db.prepare('UPDATE orders SET payout_hold = 0 WHERE id = ?').run(o.id);
    const shopUser = db.prepare('SELECT user_id FROM retailers WHERE id = ?').get(o.retailer_id).user_id;
    notify(db, shopUser, `Replacement for order #${o.id} is on its way: ${c}, tracking ${t}.`, `/orders/${o.id}`);
    audit(db, userId, 'reship', 'order', o.id, { courier: c, tracking: t });
  });
}

export function listIssues(db, status = 'open') {
  return db
    .prepare(
      `SELECT i.*, o.total_paise, o.payout_paise, o.payout_status, o.payout_hold, o.delivered_at, o.shipped_at, r.shop_name, r.city, b.name AS brand_name
       FROM order_issues i JOIN orders o ON o.id = i.order_id JOIN retailers r ON r.id = i.retailer_id JOIN brands b ON b.id = o.brand_id
       WHERE (? = 'all' OR i.status = ?) ORDER BY i.id DESC`,
    )
    .all(status, status);
}
