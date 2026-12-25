import { RULES } from '../config.js';
import { nowIso } from '../lib/dates.js';
import { priceOrder, shippingFor } from '../lib/money.js';
import { AppError } from './errors.js';
import { wholeNumber } from './accounts.js';

function loadSellable(db, productId) {
  const p = db
    .prepare(`SELECT p.*, b.status AS brand_status, b.name AS brand_name FROM products p JOIN brands b ON b.id = p.brand_id WHERE p.id = ?`)
    .get(Number(productId) || 0);
  if (!p || !p.active || p.brand_status !== 'approved') throw new AppError('This product is no longer available. Remove it from your cart.');
  return p;
}

function checkQty(p, qty, inCart = 0) {
  if (!Number.isInteger(qty) || qty <= 0) throw new AppError('Enter a whole number of units (at least one pack).');
  if (qty > RULES.maxLineQty) throw new AppError(`At most ${RULES.maxLineQty.toLocaleString('en-IN')} units per product per order.`);
  if (qty % p.case_pack !== 0) {
    throw new AppError(
      inCart
        ? `${p.name} is sold in packs of ${p.case_pack}. Your cart has ${inCart}; change that line to a multiple of ${p.case_pack}.`
        : `${p.name} is sold in packs of ${p.case_pack}. Choose a multiple of ${p.case_pack}.`,
    );
  }
  if (p.stock < p.case_pack) throw new AppError(`${p.name} is out of stock.`);
  if (qty > p.stock) throw new AppError(inCart ? `You already have ${inCart} in your cart; only ${Math.max(0, p.stock - inCart)} more available.` : `Only ${p.stock} units of ${p.name} are in stock.`);
}

export function addToCart(db, retailerId, productId, qtyInput) {
  const p = loadSellable(db, productId);
  const qty = wholeNumber(qtyInput, 6);
  if (!Number.isInteger(qty) || qty <= 0) throw new AppError('Enter a whole number of units (at least one pack).');
  const existing = db.prepare('SELECT qty FROM cart_items WHERE retailer_id = ? AND product_id = ?').get(retailerId, p.id);
  const next = (existing?.qty || 0) + qty;
  checkQty(p, next, existing?.qty || 0);
  db.prepare(
    `INSERT INTO cart_items (retailer_id, product_id, qty, added_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (retailer_id, product_id) DO UPDATE SET qty = excluded.qty`,
  ).run(retailerId, p.id, next, nowIso());
  return { product: p, qty: next };
}

export function setCartQty(db, retailerId, productId, qtyInput) {
  if (String(qtyInput ?? '').trim() === '0') return removeFromCart(db, retailerId, productId);
  const qty = wholeNumber(qtyInput, 6);
  const p = loadSellable(db, productId);
  checkQty(p, qty);
  const r = db.prepare('UPDATE cart_items SET qty = ? WHERE retailer_id = ? AND product_id = ?').run(qty, retailerId, p.id);
  if (r.changes === 0) throw new AppError('That item is not in your cart any more.');
}

export function removeFromCart(db, retailerId, productId) {
  db.prepare('DELETE FROM cart_items WHERE retailer_id = ? AND product_id = ?').run(retailerId, Number(productId) || 0);
}

/** Units in the shop's cart, by product id. */
export function cartQtys(db, retailerId) {
  return new Map(db.prepare('SELECT product_id, qty FROM cart_items WHERE retailer_id = ?').all(retailerId).map((r) => [r.product_id, r.qty]));
}

/**
 * Cart grouped by brand. Each group is one future order. A group is `ready` when every line is
 * sellable and the brand minimum is met.
 */
export function getCart(db, retailer) {
  const rows = db
    .prepare(
      `SELECT ci.qty, p.id, p.name, p.sku, p.hsn, p.gst_rate_bp, p.wholesale_paise, p.mrp_paise, p.case_pack, p.stock, p.active, p.category, p.image_path, p.uqc, b.gst_scheme,
              b.id AS brand_id, b.name AS brand_name, b.slug AS brand_slug, b.min_order_paise, b.state_code AS brand_state,
              b.status AS brand_status, b.lead_time_days, b.shipping_fee_paise, b.free_shipping_above_paise, b.reorder_min_paise
       FROM cart_items ci JOIN products p ON p.id = ci.product_id JOIN brands b ON b.id = p.brand_id
       WHERE ci.retailer_id = ? ORDER BY b.name, p.name`,
    )
    .all(retailer.id);

  const byBrand = new Map();
  for (const r of rows) {
    if (!byBrand.has(r.brand_id)) byBrand.set(r.brand_id, []);
    byBrand.get(r.brand_id).push(r);
  }

  const priorBrands = new Set(
    db
      .prepare(`SELECT DISTINCT brand_id FROM orders WHERE retailer_id = ? AND status NOT IN ('declined','cancelled')`)
      .all(retailer.id)
      .map((r) => r.brand_id),
  );

  const directBrands = new Set(db.prepare('SELECT brand_id FROM brand_retailer_links WHERE retailer_id = ?').all(retailer.id).map((r) => r.brand_id));
  const groups = [];
  for (const [brandId, lines] of byBrand) {
    const first = lines[0];
    const interState = first.brand_state !== retailer.state_code;
    const isDirect = directBrands.has(brandId);
    const items = lines.map((l) => {
      let issue = null;
      if (!l.active || l.brand_status !== 'approved') issue = 'No longer available. Remove it to continue.';
      else if (l.gst_scheme === 'composition' && interState) issue = 'This brand is under the GST composition scheme and can only sell within its own state.';
      else if (l.stock < l.case_pack) issue = 'Out of stock. Remove it to continue.';
      else if (l.qty > l.stock) issue = `Only ${l.stock} in stock. Reduce the quantity.`;
      else if (l.qty % l.case_pack !== 0) issue = `Sold in packs of ${l.case_pack}.`;
      return { ...l, issue };
    });
    const goods = items.reduce((s, i) => s + i.wholesale_paise * i.qty, 0);
    const shipping = shippingFor(goods, first.shipping_fee_paise, first.free_shipping_above_paise);
    const priced = priceOrder(
      items.map((i) => ({ unitPaise: i.wholesale_paise, qty: i.qty, gstRateBp: i.gst_rate_bp })),
      { interState, commissionBp: isDirect ? RULES.directCommissionBp : RULES.commissionBp, shippingPaise: shipping, scheme: first.gst_scheme || 'regular' },
    );
    // Repeat shops may get a lower brand minimum.
    const isRepeat = priorBrands.has(brandId);
    const minOrder = isRepeat && first.reorder_min_paise ? first.reorder_min_paise : first.min_order_paise;
    const meetsMin = priced.subtotal >= minOrder;
    groups.push({
      brandId,
      brandName: first.brand_name,
      brandSlug: first.brand_slug,
      minOrder,
      isReorderMin: isRepeat && Boolean(first.reorder_min_paise),
      leadTime: first.lead_time_days,
      interState,
      isDirect,
      gstScheme: first.gst_scheme,
      isFirstOrder: !priorBrands.has(brandId),
      items,
      subtotal: priced.subtotal,
      shipping: priced.shipping,
      shippingFee: first.shipping_fee_paise,
      freeShippingAbove: first.free_shipping_above_paise,
      shipState: retailer.state_code,
      cgst: priced.cgst,
      sgst: priced.sgst,
      igst: priced.igst,
      tax: priced.tax,
      total: priced.total,
      meetsMin,
      shortBy: Math.max(0, minOrder - priced.subtotal),
      ready: meetsMin && items.every((i) => !i.issue),
    });
  }
  const ready = groups.filter((g) => g.ready);
  return {
    groups,
    readyCount: ready.length,
    readyTotal: ready.reduce((s, g) => s + g.total, 0),
    allTotal: groups.reduce((s, g) => s + g.total, 0),
    lineCount: rows.length,
  };
}
