import { RULES } from '../config.js';
import { tx } from '../db.js';
import { clock, nowIso, endOfIstDay, fmtDate } from '../lib/dates.js';
import { isFirstLiveOrder } from './orders.js';
import { applyCredit, creditMessage } from './ledger.js';
import { roundDiv, inr } from '../lib/money.js';
import { AppError, notFound } from './errors.js';
import { audit, notify, notifyAdmins, clean } from './accounts.js';

/**
 * Units of each order line already claimed elsewhere, so the same units are never credited twice:
 * a problem report (open or credited) blocks those units from a return, and the other way round.
 */
export function claimedUnits(db, orderId, { returns = true, issues = true } = {}) {
  const used = new Map();
  const add = (json) => {
    for (const p of JSON.parse(json || '[]')) used.set(p.itemId, (used.get(p.itemId) || 0) + p.qty);
  };
  if (returns) for (const r of db.prepare("SELECT items_json FROM returns WHERE order_id = ? AND status IN ('requested','approved')").all(orderId)) add(r.items_json);
  if (issues) for (const i of db.prepare("SELECT items_json FROM order_issues WHERE order_id = ? AND status IN ('open','credited')").all(orderId)) add(i.items_json);
  return used;
}

/** Why a return is (not) possible for this order, for UI and validation. */
export function returnEligibility(order, now = clock.now()) {
  if (order.ret) return { ok: false, why: `A return request already exists (${order.ret.status}).` };
  if (order.is_direct) return { ok: false, why: 'Free returns don’t apply to Thokly Direct orders (you already know this brand).' };
  const first = order.isFirstLive ?? Boolean(order.is_first_order);
  if (!first) return { ok: false, why: 'Free returns apply to your first order with each brand.' };
  if (order.status !== 'delivered') return { ok: false, why: 'Returns open once the order is delivered.' };
  if (order.total_paise - order.credited_paise <= 0) return { ok: false, why: 'This order has already been fully credited.' };
  if (order.issue?.kind === 'not_received' && order.issue.status === 'credited') return { ok: false, why: 'This parcel was credited as not received.' };
  // Net 60: decide by the due date ("pay for what sold, return the rest"). Pay now: 60 days from delivery.
  const deadline = order.terms === 'net60' && order.due_at ? new Date(order.due_at) : endOfIstDay(order.delivered_at, RULES.returnWindowDays);
  if (now > deadline) return { ok: false, why: order.terms === 'net60' ? 'The free return window closed on the payment due date.' : `The ${RULES.returnWindowDays}-day free return window has closed.` };
  // A Pay-now return is refunded in cash, so it needs a verified shop: otherwise an unverified shop and a colluding brand
  // could turn first-order returns into money. A Net 60 return only lowers what the shop owes, so it is unchanged.
  const kyc = order.retailer?.kyc_status ?? order.kyc_status;
  if (order.terms === 'upfront' && kyc !== undefined && kyc !== 'approved') {
    return { ok: false, why: 'Free returns on Pay-now orders open once your shop is verified, because the refund is paid to your bank account. Message Thokly support on WhatsApp to finish verification.' };
  }
  return { ok: true, deadline: deadline.toISOString() };
}

export function requestReturn(db, retailer, userId, orderId, form) {
  const reason = clean(form.reason, 500);
  if (reason.length < 5) throw new AppError('Tell us briefly why you are returning these items.');
  return tx(db, () => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ? AND retailer_id = ?').get(Number(orderId) || 0, retailer.id);
    if (!o) throw notFound('Order');
    o.ret = db.prepare('SELECT * FROM returns WHERE order_id = ?').get(o.id) || null;
    o.isFirstLive = isFirstLiveOrder(db, o);
    o.issue = db.prepare('SELECT kind, status FROM order_issues WHERE order_id = ?').get(o.id) || null;
    o.kyc_status = db.prepare('SELECT kyc_status FROM retailers WHERE id = ?').get(o.retailer_id)?.kyc_status ?? null;
    const el = returnEligibility(o);
    if (!el.ok) throw new AppError(el.why);
    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(o.id);
    const claimed = claimedUnits(db, o.id, { returns: false });
    const picked = [];
    let amount = 0;
    for (const it of items) {
      const raw = String(form[`qty_${it.id}`] ?? '0').trim();
      const q = /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
      const max = Math.max(0, it.qty - (claimed.get(it.id) || 0));
      if (!Number.isInteger(q) || q < 0 || q > max) {
        throw new AppError(max < it.qty ? `You can return up to ${max} of ${it.name} (the rest was covered by your problem report).` : `Return quantity for ${it.name} must be between 0 and ${it.qty}.`);
      }
      if (q > 0) {
        const value = roundDiv((it.taxable_paise + it.tax_paise) * q, it.qty);
        picked.push({ itemId: it.id, name: it.name, qty: q, value });
        amount += value;
      }
    }
    if (!picked.length) throw new AppError('Choose at least one item to return.');
    const goods = picked.map((p) => `${p.qty} × ${p.name}`).join(', ');
    // The whole order comes back (every unit returned now, or already credited by a problem report): the supply is
    // undone, so the freight and its GST are credited too. A partial return credits goods only.
    const settled = new Map();
    for (const i of db.prepare("SELECT items_json FROM order_issues WHERE order_id = ? AND status = 'credited'").all(o.id)) {
      for (const p of JSON.parse(i.items_json || '[]')) settled.set(p.itemId, (settled.get(p.itemId) || 0) + p.qty);
    }
    const back = new Map(picked.map((p) => [p.itemId, p.qty]));
    const freightValue = (o.shipping_paise || 0) + (o.shipping_tax_paise || 0);
    const freight = freightValue > 0 && items.every((it) => (back.get(it.id) || 0) + (settled.get(it.id) || 0) >= it.qty) ? freightValue : 0;
    if (freight) {
      picked.push({ itemId: null, name: 'Freight & packing (whole order returned)', qty: 1, value: freight, freight: true });
      amount += freight;
    }
    // Never more than what is still uncredited on the invoice.
    amount = Math.min(amount, o.total_paise - o.credited_paise);
    const r = db
      .prepare('INSERT INTO returns (order_id, retailer_id, reason, items_json, amount_paise, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(o.id, retailer.id, reason, JSON.stringify(picked), amount, nowIso());
    notifyAdmins(db, `Return requested on order #${o.id} by ${retailer.shop_name}: ${inr(amount)}${freight ? ` (the whole order, so ${inr(freight)} freight and its GST are included)` : ''}`, '/admin/returns');
    const brandUser = db.prepare('SELECT user_id FROM brands WHERE id = ?').get(o.brand_id).user_id;
    notify(db, brandUser, `${retailer.shop_name} requested a free return on order #${o.id} (${goods}). Thokly covers it; your payout is not affected.`, `/brand/orders/${o.id}`);
    audit(db, userId, 'request', 'return', Number(r.lastInsertRowid), { orderId: o.id, amount, freight });
    return { amount, freight };
  });
}

/**
 * Approve: Thokly issues a credit note to the retailer. The brand keeps its full payout
 * (free returns on first orders are funded by Thokly).
 */
/**
 * Ops books the pickup of returned goods (they go back to the brand's pickup address). The credit note is issued
 * only when the goods are received (resolveReturn with approve), so a shop is not credited for goods it keeps.
 */
export function arrangePickup(db, adminId, returnId, { courier, awb }) {
  const c = clean(courier, 60);
  const t = clean(awb, 60).replace(/\s+/g, ' ');
  if (c.length < 2) throw new AppError('Enter the courier name.');
  if (!/^[A-Za-z0-9][A-Za-z0-9 \/-]{3,39}$/.test(t)) throw new AppError('Enter the pickup AWB / reference (4–40 letters, digits, spaces, - or /).');
  return tx(db, () => {
    const r = db.prepare('SELECT * FROM returns WHERE id = ?').get(Number(returnId) || 0);
    if (!r) throw notFound('Return');
    if (r.status !== 'requested') throw new AppError(`This return is already ${r.status}.`);
    db.prepare('UPDATE returns SET pickup_courier = ?, pickup_awb = ?, pickup_at = ? WHERE id = ?').run(c, t, nowIso(), r.id);
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(r.order_id);
    const shopUser = db.prepare('SELECT user_id FROM retailers WHERE id = ?').get(r.retailer_id).user_id;
    const brand = db.prepare('SELECT user_id, pickup_address, pickup_pincode FROM brands WHERE id = ?').get(o.brand_id);
    notify(db, shopUser, `Pickup booked for your return on order #${o.id}: ${c}, AWB ${t}. Please pack the items as received; the credit note is issued once they reach the brand.`, `/orders/${o.id}`);
    notify(db, brand.user_id, `Returned items from order #${o.id} are coming back to your pickup address (${c}, AWB ${t}). Thokly funds this free return; your payout is not affected.`, `/brand/orders/${o.id}`);
    audit(db, adminId, 'return_pickup', 'return', r.id, { courier: c, awb: t });
  });
}

export function resolveReturn(db, adminId, returnId, { approve, note, amount: amountInput }) {
  return tx(db, () => {
    const r = db.prepare('SELECT * FROM returns WHERE id = ?').get(Number(returnId) || 0);
    if (!r) throw notFound('Return');
    if (r.status !== 'requested') throw new AppError(`This return is already ${r.status}.`);
    if (approve && !r.pickup_awb && !String(note || '').trim()) {
      throw new AppError('Book the pickup first: the credit note is issued when the goods are back. (If the shop returned them another way, say how in the note.)');
    }
    // Part of the goods missing or not resaleable: credit less than requested.
    let creditAmount = r.amount_paise;
    if (approve && amountInput !== undefined && String(amountInput).trim() !== '') {
      creditAmount = Math.round(Number(String(amountInput).replace(/[,\s₹]/g, '')) * 100);
      if (!Number.isInteger(creditAmount) || creditAmount <= 0 || creditAmount > r.amount_paise) throw new AppError(`Credit must be between ₹0.01 and ${inr(r.amount_paise)}.`);
    }
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(r.order_id);
    const now = nowIso();
    const adminNote = clean(note, 300) || null;
    db.prepare('UPDATE returns SET status = ?, admin_note = ?, resolved_at = ? WHERE id = ?').run(approve ? 'approved' : 'rejected', adminNote, now, r.id);
    const userId = db.prepare('SELECT user_id FROM retailers WHERE id = ?').get(r.retailer_id).user_id;
    if (approve) {
      const c = applyCredit(db, o.id, creditAmount, `Free return CN-R${r.id}`);
      db.prepare('UPDATE returns SET credited_paise = ? WHERE id = ?').run(c.applied, r.id);
      const after = db.prepare('SELECT total_paise - credited_paise - allocated_paise AS due, payment_status FROM orders WHERE id = ?').get(o.id);
      const owe = after.payment_status === 'unpaid' && o.terms === 'net60' ? ` You now owe ${inr(Math.max(0, after.due))} on this order.` : '';
      const freight = JSON.parse(r.items_json || '[]').find((p) => p.freight);
      const freightNote = freight
        ? ` The whole order came back, so this includes ${inr(freight.value)} for freight and its GST.`
        : o.shipping_paise
          ? ' Freight is credited only when the whole order is returned.'
          : '';
      notify(db, userId, `Return on order #${o.id} approved: ${creditMessage(c)}.${freightNote}${owe}`, `/orders/${o.id}`);
    } else {
      // Give the shop a fair chance to pay after a rejection close to (or past) the due date.
      let extra = '';
      if (o.terms === 'net60' && o.payment_status === 'unpaid' && o.due_at) {
        const grace = endOfIstDay(clock.now(), RULES.returnGraceDays).toISOString();
        if (grace > o.due_at) {
          db.prepare('UPDATE orders SET due_at = ?, overdue_notified = 0, reminder_sent = 0 WHERE id = ?').run(grace, o.id);
          extra = ` You have until ${fmtDate(grace)} to pay.`;
        }
      }
      notify(db, userId, `Return on order #${o.id} was not approved.${adminNote ? ` Note: ${adminNote}` : ''}${extra}`, `/orders/${o.id}`);
    }
    audit(db, adminId, approve ? 'approve' : 'reject', 'return', r.id, { orderId: o.id, amount: r.amount_paise });
    return { approved: Boolean(approve) };
  });
}

export function listReturns(db, status = 'requested') {
  return db
    .prepare(
      `SELECT rt.*, o.total_paise, o.delivered_at, o.payment_status, r.shop_name, r.city, b.name AS brand_name
       FROM returns rt JOIN orders o ON o.id = rt.order_id JOIN retailers r ON r.id = rt.retailer_id JOIN brands b ON b.id = o.brand_id
       WHERE (? = 'all' OR rt.status = ?) ORDER BY rt.id DESC`,
    )
    .all(status, status);
}

/**
 * A credit note as a document: "R12" (free return) or "P5" (delivery problem), with its order and parties.
 * `retailerId` limits it to that shop's own notes (null for ops).
 */
export function creditNote(db, ref, retailerId = null) {
  const m = /^([RP])(\d{1,9})$/.exec(String(ref || '').toUpperCase());
  if (!m) throw notFound('Credit note');
  const row =
    m[1] === 'R'
      ? db.prepare("SELECT id, order_id, retailer_id, credited_paise AS amount, amount_paise AS requested, admin_note, resolved_at, reason, items_json, 'Free return' AS kind FROM returns WHERE id = ? AND status = 'approved'").get(Number(m[2]))
      : db.prepare("SELECT id, order_id, retailer_id, credited_paise AS amount, amount_paise AS requested, admin_note, resolved_at, note AS reason, items_json, 'Delivery problem' AS kind FROM order_issues WHERE id = ? AND status = 'credited'").get(Number(m[2]));
  if (!row || !row.amount || (retailerId !== null && row.retailer_id !== retailerId)) throw notFound('Credit note');
  const o = db.prepare('SELECT o.*, b.name AS brand_name, b.gstin AS brand_gstin FROM orders o JOIN brands b ON b.id = o.brand_id WHERE o.id = ?').get(row.order_id);
  const r = db.prepare('SELECT shop_name, gstin, udyam, address, city, pincode, state_code FROM retailers WHERE id = ?').get(row.retailer_id);
  return { ref: `CN-${m[1]}${m[2]}`, ...row, items: JSON.parse(row.items_json || '[]'), order: o, shop: r };
}
