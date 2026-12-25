import { RULES, config } from '../config.js';
import { tx } from '../db.js';
import { randomToken } from '../lib/auth.js';
import { clock, nowIso, financialYear, endOfIstDay, istDayIndex, istDateInput, fmtDate } from '../lib/dates.js';
import { priceOrder, inr, shippingFor } from '../lib/money.js';
import { AppError, notFound } from './errors.js';
import { audit, notify, clean } from './accounts.js';
import { getCart, addToCart } from './cart.js';
import { creditSummary, bumpThreshold, grantBump } from './credit.js';
import { addRefund, orderRefunds } from './ledger.js';
import { assertNewReference } from './references.js';
import { readIrpPaste, signedQrClaims, isRealDate, claimAmount } from '../lib/einvoice.js';

const LIVE = `status NOT IN ('declined','cancelled')`;

function brandUserId(db, brandId) {
  return db.prepare('SELECT user_id FROM brands WHERE id = ?').get(brandId)?.user_id;
}
function retailerUserId(db, retailerId) {
  return db.prepare('SELECT user_id FROM retailers WHERE id = ?').get(retailerId)?.user_id;
}

/**
 * Place one order per brand for every cart group that is ready. Groups below the brand minimum
 * (or with stock problems) stay in the cart.
 */
export function checkout(db, retailerId, { terms, note, expectedTotal = null }) {
  if (terms !== 'upfront' && terms !== 'net60') throw new AppError('Choose how you want to pay.');
  const orderNote = clean(note, 300) || null;

  return tx(db, () => {
    const retailer = db.prepare('SELECT * FROM retailers WHERE id = ?').get(retailerId);
    if (!retailer) throw notFound('Shop');
    if (retailer.kyc_status === 'rejected') throw new AppError('Your shop could not be verified, so ordering is disabled. Please message Thokly support on WhatsApp (link at the bottom of every page).', 403);

    const cart = getCart(db, retailer);
    const ready = cart.groups.filter((g) => g.ready);
    if (!cart.groups.length) throw new AppError('Your cart is empty.');
    if (!ready.length) throw new AppError('No brand in your cart is ready yet. Check minimum orders and stock notes in your cart.');
    const grandTotal = ready.reduce((s, g) => s + g.total, 0);
    if (!Number.isSafeInteger(grandTotal) || grandTotal > RULES.maxCheckoutPaise) throw new AppError('This order is above ₹50,00,000. Please split it or contact Thokly support.');
    if (expectedTotal !== null && expectedTotal !== undefined && String(expectedTotal) !== '' && Number(expectedTotal) !== grandTotal) {
      throw new AppError(`Prices or stock changed since you opened your cart. The new total is ${inr(grandTotal)}. Please review your cart and place the order again.`);
    }

    // Unpaid Pay-now orders reserve stock until they are paid or lapse (48 h), so no shop may lock up a brand's
    // inventory with checkouts it never pays: a few open at once, and until KYC approval also at most ₹50,000 in total.
    if (terms === 'upfront' && !config.simulatePayments) {
      const verified = retailer.kyc_status === 'approved';
      const unpaid = db
        .prepare("SELECT COUNT(DISTINCT checkout_ref) AS n, COALESCE(SUM(total_paise), 0) AS v FROM orders WHERE retailer_id = ? AND terms = 'upfront' AND payment_status = 'unpaid' AND status = 'placed'")
        .get(retailer.id);
      if (unpaid.n >= (verified ? RULES.unpaidCheckouts : RULES.unverifiedUnpaidCheckouts)) {
        throw new AppError(`You already have ${unpaid.n} unpaid Pay-now checkouts. Pay or cancel your earlier unpaid order first${verified ? '' : ' (once your shop is verified, you can keep more open)'}.`);
      }
      if (!verified && unpaid.v + grandTotal > RULES.unverifiedUnpaidMaxPaise) {
        throw new AppError(`Until your shop is verified, unpaid Pay-now orders can total at most ${inr(RULES.unverifiedUnpaidMaxPaise)}${unpaid.v ? ` (${inr(unpaid.v)} is unpaid now)` : ''}. Pay or cancel your earlier unpaid order first, or order less.`);
      }
    }
    if (terms === 'net60' && !config.net60) throw new AppError('Net 60 is not available yet. Please choose Pay now.');
    if (terms === 'net60') {
      // The first Net 60 order is the shop's explicit acceptance of the credit terms (kept with the version shown).
      db.prepare('UPDATE retailers SET credit_terms_version = ?, credit_terms_accepted_at = ? WHERE id = ? AND credit_terms_accepted_at IS NULL').run(config.termsVersion, nowIso(), retailer.id);
      const credit = creditSummary(db, retailer.id);
      if (credit.overdueForCredit) throw new AppError(`You have ${inr(credit.overdueForCredit)} overdue${credit.overdueAmount ? '' : ' (your payment report is being checked)'}. Net 60 reopens once the payment is confirmed; you can pay now by UPI meanwhile.`);
      if (grandTotal > credit.available) {
        throw new AppError(
          retailer.kyc_status === 'pending'
            ? `Until your shop is verified you can order up to ${inr(credit.limit)} on Net 60 (available ${inr(credit.available)}). Pay now for larger orders.`
            : `This checkout (${inr(grandTotal)}) is more than your available Net 60 credit (${inr(credit.available)}). Pay now by UPI or remove some items.`,
        );
      }
    }

    const ref = randomToken(6);
    const now = nowIso();
    const orderIds = [];
    const hold = terms === 'net60' && retailer.kyc_status === 'pending' ? 1 : 0;
    for (const g of ready) {
      for (const it of g.items) {
        const r = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ? AND active = 1').run(it.qty, it.id, it.qty);
        if (r.changes !== 1) throw new AppError(`${it.name} just sold out. Please review your cart.`);
      }
      const commissionBp = g.isDirect ? (terms === 'net60' ? RULES.directNet60CommissionBp : RULES.directCommissionBp) : RULES.commissionBp;
      const goods = g.items.reduce((s, i) => s + i.wholesale_paise * i.qty, 0);
      const priced = priceOrder(
        g.items.map((i) => ({ productId: i.id, name: i.name, sku: i.sku, hsn: i.hsn, uqc: i.uqc || 'NOS', gstRateBp: i.gst_rate_bp, unitPaise: i.wholesale_paise, mrpPaise: i.mrp_paise, qty: i.qty })),
        { interState: g.interState, commissionBp, shippingPaise: shippingFor(goods, g.shippingFee, g.freeShippingAbove), scheme: g.gstScheme || 'regular' },
      );
      const info = db
        .prepare(
          `INSERT INTO orders (checkout_ref, retailer_id, brand_id, status, terms, is_first_order, is_direct, inter_state, ship_state_code,
             subtotal_paise, cgst_paise, sgst_paise, igst_paise, total_paise, commission_bp, commission_paise, commission_gst_paise,
             tcs_paise, tds_paise, payout_paise, payment_status, note, placed_at, paid_at, shipping_paise, shipping_tax_paise, shipping_rate_bp, kyc_hold,
             allocated_paise, gst_scheme, tcs_base_paise, shipping_hsn)
           VALUES (?, ?, ?, 'placed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ref,
          retailer.id,
          g.brandId,
          terms,
          g.isFirstOrder ? 1 : 0,
          g.isDirect ? 1 : 0,
          g.interState ? 1 : 0,
          retailer.state_code,
          priced.subtotal,
          priced.cgst,
          priced.sgst,
          priced.igst,
          priced.total,
          commissionBp,
          priced.commission,
          priced.commissionGst,
          priced.tcs,
          priced.tds,
          priced.payout,
          terms === 'upfront' && config.simulatePayments ? 'paid' : 'unpaid',
          orderNote,
          now,
          terms === 'upfront' && config.simulatePayments ? now : null,
          priced.shipping,
          priced.shippingTax,
          priced.shipRateBp,
          hold,
          terms === 'upfront' && config.simulatePayments ? priced.total : 0,
          g.gstScheme || 'regular',
          priced.tcsBase,
          priced.shipHsn,
        );
      const orderId = Number(info.lastInsertRowid);
      if (terms === 'upfront' && config.simulatePayments) {
        // Demo mode: the simulated UPI payment is recorded like a real one, so statements and payments match.
        const pay = db
          .prepare("INSERT INTO payments (retailer_id, amount_paise, method, reference, received_on, note, created_by, created_at) VALUES (?, ?, 'upi', ?, ?, 'Demo payment', ?, ?)")
          .run(retailer.id, priced.total, `DEMO-UPI-${orderId}`, istDateInput(now), retailer.user_id, now);
        db.prepare('INSERT INTO payment_allocations (payment_id, order_id, amount_paise) VALUES (?, ?, ?)').run(Number(pay.lastInsertRowid), orderId, priced.total);
      }
      const ins = db.prepare(
        `INSERT INTO order_items (order_id, product_id, name, sku, hsn, gst_rate_bp, unit_paise, mrp_paise, qty, taxable_paise, tax_paise, uqc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const sold = db.prepare('UPDATE products SET sold_qty = sold_qty + ? WHERE id = ?');
      for (const it of priced.items) {
        ins.run(orderId, it.productId, it.name, it.sku, it.hsn, it.gstRateBp, it.unitPaise, it.mrpPaise, it.qty, it.taxable, it.tax, it.uqc);
        sold.run(it.qty, it.productId);
      }
      // The delivery address at the time of the order is what the invoice and courier use.
      db.prepare('UPDATE orders SET ship_address = ?, ship_city = ?, ship_pincode = ? WHERE id = ?').run(retailer.address, retailer.city, retailer.pincode, orderId);
      const del = db.prepare('DELETE FROM cart_items WHERE retailer_id = ? AND product_id = ?');
      for (const it of g.items) del.run(retailer.id, it.id);
      const awaitingPayment = terms === 'upfront' && !config.simulatePayments;
      if (!awaitingPayment && !hold) notify(
        db,
        brandUserId(db, g.brandId),
        `New ${g.isFirstOrder ? 'first ' : ''}order #${orderId} from ${retailer.shop_name}, ${retailer.city}: ${inr(priced.total)}${g.isDirect ? ` (Thokly Direct, ${commissionBp / 100}% commission)` : ''}`,
        `/brand/orders/${orderId}`,
      );
      audit(db, retailer.user_id, 'place', 'order', orderId, { terms, total: priced.total });
      orderIds.push(orderId);
    }
    return { ref, orderIds, total: grandTotal, leftInCart: cart.groups.length - ready.length, held: Boolean(hold) };
  });
}

function loadBrandOrder(db, brandId, orderId) {
  // Orders held for shop verification are invisible to brands until released.
  // ...and Pay-now orders stay invisible until the shop's payment is confirmed (the brand gets them once paid).
  const o = db.prepare("SELECT * FROM orders WHERE id = ? AND brand_id = ? AND kyc_hold = 0 AND NOT (terms = 'upfront' AND payment_status = 'unpaid')").get(Number(orderId) || 0, brandId);
  if (!o) throw notFound('Order');
  return o;
}

function loadRetailerOrder(db, retailerId, orderId) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ? AND retailer_id = ?').get(Number(orderId) || 0, retailerId);
  if (!o) throw notFound('Order');
  return o;
}

/** Never let a brand ship on credit to a shop whose verification was revoked. */
function assertShopInGoodStanding(db, o) {
  if (o.terms === 'upfront' && o.payment_status !== 'paid') throw new AppError('This order is awaiting payment from the shop. Please don’t ship it yet; we will notify you when it is paid.', 409);
  if (o.terms !== 'net60') return;
  const r = db.prepare('SELECT kyc_status FROM retailers WHERE id = ?').get(o.retailer_id);
  if (r?.kyc_status !== 'approved') throw new AppError('This shop’s Net 60 account is suspended. Do not ship; Thokly support will contact you.', 409);
}

function restoreStock(db, orderId) {
  const items = db.prepare('SELECT product_id, qty FROM order_items WHERE order_id = ?').all(orderId);
  const up = db.prepare('UPDATE products SET stock = stock + ?, sold_qty = MAX(0, sold_qty - ?) WHERE id = ?');
  for (const i of items) up.run(i.qty, i.qty, i.product_id);
}

export function acceptOrder(db, brand, userId, orderId) {
  return tx(db, () => {
    const o = loadBrandOrder(db, brand.id, orderId);
    if (o.status !== 'placed') throw new AppError(`Order #${o.id} is already ${o.status}.`);
    assertShopInGoodStanding(db, o);
    db.prepare("UPDATE orders SET status = 'accepted', accepted_at = ? WHERE id = ? AND status = 'placed'").run(nowIso(), o.id);
    notify(db, retailerUserId(db, o.retailer_id), `${brand.name} accepted order #${o.id}. Expected dispatch within ${brand.lead_time_days} days.`, `/orders/${o.id}`);
    audit(db, userId, 'accept', 'order', o.id);
  });
}

function closeUnshipped(db, o, newStatus, extra = {}) {
  restoreStock(db, o.id);
  // Money received (in full, or part of a Pay-now order) goes back to the shop.
  const paid = o.payment_status === 'paid' || o.allocated_paise - o.refunded_paise > 0;
  db.prepare(
    `UPDATE orders SET status = ?, payment_status = ?, payout_status = 'void', closed_at = ?, decline_reason = COALESCE(?, decline_reason)
     WHERE id = ?`,
  ).run(newStatus, paid ? 'refunded' : 'void', nowIso(), extra.reason ?? null, o.id);
  if (o.prepared_invoice_no) {
    // The reserved number will never be issued: the brand records it as cancelled and cancels any IRN for it.
    notify(
      db,
      brandUserId(db, o.brand_id),
      `Order #${o.id} was ${newStatus}, so invoice number ${o.prepared_invoice_no} will not be issued. Record it as cancelled in your invoice series, and if you generated an IRN for it, cancel the IRN on the IRP within 24 hours.`,
      `/brand/orders/${o.id}`,
    );
    audit(db, null, 'invoice_number_voided', 'order', o.id, { invoiceNo: o.prepared_invoice_no });
  }
  // Everything the shop paid goes back to it (ops send it from the refunds queue).
  return paid ? addRefund(db, o.id, Math.max(0, o.allocated_paise - o.refunded_paise), `Order ${newStatus} before dispatch`) : 0;
}

export function declineOrder(db, brand, userId, orderId, reasonInput) {
  const reason = clean(reasonInput, 300);
  if (reason.length < 5) throw new AppError('Tell the retailer why you are declining (at least a few words).');
  return tx(db, () => {
    const o = loadBrandOrder(db, brand.id, orderId);
    if (o.status !== 'placed' && o.status !== 'accepted') throw new AppError(`Order #${o.id} is ${o.status} and can no longer be declined.`);
    const refunded = closeUnshipped(db, o, 'declined', { reason });
    notify(
      db,
      retailerUserId(db, o.retailer_id),
      `${brand.name} declined order #${o.id}: "${reason}".${refunded ? ` ${inr(refunded)} will be refunded to you.` : ' Your credit has been released.'}`,
      `/orders/${o.id}`,
    );
    audit(db, userId, 'decline', 'order', o.id, { reason });
  });
}

/** Document type under GST: tax invoice, bill of supply (composition / all-exempt), or invoice-cum-bill of supply. */
export function documentType({ scheme, items, shippingTaxPaise, recipientRegistered }) {
  if (scheme === 'composition') return 'Bill of supply';
  const taxable = items.some((i) => i.gst_rate_bp > 0) || shippingTaxPaise > 0;
  const exempt = items.some((i) => i.gst_rate_bp === 0);
  if (!taxable) return 'Bill of supply';
  if (exempt && !recipientRegistered) return 'Invoice-cum-bill of supply';
  return 'Tax invoice';
}

/** Immutable snapshot of everything printed on the invoice, taken at dispatch. */
export function invoiceSnapshot(db, orderId) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  const b = db.prepare('SELECT * FROM brands WHERE id = ?').get(o.brand_id);
  const r = db.prepare('SELECT * FROM retailers WHERE id = ?').get(o.retailer_id);
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(orderId);
  // The scheme the order was priced under (frozen at checkout) decides the document, not today's profile.
  const scheme = o.gst_scheme || b.gst_scheme;
  return {
    version: 1,
    docType: documentType({ scheme, items, shippingTaxPaise: o.shipping_tax_paise, recipientRegistered: Boolean(r.gstin) }),
    supplier: { legalName: b.legal_name || b.name, tradeName: b.name, gstin: b.gstin, stateCode: b.state_code, address: b.pickup_address || b.city, pincode: b.pickup_pincode || '', scheme },
    recipient: { name: r.shop_name, gstin: r.gstin, udyam: r.udyam, address: o.ship_address || r.address, city: o.ship_city || r.city, pincode: o.ship_pincode || r.pincode, stateCode: o.ship_state_code },
  };
}

/** Promised dispatch date for an accepted order (end of IST day). */
export function dispatchBy(o, leadTimeDays) {
  return endOfIstDay(o.accepted_at || o.placed_at, leadTimeDays).toISOString();
}

export function cancelOrder(db, retailer, userId, orderId) {
  return tx(db, () => {
    const o = loadRetailerOrder(db, retailer.id, orderId);
    const lead = db.prepare('SELECT lead_time_days FROM brands WHERE id = ?').get(o.brand_id).lead_time_days;
    const lateAccepted = o.status === 'accepted' && clock.now().toISOString() > endOfIstDay(dispatchBy(o, lead), RULES.shopCancelGraceDays).toISOString();
    if (o.status !== 'placed' && !lateAccepted) {
      throw new AppError(
        o.status === 'accepted'
          ? `The brand accepted this order and has until ${fmtDate(dispatchBy(o, lead))} to dispatch it. You can cancel if it hasn't shipped ${RULES.shopCancelGraceDays} days after that.`
          : `Order #${o.id} is ${o.status} and can't be cancelled.`,
      );
    }
    const refunded = closeUnshipped(db, o, 'cancelled');
    if (brandSawOrder(o)) {
      const when = o.status === 'accepted' ? 'because it was not dispatched in time' : 'before acceptance';
      notify(db, brandUserId(db, o.brand_id), `${retailer.shop_name} cancelled order #${o.id} ${when}.`, `/brand/orders/${o.id}`);
    }
    audit(db, userId, 'cancel', 'order', o.id, { refunded });
    return { refunded };
  });
}

/** Brands see an order once it is released (shop verified) and, for Pay now, paid. */
function brandSawOrder(o) {
  return !o.kyc_hold && !(o.terms === 'upfront' && o.payment_status === 'unpaid');
}

/** Invoice number: unique per brand per financial year, max 16 chars (GST rule 46). */
export function nextInvoiceNo(db, brandId, when = clock.now()) {
  const fy = financialYear(when); // "26-27"
  const b = db.prepare('SELECT invoice_fy, invoice_seq FROM brands WHERE id = ?').get(brandId);
  const seq = b.invoice_fy === fy ? b.invoice_seq + 1 : 1;
  db.prepare('UPDATE brands SET invoice_fy = ?, invoice_seq = ? WHERE id = ?').run(fy, seq, brandId);
  // "T" + base-36 brand id is unique per brand and can never collide with another brand's code.
  const no = `T${Number(brandId).toString(36).toUpperCase()}/${fy.replace('-', '')}/${String(seq).padStart(5, '0')}`;
  if (no.length > 16) throw new AppError('Invoice series exhausted for this financial year. Contact support.', 500);
  return no;
}

/** Consignment value for the e-way bill rule (Rule 138): exempt goods and untaxed freight don't count. */
export function consignmentValue(o, items) {
  // Composition goods are taxable supplies (no GST on the bill of supply), so all of them count for the e-way bill.
  if ((o.gst_scheme || 'regular') === 'composition') return o.total_paise;
  const exempt = items.reduce((s, i) => s + (i.gst_rate_bp === 0 ? i.taxable_paise : 0), 0) + (o.shipping_rate_bp === 0 ? o.shipping_paise : 0);
  return o.total_paise - exempt;
}

/** E-invoicing (IRN) applies to tax invoices from regular-scheme brands that opted in, to GST-registered shops. */
export function needsIrn(db, o) {
  const b = db.prepare('SELECT einvoice, gst_scheme FROM brands WHERE id = ?').get(o.brand_id);
  if (!b?.einvoice) return false;
  const shop = db.prepare('SELECT gstin FROM retailers WHERE id = ?').get(o.retailer_id);
  if (!shop?.gstin) return false;
  const scheme = o.gst_scheme || b.gst_scheme;
  if (scheme !== 'regular') return false;
  const items = db.prepare('SELECT gst_rate_bp FROM order_items WHERE order_id = ?').all(o.id);
  return documentType({ scheme, items, shippingTaxPaise: o.shipping_tax_paise, recipientRegistered: true }) === 'Tax invoice';
}

/**
 * Allocate the invoice number and date before dispatch, so an e-invoicing brand can generate the IRN
 * for exactly the document that will be printed.
 */
export function prepareInvoice(db, brand, userId, orderId) {
  return tx(db, () => {
    const o = loadBrandOrder(db, brand.id, orderId);
    // Only for an accepted order, so a number (and its IRN) is not burnt on an order the shop can still cancel.
    if (o.status === 'placed') throw new AppError('Accept the order first, then get the invoice number.');
    if (o.status !== 'accepted') throw new AppError(`Order #${o.id} is ${o.status}.`);
    if (o.prepared_invoice_no) return { invoiceNo: o.prepared_invoice_no };
    assertShopInGoodStanding(db, o);
    assertInvoiceAddress(db, brand.id);
    const now = clock.now();
    const invoiceNo = nextInvoiceNo(db, brand.id, now);
    // Kept apart from invoice_no until dispatch: the invoice is issued (and shown to the shop) when goods leave.
    db.prepare('UPDATE orders SET prepared_invoice_no = ?, invoiced_at = ? WHERE id = ?').run(invoiceNo, now.toISOString(), o.id);
    audit(db, userId, 'prepare_invoice', 'order', o.id, { invoiceNo });
    return { invoiceNo };
  });
}

function assertInvoiceAddress(db, brandId) {
  const b = db.prepare('SELECT pickup_address, pickup_pincode FROM brands WHERE id = ?').get(brandId);
  if (!b?.pickup_address || !b?.pickup_pincode) {
    throw new AppError('Add your pickup / business address with PIN code in Settings first. It is printed on every tax invoice.');
  }
}

export function shipOrder(db, brand, userId, orderId, { courier, tracking, ewaybill = '', irn = '', irnAckNo = '', irnAckDate = '', irnQr = '' }) {
  const c = clean(courier, 60);
  const t = clean(tracking, 60).replace(/\s+/g, ' ');
  const ewb = String(ewaybill || '').replace(/\s+/g, '');
  if (c.length < 2) throw new AppError('Enter the courier name (e.g. Delhivery, DTDC, India Post).');
  // AWB / LR / transport receipt numbers: letters, digits, spaces, dashes and slashes.
  if (!/^[A-Za-z0-9][A-Za-z0-9 \/-]{3,39}$/.test(t)) throw new AppError('Enter the tracking / AWB / LR number (4–40 letters, digits, spaces, - or /).');
  return tx(db, () => {
    const o = loadBrandOrder(db, brand.id, orderId);
    if (o.status !== 'placed' && o.status !== 'accepted') throw new AppError(`Order #${o.id} is ${o.status}; it cannot be shipped now.`);
    assertShopInGoodStanding(db, o);
    assertInvoiceAddress(db, brand.id);
    const irnInfo = { irn: null, ackNo: null, ackDate: null, qr: null };
    if (needsIrn(db, o)) {
      // The IRN must belong to the printed document: number and date are allocated first (prepareInvoice).
      if (!o.prepared_invoice_no) throw new AppError('E-invoicing applies to this order. Click “Get invoice number”, generate the IRN for that number on the IRP, then dispatch.');
      // Pasting the whole IRP response fills in whatever the form fields leave blank.
      const paste = readIrpPaste(irnQr);
      if (paste?.incomplete) throw new AppError('That IRP response looks cut off or is not valid JSON. Paste just the SignedQRCode text instead (it starts with “eyJ”), and fill in the IRN, ack no. and ack date.');
      // Typed fields must agree with the pasted IRP response; a typo must not override what the IRP issued.
      for (const [typed, pasted, label] of [[irn, paste?.irn, 'IRN'], [irnAckNo, paste?.ackNo, 'ack no.'], [irnAckDate, paste?.ackDate, 'ack date']]) {
        const t = String(typed || '').trim().toLowerCase();
        if (t && pasted && t !== String(pasted).toLowerCase()) throw new AppError(`The ${label} you typed differs from the IRP response you pasted. Clear the field or correct it.`);
      }
      const irnV = String(irn || paste?.irn || '').trim().toLowerCase();
      const ackNo = String(irnAckNo || paste?.ackNo || '').trim();
      const ackDate = String(irnAckDate || paste?.ackDate || '').trim();
      if (!/^[0-9a-f]{64}$/.test(irnV)) throw new AppError(`Enter the 64-character IRN the IRP issued for invoice ${o.prepared_invoice_no}.`);
      if (!/^\d{6,20}$/.test(ackNo)) throw new AppError('Enter the IRP acknowledgement number.');
      if (!isRealDate(ackDate)) throw new AppError('Enter the IRP acknowledgement date.');
      if (ackDate < istDateInput(o.invoiced_at) || ackDate > istDateInput(clock.now())) throw new AppError(`The acknowledgement date must be between the invoice date (${istDateInput(o.invoiced_at)}) and today.`);
      if (db.prepare('SELECT 1 FROM orders WHERE (irn = ? OR irn_ack_no = ?) AND id != ?').get(irnV, ackNo, o.id)) throw new AppError('This IRN or acknowledgement number is already used on another invoice.');
      // Rule 48(4): the IRP's signed QR code is printed on the e-invoice, so it must be the one for this document.
      const claims = signedQrClaims(paste?.signedQr);
      if (!claims) throw new AppError('Paste the signed QR code from the IRP: the SignedQRCode text (it starts with “eyJ”) or the whole IRP response. It is printed on the e-invoice.');
      const parties = db.prepare('SELECT b.gstin AS seller, r.gstin AS buyer FROM brands b, retailers r WHERE b.id = ? AND r.id = ?').get(o.brand_id, o.retailer_id);
      const differs = [];
      if (String(claims.Irn || '').toLowerCase() !== irnV) differs.push('IRN');
      if (String(claims.DocNo || '').trim().toUpperCase() !== o.prepared_invoice_no.toUpperCase()) differs.push('invoice number');
      if (claims.SellerGstin && String(claims.SellerGstin).toUpperCase() !== parties.seller) differs.push('supplier GSTIN');
      if (claims.BuyerGstin && String(claims.BuyerGstin).toUpperCase() !== parties.buyer) differs.push('buyer GSTIN');
      if (claims.TotInvVal !== undefined) {
        const v = claimAmount(claims.TotInvVal);
        if (!Number.isFinite(v) || Math.abs(Math.round(v * 100) - o.total_paise) > 100) differs.push('invoice value');
      }
      if (claims.DocTyp !== undefined && String(claims.DocTyp).toUpperCase() !== 'INV') differs.push('document type');
      if (claims.DocDt !== undefined) {
        const [y, m, d] = istDateInput(o.invoiced_at).split('-');
        if (String(claims.DocDt).trim() !== `${d}/${m}/${y}`) differs.push('invoice date');
      }
      if (differs.length) throw new AppError(`That signed QR code is for a different document (${differs.join(', ')} do not match). Paste the QR code the IRP issued for invoice ${o.prepared_invoice_no}.`);
      Object.assign(irnInfo, { irn: irnV, ackNo, ackDate, qr: paste.signedQr });
    }
    const items = db.prepare('SELECT gst_rate_bp, taxable_paise FROM order_items WHERE order_id = ?').all(o.id);
    const consignment = consignmentValue(o, items);
    if (consignment > RULES.ewayBillThresholdPaise && !/^\d{12}$/.test(ewb)) {
      throw new AppError(`This consignment is worth ${inr(consignment)} (taxable goods). Enter the 12-digit e-way bill number before dispatch (required above ₹50,000).`);
    }
    const now = clock.now();
    const invoiceNo = o.prepared_invoice_no || nextInvoiceNo(db, brand.id, now);
    const dueAt = o.terms === 'net60' ? endOfIstDay(now, RULES.netTermsDays).toISOString() : null;
    db.prepare(
      `UPDATE orders SET status = 'shipped', accepted_at = COALESCE(accepted_at, ?), shipped_at = ?, courier = ?, tracking = ?, invoice_no = ?, invoiced_at = COALESCE(invoiced_at, ?), due_at = ?, ewaybill_no = ?,
         irn = ?, irn_ack_no = ?, irn_ack_date = ?, irn_qr = ?
       WHERE id = ?`,
    ).run(now.toISOString(), now.toISOString(), c, t, invoiceNo, now.toISOString(), dueAt, ewb || null, irnInfo.irn, irnInfo.ackNo, irnInfo.ackDate, irnInfo.qr, o.id);
    // Freeze the invoice: later edits to brand or shop details never change an issued tax document.
    db.prepare('UPDATE orders SET invoice_json = ? WHERE id = ?').run(JSON.stringify(invoiceSnapshot(db, o.id)), o.id);
    notify(
      db,
      retailerUserId(db, o.retailer_id),
      `Order #${o.id} from ${brand.name} has shipped via ${c} (${t}).${dueAt ? ` Payment of ${inr(o.total_paise)} is due on ${fmtDate(dueAt)}.` : ''}`,
      `/orders/${o.id}`,
    );
    audit(db, userId, 'ship', 'order', o.id, { invoiceNo });
    return { invoiceNo };
  });
}

/**
 * Mark delivered. by: 'retailer' (shop confirms) | 'system' (auto after N days / courier webhook).
 * Brands cannot self-confirm delivery: it would release their payout and start the return window.
 */
export function markDelivered(db, { by, ownerId, userId = null }, orderId) {
  if (by !== 'retailer' && by !== 'system' && by !== 'admin') throw new AppError('Delivery is confirmed by the shop, or automatically after dispatch.', 403);
  return tx(db, () => {
    const o = by === 'retailer' ? loadRetailerOrder(db, ownerId, orderId) : db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId) || 0);
    if (!o) throw notFound('Order');
    if (o.status !== 'shipped') throw new AppError(`Order #${o.id} is ${o.status}, not in transit.`);
    db.prepare("UPDATE orders SET status = 'delivered', delivered_at = ?, delivered_by = ?, payout_status = 'eligible' WHERE id = ? AND status = 'shipped'").run(nowIso(), by, o.id);
    notify(db, brandUserId(db, o.brand_id), `Order #${o.id} was delivered. Your payout of ${inr(o.payout_paise)} is now scheduled.`, `/brand/payouts`);
    if (by !== 'retailer') notify(db, retailerUserId(db, o.retailer_id), `Order #${o.id} is marked delivered.`, `/orders/${o.id}`);
    audit(db, userId, 'deliver', 'order', o.id, { by });
  });
}

/**
 * Record payment of a Net-60 invoice: UPI by the shop (now), or NEFT recorded by ops with the
 * actual received date and the amount they saw (rejects if the amount due changed meanwhile).
 */
export function recordPayment(db, orderId, { retailerId = null, userId = null, method = 'upi', reference = null, expectedAmount = null, paidOn = null } = {}) {
  return tx(db, () => {
    const o = retailerId ? loadRetailerOrder(db, retailerId, orderId) : db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId) || 0);
    if (!o) throw notFound('Order');
    if (o.payment_status !== 'unpaid') throw new AppError(`Order #${o.id} is already ${o.payment_status}.`);
    if (o.terms === 'upfront') {
      if (o.status !== 'placed' && o.status !== 'accepted') throw new AppError(`Order #${o.id} is ${o.status}; it cannot be paid now.`);
    } else if (o.status !== 'shipped' && o.status !== 'delivered') {
      throw new AppError('You can pay once the order has shipped and the invoice is issued.');
    }
    const amount = o.total_paise - o.credited_paise - o.allocated_paise;
    if (expectedAmount !== null && expectedAmount !== undefined && Number(expectedAmount) !== amount) {
      throw new AppError(`The amount due on order #${o.id} is now ${inr(amount)} (a credit note may have been applied). Check and record again.`);
    }
    if (reference) assertNewReference(db, o.retailer_id, clean(reference, 60));
    if (o.checkout_ref && db.prepare("SELECT 1 FROM payment_claims WHERE retailer_id = ? AND checkout_ref = ? AND status = 'pending'").get(o.retailer_id, o.checkout_ref)) {
      throw new AppError(`The shop reported one payment for several orders of this checkout, including #${o.id}. Confirm or reject it under Money → Payments reported.`);
    }
    const now = clock.now();
    let paidAt = now;
    if (paidOn) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(paidOn))) throw new AppError('Enter the date the money was received.');
      paidAt = new Date(`${paidOn}T12:00:00+05:30`);
      if (Number.isNaN(paidAt.getTime()) || istDayIndex(paidAt) > istDayIndex(now)) throw new AppError('The received date cannot be in the future.');
      if (istDayIndex(paidAt) < istDayIndex(o.shipped_at || o.placed_at)) throw new AppError('The received date is before the order was placed or shipped.');
    }
    const paidIso = paidAt.toISOString();
    db.prepare("UPDATE orders SET payment_status = 'paid', paid_at = ?, allocated_paise = allocated_paise + ? WHERE id = ? AND payment_status = 'unpaid'").run(paidIso, amount, o.id);
    // A Pay-now order reaches the brand only now, so its 48-hour acceptance clock starts now.
    if (o.terms === 'upfront') db.prepare('UPDATE orders SET released_at = ? WHERE id = ?').run(now.toISOString(), o.id);
    let paymentId = null;
    if (amount > 0) {
      const pay = db
        .prepare('INSERT INTO payments (retailer_id, amount_paise, method, reference, received_on, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(o.retailer_id, amount, ['upi', 'neft', 'imps', 'cheque', 'cash'].includes(method) ? method : 'other', reference ? clean(reference, 60) : null, istDateInput(paidAt), userId, nowIso());
      paymentId = Number(pay.lastInsertRowid);
      db.prepare('INSERT INTO payment_allocations (payment_id, order_id, amount_paise) VALUES (?, ?, ?)').run(paymentId, o.id, amount);
      // A pending "I've paid" report for this order is now settled; it must not be confirmed again later.
      db.prepare("UPDATE payment_claims SET status = 'confirmed', decided_by = ?, decided_at = ?, decision_note = 'Recorded directly', payment_id = ? WHERE order_id = ? AND status = 'pending'").run(userId, nowIso(), paymentId, o.id);
    }
    const onTime = o.terms === 'net60' && Boolean(o.due_at && paidIso <= o.due_at);
    if (o.terms === 'upfront') {
      const r0 = db.prepare('SELECT shop_name, city FROM retailers WHERE id = ?').get(o.retailer_id);
      notify(db, brandUserId(db, o.brand_id), `New paid order #${o.id} from ${r0.shop_name}, ${r0.city}: ${inr(o.total_paise)}. Please accept within ${RULES.acceptWithinHours} hours.`, `/brand/orders/${o.id}`);
    }
    const r = db.prepare('SELECT * FROM retailers WHERE id = ?').get(o.retailer_id);
    let newLimit = null;
    if (onTime && !hasOverdue(db, r.id, now) && qualifiesForBump(r, amount, now)) {
      newLimit = grantBump(db, r, { paymentId, basis: [{ orderId: o.id, take: amount, before: o.allocated_paise }], now });
    }
    notify(
      db,
      r.user_id,
      `Payment of ${inr(amount)} for order #${o.id} received. Thank you!${newLimit ? ` Your Net 60 limit is now ${inr(newLimit)}.` : ''}`,
      `/orders/${o.id}`,
    );
    audit(db, userId, 'payment', 'order', o.id, { amount, method, reference: reference ? clean(reference, 60) : null, onTime, paidAt: paidIso });
    return { amount, onTime, newLimit };
  });
}

/** The other Pay-now orders of the same checkout still waiting for payment (one transfer can pay them all). */
export function checkoutSiblings(db, o) {
  if (!o?.checkout_ref || o.terms !== 'upfront') return [];
  return db
    .prepare(
      `SELECT o.id, o.total_paise - o.credited_paise - o.allocated_paise AS due, b.name AS brand_name FROM orders o JOIN brands b ON b.id = o.brand_id
       WHERE o.checkout_ref = ? AND o.retailer_id = ? AND o.id != ? AND o.terms = 'upfront' AND o.status = 'placed' AND o.payment_status = 'unpaid'
       ORDER BY o.id`,
    )
    .all(o.checkout_ref, o.retailer_id, o.id);
}

/** A received date for money on Pay-now orders: a real IST date, not in the future, not before the order. */
function upfrontReceivedAt(paidOn, placedAt) {
  const now = clock.now();
  if (!paidOn) return now;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(paidOn))) throw new AppError('Enter the date the money was received.');
  const d = new Date(`${paidOn}T12:00:00+05:30`);
  if (Number.isNaN(d.getTime()) || istDayIndex(d) > istDayIndex(now)) throw new AppError('The received date cannot be in the future.');
  if (istDayIndex(d) < istDayIndex(placedAt)) throw new AppError('The received date is before the order was placed.');
  return d;
}

/** A paid Pay-now order goes to its brand (its 48-hour acceptance clock starts now). */
function releasePaidUpfront(db, o, paidAt, paymentId, userId) {
  const now = nowIso();
  db.prepare("UPDATE orders SET payment_status = 'paid', paid_at = ?, released_at = ? WHERE id = ? AND payment_status = 'unpaid'").run(paidAt.toISOString(), now, o.id);
  db.prepare("UPDATE payment_claims SET status = 'confirmed', decided_by = ?, decided_at = ?, decision_note = 'Recorded directly', payment_id = ? WHERE order_id = ? AND status = 'pending'").run(userId, now, paymentId, o.id);
  const r0 = db.prepare('SELECT shop_name, city FROM retailers WHERE id = ?').get(o.retailer_id);
  notify(db, brandUserId(db, o.brand_id), `New paid order #${o.id} from ${r0.shop_name}, ${r0.city}: ${inr(o.total_paise)}. Please accept within ${RULES.acceptWithinHours} hours.`, `/brand/orders/${o.id}`);
}

/**
 * One bank transfer for several Pay-now orders of one checkout, recorded once: one payment, an allocation per order.
 * The reported order is paid first, then the others, each only if the money covers it in full. Money left over is
 * recorded on the last paid order and queued as a refund; if it pays no order in full, it is a part payment.
 */
export function recordCheckoutPayment(db, retailerId, checkoutRef, { amount, firstOrderId = null, userId = null, method = 'upi', reference = null, paidOn = null }) {
  return tx(db, () => {
    const all = db
      .prepare("SELECT * FROM orders WHERE checkout_ref = ? AND retailer_id = ? AND terms = 'upfront' AND status = 'placed' AND payment_status = 'unpaid' ORDER BY id")
      .all(checkoutRef, retailerId);
    if (!all.length) throw new AppError('No order from this checkout is waiting for payment any more (paid, cancelled or declined). Reject the report with a note, and refund the money if it arrived.');
    if (!(Number.isSafeInteger(amount) && amount > 0)) throw new AppError('Enter the amount received.');
    const ref = reference ? clean(reference, 60) : null;
    if (ref) assertNewReference(db, retailerId, ref);
    const orders = [...all.filter((o) => o.id === Number(firstOrderId)), ...all.filter((o) => o.id !== Number(firstOrderId))];
    const paidAt = upfrontReceivedAt(paidOn, orders[0].placed_at);
    const dueOf = (o) => o.total_paise - o.credited_paise - o.allocated_paise;
    const exact = orders.reduce((s, o) => s + dueOf(o), 0) === amount;
    const pick = [];
    let left = amount;
    for (const o of orders) {
      if (exact || dueOf(o) <= left) {
        pick.push(o);
        left -= dueOf(o);
      }
    }
    if (!pick.length) return { ...recordUpfrontPart(db, orders[0].id, { amount, userId, method, reference: ref, paidOn }), paid: [] };
    const pay = db
      .prepare('INSERT INTO payments (retailer_id, amount_paise, method, reference, received_on, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(retailerId, amount, ['upi', 'neft', 'imps', 'cheque', 'cash'].includes(method) ? method : 'other', ref, istDateInput(paidAt), userId, nowIso());
    const paymentId = Number(pay.lastInsertRowid);
    const alloc = db.prepare('INSERT INTO payment_allocations (payment_id, order_id, amount_paise) VALUES (?, ?, ?)');
    pick.forEach((o, i) => {
      const take = dueOf(o) + (i === pick.length - 1 ? left : 0);
      alloc.run(paymentId, o.id, take);
      db.prepare('UPDATE orders SET allocated_paise = allocated_paise + ? WHERE id = ?').run(take, o.id);
      releasePaidUpfront(db, o, paidAt, paymentId, userId);
    });
    const last = pick[pick.length - 1];
    if (left > 0) addRefund(db, last.id, left, `Paid ${inr(amount)} for order${pick.length === 1 ? '' : 's'} #${pick.map((o) => o.id).join(', #')}, which needed ${inr(amount - left)}`);
    const unpaid = orders.filter((o) => !pick.includes(o));
    const shopUser = db.prepare('SELECT user_id FROM retailers WHERE id = ?').get(retailerId).user_id;
    notify(
      db,
      shopUser,
      `Payment of ${inr(amount)} received for order${pick.length === 1 ? '' : 's'} #${pick.map((o) => o.id).join(', #')}. Thank you!${left > 0 ? ` The extra ${inr(left)} will be refunded to you.` : ''}${unpaid.length ? ` Still waiting for payment: order${unpaid.length === 1 ? '' : 's'} #${unpaid.map((o) => o.id).join(', #')}.` : ''}`,
      `/orders/${pick[0].id}`,
    );
    audit(db, userId, 'payment', 'checkout', pick[0].id, { checkoutRef, amount, orders: pick.map((o) => o.id), refunded: left, reference: ref, paidAt: paidAt.toISOString() });
    return { paymentId, amount, paid: pick.map((o) => o.id), refunded: left, unpaid: unpaid.map((o) => o.id) };
  });
}

/** Part of a Pay-now order's amount arrived: record it; the order goes to the brand once the rest is paid. */
export function recordUpfrontPart(db, orderId, { amount, userId = null, method = 'upi', reference = null, paidOn = null }) {
  return tx(db, () => {
    const o = db.prepare("SELECT * FROM orders WHERE id = ? AND terms = 'upfront' AND status = 'placed' AND payment_status = 'unpaid'").get(Number(orderId) || 0);
    if (!o) throw new AppError(`Order #${Number(orderId)} is not waiting for payment.`);
    const due = o.total_paise - o.credited_paise - o.allocated_paise;
    if (!(Number.isSafeInteger(amount) && amount > 0 && amount < due)) throw new AppError(`A part payment must be less than the ${inr(due)} still due on order #${o.id}.`);
    const ref = reference ? clean(reference, 60) : null;
    if (ref) assertNewReference(db, o.retailer_id, ref);
    const paidAt = upfrontReceivedAt(paidOn, o.placed_at);
    const pay = db
      .prepare('INSERT INTO payments (retailer_id, amount_paise, method, reference, received_on, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(o.retailer_id, amount, ['upi', 'neft', 'imps', 'cheque', 'cash'].includes(method) ? method : 'other', ref, istDateInput(paidAt), 'Part payment', userId, nowIso());
    const paymentId = Number(pay.lastInsertRowid);
    db.prepare('INSERT INTO payment_allocations (payment_id, order_id, amount_paise) VALUES (?, ?, ?)').run(paymentId, o.id, amount);
    db.prepare('UPDATE orders SET allocated_paise = allocated_paise + ? WHERE id = ?').run(amount, o.id);
    notify(
      db,
      retailerUserId(db, o.retailer_id),
      `We received ${inr(amount)} for order #${o.id}. ${inr(due - amount)} is still to pay (reference TK${o.id}) before the brand gets the order. If the rest doesn't arrive, what you paid is refunded.`,
      `/orders/${o.id}`,
    );
    audit(db, userId, 'payment_part', 'order', o.id, { amount, due, reference: ref, paidAt: paidAt.toISOString() });
    return { paymentId, amount, remaining: due - amount };
  });
}

/** True when the shop still has an issued Net 60 invoice past its due date (pending returns excepted). */
export function hasOverdue(db, retailerId, now = clock.now()) {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM orders o WHERE o.retailer_id = ? AND o.terms = 'net60' AND o.payment_status = 'unpaid' AND o.status IN ('shipped','delivered')
           AND o.due_at < ? AND o.total_paise - o.credited_paise - o.allocated_paise > 0
           AND NOT EXISTS (SELECT 1 FROM returns rt WHERE rt.order_id = o.id AND rt.status = 'requested') LIMIT 1`,
      )
      .get(retailerId, now.toISOString()),
  );
}

/** Credit grows only for meaningful on-time payments, at most once per cooldown period. */
export function qualifiesForBump(retailer, amountPaise, now = clock.now()) {
  if (retailer.kyc_status !== 'approved') return false;
  if (amountPaise < bumpThreshold(retailer.credit_limit_paise)) return false;
  if (retailer.credit_bumped_at && istDayIndex(now) - istDayIndex(retailer.credit_bumped_at) < RULES.creditBumpCooldownDays) return false;
  return true;
}

/** Ops cancels an unshipped order (e.g. on a shop's request or a brand's phone call). */
export function adminCancelOrder(db, adminId, orderId, reasonInput) {
  const reason = clean(reasonInput, 300);
  if (reason.length < 5) throw new AppError('Give a short reason (shared with the shop and the brand).');
  return tx(db, () => {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId) || 0);
    if (!o) throw notFound('Order');
    if (o.status !== 'placed' && o.status !== 'accepted') throw new AppError(`Order #${o.id} is ${o.status}; only unshipped orders can be cancelled.`);
    const refunded = closeUnshipped(db, o, 'cancelled', { reason });
    notify(db, retailerUserId(db, o.retailer_id), `Order #${o.id} was cancelled by Thokly: ${reason}.${refunded ? ` ${inr(refunded)} will be refunded.` : ''}`, `/orders/${o.id}`);
    if (brandSawOrder(o)) notify(db, brandUserId(db, o.brand_id), `Order #${o.id} was cancelled by Thokly: ${reason}. Please don't ship it.`, `/brand/orders/${o.id}`);
    audit(db, adminId, 'admin_cancel', 'order', o.id, { reason });
  });
}

/** Release a verified shop's held orders to their brands (the acceptance clock starts now). */
/**
 * After KYC approval, send held Net 60 orders to their brands, oldest first, as far as the approved limit goes
 * (counting other open Net 60 dues). Orders that do not fit are cancelled with a note to pay now or order less.
 */
export function releaseHeldOrders(db, retailerId) {
  return tx(db, () => {
    const held = db.prepare("SELECT * FROM orders WHERE retailer_id = ? AND kyc_hold = 1 AND status = 'placed' ORDER BY placed_at, id").all(retailerId);
    const now = nowIso();
    const r = db.prepare('SELECT shop_name, city, user_id, credit_limit_paise FROM retailers WHERE id = ?').get(retailerId);
    let used = db
      .prepare("SELECT COALESCE(SUM(total_paise - credited_paise - allocated_paise), 0) AS v FROM orders WHERE retailer_id = ? AND terms = 'net60' AND payment_status = 'unpaid' AND status NOT IN ('declined','cancelled') AND kyc_hold = 0")
      .get(retailerId).v;
    let released = 0;
    for (const o of held) {
      const due = o.total_paise - o.credited_paise - o.allocated_paise;
      if (!config.net60) {
        closeUnshipped(db, o, 'cancelled', { reason: 'Net 60 is not available yet' });
        notify(db, r.user_id, `Your shop is verified. Order #${o.id} (${inr(o.total_paise)}) was placed on Net 60, which is not available yet, so it was cancelled. Tap "Reorder these items" on the order page and pay now by UPI.`, `/orders/${o.id}`);
        audit(db, null, 'cancel_net60_off', 'order', o.id);
        continue;
      }
      if (used + due > r.credit_limit_paise) {
        closeUnshipped(db, o, 'cancelled', { reason: 'above the approved Net 60 limit' });
        notify(db, r.user_id, `Your shop is verified, but order #${o.id} (${inr(o.total_paise)}) is above your Net 60 limit of ${inr(r.credit_limit_paise)}, so it was cancelled. Reorder it with Pay now, or order a smaller amount on Net 60.`, `/orders/${o.id}`);
        audit(db, null, 'cancel_over_limit', 'order', o.id, { limit: r.credit_limit_paise });
        continue;
      }
      used += due;
      released++;
      db.prepare('UPDATE orders SET kyc_hold = 0, released_at = ? WHERE id = ?').run(now, o.id);
      notify(db, brandUserId(db, o.brand_id), `New order #${o.id} from ${r.shop_name}, ${r.city}: ${inr(o.total_paise)}. Please accept within ${RULES.acceptWithinHours} hours.`, `/brand/orders/${o.id}`);
      audit(db, null, 'release_hold', 'order', o.id);
    }
    return released;
  });
}

/** Cancel held orders whose shop was not verified in time. */
export function cancelStaleHolds(db, now = clock.now()) {
  const cutoff = new Date(now.getTime() - RULES.kycHoldHours * 3600_000).toISOString();
  const stale = db.prepare("SELECT id FROM orders WHERE kyc_hold = 1 AND status = 'placed' AND placed_at <= ?").all(cutoff);
  let n = 0;
  for (const { id } of stale) {
    tx(db, () => {
      // Re-read inside the transaction: another job run or an approval may have got here first.
      const o = db.prepare("SELECT * FROM orders WHERE id = ? AND kyc_hold = 1 AND status = 'placed'").get(id);
      if (!o) return;
      n += 1;
      closeUnshipped(db, o, 'cancelled', { reason: 'shop verification did not complete in time' });
      notify(db, retailerUserId(db, o.retailer_id), `Order #${o.id} was cancelled because your shop verification is still pending. You can place it again with Pay now.`, `/orders/${o.id}`);
      audit(db, null, 'cancel_hold', 'order', o.id);
    });
  }
  return n;
}

/** System cancel of an order the brand never accepted in time. */
export function cancelUnaccepted(db, orderId) {
  return tx(db, () => {
    const o = db.prepare("SELECT * FROM orders WHERE id = ? AND status = 'placed'").get(orderId);
    if (!o) return false;
    const refunded = closeUnshipped(db, o, 'cancelled', { reason: `the brand did not accept it within ${RULES.acceptWithinHours} hours` });
    notify(
      db,
      retailerUserId(db, o.retailer_id),
      `Order #${o.id} was cancelled because the brand didn't accept it within ${RULES.acceptWithinHours} hours.${refunded ? ` ${inr(refunded)} will be refunded.` : ' Your credit has been released.'}`,
      `/orders/${o.id}`,
    );
    notify(db, brandUserId(db, o.brand_id), `Order #${o.id} was auto-cancelled: not accepted within ${RULES.acceptWithinHours} hours.`, `/brand/orders/${o.id}`);
    audit(db, null, 'cancel_unaccepted', 'order', o.id);
    return true;
  });
}

/** System cancel of a Pay-now order whose payment never arrived. */
export function cancelUnpaidUpfront(db, orderId) {
  return tx(db, () => {
    const o = db.prepare("SELECT * FROM orders WHERE id = ? AND terms = 'upfront' AND payment_status = 'unpaid' AND status = 'placed'").get(orderId);
    if (!o) return false;
    closeUnshipped(db, o, 'cancelled', { reason: 'payment not received within 48 hours' });
    notify(db, retailerUserId(db, o.retailer_id), `Order #${o.id} was cancelled because payment was not received within 48 hours. Tap "Reorder these items" on the order page to place it again.`, `/orders/${o.id}`);
    audit(db, null, 'cancel_unpaid', 'order', o.id);
    return true;
  });
}

/** Cancel every unshipped Net-60 order of a shop (used when its verification is revoked). */
export function voidUnshippedNet60(db, retailerId, userId, reason) {
  return tx(db, () => {
    const open = db.prepare("SELECT * FROM orders WHERE retailer_id = ? AND terms = 'net60' AND status IN ('placed','accepted')").all(retailerId);
    for (const o of open) {
      closeUnshipped(db, o, 'cancelled', { reason });
      if (brandSawOrder(o)) notify(db, brandUserId(db, o.brand_id), `Order #${o.id} was cancelled by Thokly: ${reason}. Please do not ship it. Stock has been restored.`, `/brand/orders/${o.id}`);
      audit(db, userId, 'void', 'order', o.id, { reason });
    }
    return open.length;
  });
}

/** Add the items of a past order back to the cart (adjusted to current pack size and stock). */
export function reorder(db, retailer, orderId) {
  const o = loadRetailerOrder(db, retailer.id, orderId);
  const items = db.prepare('SELECT product_id, name, qty FROM order_items WHERE order_id = ?').all(o.id);
  const added = [];
  const skipped = [];
  for (const it of items) {
    const p = db.prepare('SELECT case_pack, stock, active FROM products WHERE id = ?').get(it.product_id);
    if (!p || !p.active) {
      skipped.push(`${it.name} (no longer sold)`);
      continue;
    }
    const inCart = db.prepare('SELECT qty FROM cart_items WHERE retailer_id = ? AND product_id = ?').get(retailer.id, it.product_id)?.qty || 0;
    const room = p.stock - inCart;
    let qty = Math.ceil(it.qty / p.case_pack) * p.case_pack;
    if (qty > room) qty = Math.floor(room / p.case_pack) * p.case_pack;
    if (qty <= 0) {
      skipped.push(`${it.name} (out of stock)`);
      continue;
    }
    try {
      addToCart(db, retailer.id, it.product_id, qty);
      added.push(it.name);
    } catch (e) {
      skipped.push(`${it.name} (${e.message})`);
    }
  }
  return { added, skipped };
}

// ---------- queries ----------

export function listRetailerOrders(db, retailerId, { limit = 100, offset = 0 } = {}) {
  return db
    .prepare(
      `SELECT o.*, b.name AS brand_name, b.slug AS brand_slug,
              (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS line_count,
              EXISTS (SELECT 1 FROM refunds f WHERE f.order_id = o.id AND f.status = 'due') AS refund_due
       FROM orders o JOIN brands b ON b.id = o.brand_id WHERE o.retailer_id = ? ORDER BY o.id DESC LIMIT ? OFFSET ?`,
    )
    .all(retailerId, limit, offset);
}

export function getRetailerOrder(db, retailerId, orderId) {
  const o = loadRetailerOrder(db, retailerId, orderId);
  return hydrate(db, o);
}

export function listBrandOrders(db, brandId, status = '', { limit = 50, offset = 0 } = {}) {
  const valid = ['placed', 'accepted', 'shipped', 'delivered', 'declined', 'cancelled'];
  const filter = valid.includes(status) ? 'AND o.status = ?' : '';
  const args = valid.includes(status) ? [brandId, status] : [brandId];
  return db
    .prepare(
      `SELECT o.*, r.shop_name, r.city, (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS line_count
       FROM orders o JOIN retailers r ON r.id = o.retailer_id WHERE o.brand_id = ? AND o.kyc_hold = 0 AND NOT (o.terms = 'upfront' AND o.payment_status = 'unpaid') ${filter} ORDER BY
         CASE o.status WHEN 'placed' THEN 0 WHEN 'accepted' THEN 1 ELSE 2 END, o.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset);
}

export function getBrandOrder(db, brandId, orderId) {
  return hydrate(db, loadBrandOrder(db, brandId, orderId));
}

export function getOrderAny(db, orderId) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId) || 0);
  if (!o) throw notFound('Order');
  return hydrate(db, o);
}

function hydrate(db, o) {
  o.items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(o.id);
  o.brand = db
    .prepare(
      `SELECT b.id, b.name, b.slug, b.gstin, b.state_code, b.city, b.lead_time_days, b.user_id, b.pickup_address, b.pickup_pincode, u.name AS owner, u.phone
       FROM brands b JOIN users u ON u.id = b.user_id WHERE b.id = ?`,
    )
    .get(o.brand_id);
  o.retailer = db
    .prepare(
      `SELECT r.id, r.shop_name, r.gstin, r.udyam, r.state_code, r.city, r.pincode, r.address, r.user_id, r.kyc_status, u.name AS owner, u.phone
       FROM retailers r JOIN users u ON u.id = r.user_id WHERE r.id = ?`,
    )
    .get(o.retailer_id);
  o.ret = db.prepare('SELECT * FROM returns WHERE order_id = ?').get(o.id) || null;
  o.isFirstLive = isFirstLiveOrder(db, o);
  o.issue = db.prepare('SELECT * FROM order_issues WHERE order_id = ?').get(o.id) || null;
  o.snapshot = o.invoice_json ? JSON.parse(o.invoice_json) : null;
  o.amountDue = o.payment_status === 'unpaid' ? o.total_paise - o.credited_paise - o.allocated_paise : 0;
  o.consignmentValue = consignmentValue(o, o.items);
  o.needsEwayBill = o.consignmentValue > RULES.ewayBillThresholdPaise;
  o.needsIrn = needsIrn(db, o);
  o.refunds = orderRefunds(db, o.id);
  o.refund_due = o.refunds.some((f) => f.status === 'due');
  o.refundDue = o.refunds.filter((f) => f.status === 'due').reduce((s, f) => s + f.amount_paise, 0);
  // The brand's share of a credit charged to it: never more than the payout it was due (issues.js chargeSplit).
  o.chargeback =
    o.issue && o.issue.status === 'credited' && o.issue.charged_to === 'brand'
      ? Math.min(o.issue.credited_paise ?? o.issue.amount_paise, Math.max(0, o.total_paise - o.commission_paise - o.commission_gst_paise - o.tcs_paise - o.tds_paise))
      : 0;
  return o;
}

/** True when no earlier, still-live order exists between this shop and brand (decided now, not at checkout). */
export function isFirstLiveOrder(db, o) {
  return !db
    .prepare(`SELECT 1 FROM orders WHERE retailer_id = ? AND brand_id = ? AND id < ? AND status NOT IN ('declined','cancelled')`)
    .get(o.retailer_id, o.brand_id, o.id);
}

export function orderLive(sqlAlias = '') {
  return sqlAlias ? `${sqlAlias}.${LIVE}` : LIVE;
}

/**
 * Part-fulfilment: before the invoice number is reserved, a brand that cannot send everything lowers quantities
 * instead of declining. The order is re-priced (tax, commission, TCS/TDS, payout; freight unchanged), stock goes
 * back, and money already paid beyond the new total is refunded. At least one unit must remain.
 */
export function adjustOrder(db, brand, userId, orderId, form, { reason: reasonInput } = {}) {
  const reason = clean(reasonInput ?? form.reason, 300);
  if (reason.length < 5) throw new AppError('Tell the shop briefly why (for example: only 6 left in stock).');
  return tx(db, () => {
    const o = loadBrandOrder(db, brand.id, orderId);
    if (o.status !== 'placed' && o.status !== 'accepted') throw new AppError(`Order #${o.id} is ${o.status}; quantities can no longer change.`);
    if (o.prepared_invoice_no) throw new AppError('The invoice number is already reserved for this order. Ship it as invoiced, or decline it.');
    // A Pay-now order is the brand's to change only once its payment is confirmed; until then the shop may be paying
    // the original amount (or have reported it), and that money must keep somewhere to go.
    if (o.terms === 'upfront' && o.payment_status !== 'paid') throw new AppError(`Order #${o.id} is awaiting the shop's payment. You can change quantities once it is paid.`);
    if (db.prepare("SELECT 1 FROM payment_claims WHERE order_id = ? AND status = 'pending'").get(o.id)) throw new AppError('The shop has reported a payment for this order that is being checked. Try again once it is confirmed.');
    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(o.id);
    const wanted = items.map((it) => {
      const raw = String(form[`qty_${it.id}`] ?? it.qty).trim();
      const q = /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(q) || q < 0 || q > it.qty) throw new AppError(`Quantity for ${it.name} must be between 0 and ${it.qty}.`);
      return { it, q };
    });
    if (!wanted.some((w) => w.q > 0)) throw new AppError('Keep at least one item, or decline the order.');
    if (wanted.every((w) => w.q === w.it.qty)) throw new AppError('Nothing changed.');
    const kept = wanted.filter((w) => w.q > 0);
    const priced = priceOrder(
      kept.map(({ it, q }) => ({ productId: it.product_id, name: it.name, sku: it.sku, hsn: it.hsn, uqc: it.uqc, gstRateBp: it.gst_rate_bp, unitPaise: it.unit_paise, mrpPaise: it.mrp_paise, qty: q })),
      { interState: Boolean(o.inter_state), commissionBp: o.commission_bp, shippingPaise: o.shipping_paise || 0, scheme: o.gst_scheme || 'regular' },
    );
    for (const { it, q } of wanted) {
      const back = it.qty - q;
      if (back) db.prepare('UPDATE products SET stock = stock + ?, sold_qty = MAX(0, sold_qty - ?) WHERE id = ?').run(back, back, it.product_id);
      if (q === 0) db.prepare('DELETE FROM order_items WHERE id = ?').run(it.id);
    }
    priced.items.forEach((p, i) => {
      db.prepare('UPDATE order_items SET qty = ?, taxable_paise = ?, tax_paise = ? WHERE id = ?').run(p.qty, p.taxable, p.tax, kept[i].it.id);
    });
    db.prepare(
      `UPDATE orders SET subtotal_paise = ?, cgst_paise = ?, sgst_paise = ?, igst_paise = ?, total_paise = ?, commission_paise = ?, commission_gst_paise = ?,
         tcs_paise = ?, tds_paise = ?, payout_paise = ?, shipping_tax_paise = ?, shipping_rate_bp = ?, shipping_hsn = ?, tcs_base_paise = ? WHERE id = ?`,
    ).run(priced.subtotal, priced.cgst, priced.sgst, priced.igst, priced.total, priced.commission, priced.commissionGst, priced.tcs, priced.tds, priced.payout, priced.shippingTax, priced.shipRateBp, priced.shipHsn, priced.tcsBase, o.id);
    // Paid more than the new total (Pay now): the difference goes back to the shop.
    const refund = Math.max(0, o.allocated_paise - o.refunded_paise - priced.total);
    if (refund) addRefund(db, o.id, refund, `Order #${o.id} part-fulfilled by the brand`);
    const lines = wanted.filter((w) => w.q !== w.it.qty).map((w) => `${w.it.name}: ${w.q} of ${w.it.qty}`).join(', ');
    db.prepare('UPDATE orders SET adjust_note = ? WHERE id = ?').run(`${lines} — “${reason}”`, o.id);
    notify(db, retailerUserId(db, o.retailer_id), `${brand.name} can send only part of order #${o.id} (${lines}): "${reason}". New total ${inr(priced.total)}${refund ? `; ${inr(refund)} will be refunded to you` : ''}. If you no longer want it, ${o.status === 'accepted' ? 'message Thokly support from the order page and we will cancel it' : 'cancel it from the order page'}.`, `/orders/${o.id}`);
    audit(db, userId, 'part_fulfil', 'order', o.id, { from: o.total_paise, to: priced.total, lines, refund });
    return { total: priced.total, refund };
  });
}
