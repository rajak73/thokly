import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RULES, CATEGORY_BY_SLUG, config, isCategory, SYNONYMS, MRP_BANDS } from '../config.js';
import { sniffImage } from '../lib/multipart.js';
import { nowIso } from '../lib/dates.js';
import { toPaise, landedUnitPaise } from '../lib/money.js';
import { isStateCode } from '../lib/gstin.js';
import { AppError, notFound } from './errors.js';
import { audit, clean, wholeNumber } from './accounts.js';
import { tx } from '../db.js';

// Retailer margin vs MRP in basis points, computed in SQL for filtering/sorting.
const MARGIN_SQL = `CAST(ROUND((p.mrp_paise - (p.wholesale_paise + ROUND(p.wholesale_paise * p.gst_rate_bp / 10000.0))) * 10000.0 / p.mrp_paise) AS INTEGER)`;
// Units ordered: a counter maintained inside the order transactions (a correlated SUM was minutes slow at scale).
const SOLD_SQL = 'p.sold_qty';
// What a product card needs (views/components.js productCard).
const CARD_SQL = `p.*, b.name AS brand_name, b.slug AS brand_slug, b.min_order_paise, b.state_code AS brand_state, b.lead_time_days, b.gst_scheme AS brand_scheme,
              ${MARGIN_SQL} AS margin_bp`;

const SORTS = {
  popular: `p.sold_qty DESC, p.created_at DESC`,
  new: `p.created_at DESC, p.id DESC`,
  margin: `margin_bp DESC, p.id DESC`,
  price_asc: `p.wholesale_paise ASC, p.id ASC`,
  price_desc: `p.wholesale_paise DESC, p.id DESC`,
};

const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Parse and sanitise discovery filters from a query string. */
export function parseFilters(query) {
  const get = (k) => (query.get(k) || '').trim();
  const f = {
    q: get('q').slice(0, 80),
    category: isCategory(get('cat')) ? get('cat') : '',
    state: isStateCode(get('state')) ? get('state') : '',
    maxMin: [2000, 3000, 5000, 10000].includes(Number(get('max_min'))) ? Number(get('max_min')) * 100 : null,
    minMargin: [25, 35, 45, 55].includes(Number(get('min_margin'))) ? Number(get('min_margin')) : 0,
    direct: get('direct') === '1',
    instock: get('instock') === '1',
    mrp: MRP_BANDS.some((b) => b.key === get('mrp')) ? get('mrp') : '',
    sort: Object.hasOwn(SORTS, get('sort')) ? get('sort') : 'popular',
    page: Math.max(1, Math.min(5000, Number.parseInt(get('page'), 10) || 1)),
  };
  if (f.minMargin < 0 || f.minMargin > 90) f.minMargin = 0;
  return f;
}

/** Each search word with its common synonym, e.g. "chai" also finds "tea". */
function searchWords(q) {
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6)
    .map((word) => {
      const alts = new Set([word]);
      for (const [a, b] of SYNONYMS) {
        if (word.startsWith(a)) alts.add(b);
        if (word.startsWith(b)) alts.add(a);
      }
      return [...alts];
    });
}

/** FTS5 query: every word must match (as a word prefix) in name, description, SKU or brand name. */
function ftsQuery(q) {
  const groups = searchWords(q)
    .map((alts) => alts.map((a) => a.replace(/["*^:(){}\[\]]/g, ' ').trim()).filter(Boolean))
    .filter((alts) => alts.length)
    .map((alts) => `(${alts.map((a) => `"${a}"*`).join(' OR ')})`);
  return groups.join(' AND ');
}

export function listProducts(db, f, opts = {}) {
  if (!f.q) return listProductsWith(db, f, opts, 'none');
  try {
    return listProductsWith(db, f, opts, 'fts');
  } catch (err) {
    // An odd query FTS5 can't parse falls back to substring search instead of failing the page.
    if (!/fts5|MATCH/i.test(String(err?.message))) throw err;
    return listProductsWith(db, f, opts, 'like');
  }
}

function listProductsWith(db, f, { retailer = null, brandId = null, perPage = 24, productIds = null } = {}, search = 'none') {
  const where = [`p.active = 1`, `b.status = 'approved'`];
  const args = [];
  if (productIds) {
    where.push(`p.id IN (${productIds.map(() => '?').join(',') || 'NULL'})`);
    args.push(...productIds);
  }
  if (brandId) {
    where.push('p.brand_id = ?');
    args.push(brandId);
  }
  const match = search === 'fts' ? ftsQuery(f.q) : '';
  if (match) {
    // Full-text index (kept in sync by triggers): word-prefix matches, fast at any catalogue size.
    where.push('p.id IN (SELECT rowid FROM products_fts WHERE products_fts MATCH ?)');
    args.push(match);
  } else if (f.q) {
    // Substring fallback: every word must match (in name, brand, description or SKU), or its synonym.
    for (const alts of searchWords(f.q)) {
      const ors = [];
      for (const alt of alts) {
        const like = `%${likeEscape(alt)}%`;
        ors.push(`p.name LIKE ? ESCAPE '\\' OR b.name LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\' OR p.sku LIKE ? ESCAPE '\\'`);
        args.push(like, like, like, like);
      }
      where.push(`(${ors.join(' OR ')})`);
    }
  }
  if (f.mrp) {
    const band = MRP_BANDS.find((b) => b.key === f.mrp);
    where.push('p.mrp_paise BETWEEN ? AND ?');
    args.push(band.min, band.max);
  }
  if (f.category) {
    where.push('p.category = ?');
    args.push(f.category);
  }
  if (f.state) {
    where.push('b.state_code = ?');
    args.push(f.state);
  }
  if (f.maxMin) {
    where.push('b.min_order_paise <= ?');
    args.push(f.maxMin);
  }
  if (f.minMargin) {
    where.push(`${MARGIN_SQL} >= ?`);
    args.push(f.minMargin * 100);
  }
  if (f.instock) where.push('p.stock >= p.case_pack');
  if (f.direct) {
    where.push('b.id IN (SELECT brand_id FROM brand_retailer_links WHERE retailer_id = ?)');
    args.push(retailer?.id ?? -1);
  }
  const whereSql = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS n FROM products p JOIN brands b ON b.id = p.brand_id WHERE ${whereSql}`).get(...args).n;
  const pages = Math.max(1, Math.ceil(total / perPage));
  if (f.page > pages) f.page = pages; // never show "page 500 of 2"
  const offset = (f.page - 1) * perPage;
  const rows = db
    .prepare(
      `SELECT ${CARD_SQL}, ${SOLD_SQL} AS sold
       FROM products p JOIN brands b ON b.id = p.brand_id
       WHERE ${whereSql}
       ORDER BY ${SORTS[f.sort]}
       LIMIT ? OFFSET ?`,
    )
    .all(...args, perPage, offset);
  return { rows, total, pages };
}

export function listBrands(db, { category = '', limit = 50, offset = 0 } = {}) {
  const args = [];
  let where = `b.status = 'approved'`;
  if (category) {
    where += ' AND b.category = ?';
    args.push(category);
  }
  return db
    .prepare(
      `SELECT b.*, (SELECT COUNT(*) FROM products p WHERE p.brand_id = b.id AND p.active = 1) AS product_count,
              (SELECT COUNT(DISTINCT o.retailer_id) FROM orders o INDEXED BY idx_orders_brand_status
                WHERE o.brand_id = b.id AND o.status NOT IN ('declined','cancelled') AND o.kyc_hold = 0) AS stockists
       FROM brands b WHERE ${where}
       ORDER BY stockists DESC, b.created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset);
}

export function countBrands(db, { category = '' } = {}) {
  return db.prepare(`SELECT COUNT(*) AS n FROM brands WHERE status = 'approved' AND (? = '' OR category = ?)`).get(category, category).n;
}

export function getBrandBySlug(db, slug) {
  const b = db
    .prepare(
      `SELECT b.*, (SELECT COUNT(DISTINCT o.retailer_id) FROM orders o WHERE o.brand_id = b.id AND o.status NOT IN ('declined','cancelled') AND o.kyc_hold = 0) AS stockists
       FROM brands b WHERE b.slug = ? AND b.status = 'approved'`,
    )
    .get(String(slug));
  if (!b) throw notFound('Brand');
  return b;
}

export function getProductForRetail(db, id) {
  const p = db
    .prepare(
      `SELECT ${CARD_SQL}, b.tagline AS brand_tagline, b.shipping_fee_paise, b.free_shipping_above_paise, b.fssai AS brand_fssai,
              b.legal_name AS brand_legal_name, b.gstin AS brand_gstin, b.pickup_address AS brand_address, b.pickup_pincode AS brand_pincode, b.city AS brand_city,
              ${SOLD_SQL} AS sold
       FROM products p JOIN brands b ON b.id = p.brand_id
       WHERE p.id = ? AND p.active = 1 AND b.status = 'approved'`,
    )
    .get(Number(id) || 0);
  if (!p) throw notFound('Product');
  return p;
}

export function listBrandProducts(db, brandId) {
  return db
    .prepare(`SELECT p.*, ${MARGIN_SQL} AS margin_bp, ${SOLD_SQL} AS sold FROM products p WHERE p.brand_id = ? ORDER BY p.active DESC, p.created_at DESC`)
    .all(brandId);
}

export function getOwnProduct(db, brandId, productId) {
  const p = db.prepare('SELECT * FROM products WHERE id = ? AND brand_id = ?').get(Number(productId) || 0, brandId);
  if (!p) throw notFound('Product');
  return p;
}

const SKU = /^[A-Za-z0-9._-]{1,40}$/;
const HSN = /^(\d{4}|\d{6}|\d{8})$/;

export function validateProduct(f) {
  const name = clean(f.name, 120);
  const description = clean(f.description, 1000);
  const category = clean(f.category, 40);
  const sku = clean(f.sku, 40);
  const hsn = clean(f.hsn, 8);
  const gstPct = clean(f.gst_rate, 5);
  const gstRateBp = /^\d{1,2}$/.test(gstPct) ? Number(gstPct) * 100 : NaN;
  const wholesale = toPaise(f.wholesale);
  const mrp = toPaise(f.mrp);
  const casePack = wholeNumber(f.case_pack, 3);
  const stock = wholeNumber(f.stock, 7);
  const active = f.active === '1' || f.active === 'on' ? 1 : 0;
  const uqc = RULES.uqcs.includes(String(f.uqc || 'NOS')) ? String(f.uqc || 'NOS') : null;
  const netQty = clean(f.net_qty, 30) || null;
  const shelfLife = clean(f.shelf_life, 40) || null;
  // Legal Metrology declarations: who made or packed it, and where it was made (India unless stated).
  const maker = clean(f.maker, 200) || null;
  const origin = clean(f.origin_country, 40) || 'India';
  if (!uqc) throw new AppError('Choose a unit of quantity (UQC).');

  if (name.length < 2) throw new AppError('Product name is required.');
  if (!isCategory(category)) throw new AppError('Pick a category.');
  if (!SKU.test(sku)) throw new AppError('SKU can use letters, numbers, dot, dash and underscore (max 40).');
  if (!HSN.test(hsn)) throw new AppError('HSN code must be 4, 6 or 8 digits.');
  if (!RULES.gstRatesBp.includes(gstRateBp)) throw new AppError('GST rate must be 0, 3, 5, 18 or 40%.');
  if (!wholesale || wholesale <= 0) throw new AppError('Enter a wholesale price (before GST).');
  if (!mrp || mrp <= 0) throw new AppError('Enter the MRP (incl. all taxes).');
  if (wholesale > RULES.maxUnitPricePaise || mrp > RULES.maxUnitPricePaise) throw new AppError('Prices above ₹10,00,000 per unit are not supported. Contact Thokly support for high-value goods.');
  const landed = landedUnitPaise(wholesale, gstRateBp);
  if (landed >= mrp) throw new AppError('Wholesale price plus GST must be below MRP, so the retailer has a margin. Lower the price or check the MRP.');
  if (!Number.isInteger(casePack) || casePack < 1 || casePack > 500) throw new AppError('Case pack must be between 1 and 500 units.');
  if (!Number.isInteger(stock) || stock < 0 || stock > 1_000_000) throw new AppError('Stock must be a whole number (0 or more).');
  // GST 2.0: textiles/apparel (HSN 61-63) above ₹2,500 per piece are taxed at 18%, not 5%.
  const textile = /^6[123]/.test(hsn) && !/^(630532|630533|6309)/.test(hsn);
  if (textile && gstRateBp === 500 && wholesale > 2_500_00 && f.gst_override !== '1') {
    throw new AppError('Textiles and apparel priced above ₹2,500 per piece attract 18% GST under GST 2.0. Choose 18%, or tick “rate confirmed with my CA” if an exception applies.');
  }
  return { name, description, category, sku, hsn, gstRateBp, wholesale, mrp, casePack, stock, active, uqc, netQty, shelfLife, maker, origin };
}

/** Validate an uploaded product photo (real type from magic bytes, size cap). Returns { ext } or throws. */
export function checkImage(file, maxBytes = config.maxImageBytes) {
  if (!file) return null;
  if (file.data.length > maxBytes) throw new AppError(`Photo is too large. Please upload an image under ${Math.round(maxBytes / 1024 / 1024)} MB.`);
  const kind = sniffImage(file.data);
  if (!kind) throw new AppError('Photo must be a JPG, PNG or WebP image.');
  return kind;
}

// Until a brand is approved it can hold at most 20 products and 30 MB of photos: sign-up is free and instant, so an
// unapproved account must not be able to fill the server's disk (which also holds the database and its backups).
export const PENDING_BRAND_MAX_PRODUCTS = 20;
export const PENDING_BRAND_MAX_IMAGE_BYTES = 30 * 1024 * 1024;
function assertPendingBrandQuota(db, brand, { creating, image, replacing }) {
  if (creating) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM products WHERE brand_id = ?').get(brand.id).n;
    if (n >= PENDING_BRAND_MAX_PRODUCTS) {
      throw new AppError(`Until your brand is approved you can add up to ${PENDING_BRAND_MAX_PRODUCTS} products. We lift this as soon as we verify your brand (usually within a working day).`);
    }
  }
  if (image) {
    let used = 0;
    for (const { image_path: name } of db.prepare('SELECT image_path FROM products WHERE brand_id = ? AND image_path IS NOT NULL').all(brand.id)) {
      if (name === replacing) continue;
      try {
        used += statSync(join(config.uploadsDir, name)).size;
      } catch {
        /* already gone */
      }
    }
    if (used + image.data.length > PENDING_BRAND_MAX_IMAGE_BYTES) {
      throw new AppError(`Until your brand is approved, product photos can total at most 30 MB (${Math.round(used / 1048576)} MB used). Use smaller photos, or add more once we verify your brand.`);
    }
  }
}

function storeImage(file, kind) {
  mkdirSync(config.uploadsDir, { recursive: true });
  const name = `${randomBytes(16).toString('hex')}.${kind.ext}`;
  writeFileSync(join(config.uploadsDir, name), file.data, { flag: 'wx' });
  return name;
}

/** Photos only some people may see (problem reports) live outside the public uploads route. */
export function storePrivateImage(file, kind) {
  const dir = join(config.uploadsDir, 'private');
  mkdirSync(dir, { recursive: true });
  const name = `${randomBytes(16).toString('hex')}.${kind.ext}`;
  writeFileSync(join(dir, name), file.data, { flag: 'wx' });
  return name;
}

export function privateImagePath(name) {
  return IMAGE_NAME.test(String(name)) ? join(config.uploadsDir, 'private', name) : null;
}

export function deleteImage(name) {
  if (!name || !IMAGE_NAME.test(name)) return;
  try {
    unlinkSync(join(config.uploadsDir, name));
  } catch {
    /* already gone */
  }
}

export const IMAGE_NAME = /^[a-f0-9]{32}\.(jpg|png|webp)$/;

export function saveProduct(db, brand, userId, f, productId = null, { image = null } = {}) {
  const v = validateProduct(f);
  if (brand.gst_scheme === 'composition' && v.gstRateBp !== 0) {
    throw new AppError('Your brand is registered under the GST composition scheme, so you cannot charge GST to shops. Choose 0% (bills of supply are issued instead).');
  }
  const dup = db.prepare('SELECT id FROM products WHERE brand_id = ? AND sku = ? AND id != ?').get(brand.id, v.sku, Number(productId) || 0);
  if (dup) throw new AppError(`You already have a product with SKU ${v.sku}.`);
  const kind = checkImage(image);
  const existing = productId ? getOwnProduct(db, brand.id, productId) : null; // ownership check
  if (brand.status !== 'approved') assertPendingBrandQuota(db, brand, { creating: !existing, image: kind ? image : null, replacing: existing?.image_path || null });
  const removeImage = f.remove_image === '1' || f.remove_image === 'on';
  // Stock is applied as a change relative to what the brand saw, so orders placed while the form was open are not undone.
  const seenRaw = String(f.stock_seen ?? '').trim();
  const stockSeen = existing && /^\d{1,7}$/.test(seenRaw) ? Number(seenRaw) : null;
  const now = nowIso();
  const stored = kind ? storeImage(image, kind) : null;
  try {
    if (existing) {
      const imagePath = stored || (removeImage ? null : existing.image_path);
      const delta = stockSeen === null ? null : v.stock - stockSeen;
      db.prepare(
        `UPDATE products SET name=?, description=?, category=?, sku=?, hsn=?, gst_rate_bp=?, wholesale_paise=?, mrp_paise=?, case_pack=?,
           stock = CASE WHEN ? IS NULL THEN ? ELSE MAX(0, stock + ?) END, active=?, image_path=?, uqc=?, net_qty=?, shelf_life=?, maker=?, origin_country=?, updated_at=?
         WHERE id = ? AND brand_id = ?`,
      ).run(v.name, v.description, v.category, v.sku, v.hsn, v.gstRateBp, v.wholesale, v.mrp, v.casePack, delta, v.stock, delta ?? 0, v.active, imagePath, v.uqc, v.netQty, v.shelfLife, v.maker, v.origin, now, existing.id, brand.id);
      if (existing.image_path && existing.image_path !== imagePath) deleteImage(existing.image_path);
      const finalStock = db.prepare('SELECT stock FROM products WHERE id = ?').get(existing.id).stock;
      let note = '';
      if (stockSeen !== null && stockSeen !== existing.stock) {
        note = delta
          ? ` Stock changed while you were editing (orders came in or were cancelled), so we applied your change of ${delta > 0 ? '+' : ''}${delta} units. Available now: ${finalStock}.`
          : ` Stock changed while you were editing; we kept the live figure of ${finalStock} units.`;
      }
      audit(db, userId, 'update', 'product', existing.id, { wholesale: v.wholesale, mrp: v.mrp, stockDelta: delta, stock: finalStock, active: v.active, image: Boolean(imagePath) });
      return { id: existing.id, note };
    }
    const r = db
      .prepare(
        `INSERT INTO products (brand_id, name, description, category, sku, hsn, gst_rate_bp, wholesale_paise, mrp_paise, case_pack, stock, active, image_path, uqc, net_qty, shelf_life, maker, origin_country, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(brand.id, v.name, v.description, v.category, v.sku, v.hsn, v.gstRateBp, v.wholesale, v.mrp, v.casePack, v.stock, v.active, stored, v.uqc, v.netQty, v.shelfLife, v.maker, v.origin, now, now);
    audit(db, userId, 'create', 'product', Number(r.lastInsertRowid), { image: Boolean(stored) });
    return { id: Number(r.lastInsertRowid), note: '' };
  } catch (e) {
    if (stored) deleteImage(stored);
    throw e;
  }
}

/** States that currently have at least one live brand (for the "Made in" filter). */
export function liveStates(db) {
  return db.prepare(`SELECT DISTINCT b.state_code FROM brands b WHERE b.status = 'approved' AND EXISTS (SELECT 1 FROM products p WHERE p.brand_id = b.id AND p.active = 1)`).all().map((r) => r.state_code);
}

export function categoryCounts(db) {
  const rows = db
    .prepare(`SELECT p.category, COUNT(*) AS n FROM products p JOIN brands b ON b.id = p.brand_id WHERE p.active = 1 AND b.status = 'approved' GROUP BY p.category`)
    .all();
  return Object.fromEntries(rows.map((r) => [r.category, r.n]));
}

/** Products popular with shops in the retailer's city (social proof). */
export function trendingInCity(db, city, limit = 4) {
  return db
    .prepare(
      `SELECT ${CARD_SQL}, SUM(oi.qty) AS sold
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       JOIN retailers r ON r.id = o.retailer_id
       JOIN products p ON p.id = oi.product_id
       JOIN brands b ON b.id = p.brand_id
       WHERE r.city = ? COLLATE NOCASE AND o.status NOT IN ('declined','cancelled') AND p.active = 1 AND b.status = 'approved'
       GROUP BY p.id ORDER BY sold DESC LIMIT ?`,
    )
    .all(city, limit);
}

/** The shop's past products still on sale, most recently ordered first, with the quantity it ordered last time. */
export function buyAgain(db, retailerId, limit = 8) {
  return db
    .prepare(
      // SQLite takes the bare column (qty) from the row that holds MAX(o.id): the latest order of each product.
      `SELECT ${CARD_SQL}, last.qty AS last_qty
       FROM (SELECT oi.product_id, oi.qty, MAX(o.id) AS order_id FROM order_items oi JOIN orders o ON o.id = oi.order_id
             WHERE o.retailer_id = ? AND o.status NOT IN ('declined','cancelled') GROUP BY oi.product_id) last
       JOIN products p ON p.id = last.product_id
       JOIN brands b ON b.id = p.brand_id
       WHERE p.active = 1 AND b.status = 'approved'
       ORDER BY last.order_id DESC, p.id LIMIT ?`,
    )
    .all(retailerId, limit);
}

// Small in-process TTL cache for expensive, non-personal aggregates (anonymous landing, category counts, trending).
// Keyed per database handle, so separate databases (tests, tools) never see each other's values.
const caches = new WeakMap();
export function cached(db, key, ttlMs, fn) {
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && hit.until > now) return hit.value;
  const value = fn();
  cache.set(key, { value, until: now + ttlMs });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
}
export function clearCache(db) {
  caches.delete(db);
}

export const IMPORT_COLUMNS = ['name', 'sku', 'category', 'hsn', 'gst_rate', 'wholesale', 'mrp', 'case_pack', 'stock', 'uqc', 'net_qty', 'shelf_life', 'maker', 'origin_country', 'description', 'active', 'gst_override'];

/**
 * Bulk import/update products from CSV records (upsert by SKU). All-or-nothing: if any row is invalid,
 * nothing is saved and every error is returned. Existing products keep their live stock unless overwriteStock.
 */
// Spreadsheet-friendly import values: a category's slug or its name ("Textiles", "Textiles & Apparel", "home decor").
const foldName = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
function importCategory(raw) {
  const k = foldName(raw);
  const c = k ? Object.values(CATEGORY_BY_SLUG).find((x) => foldName(x.slug) === k || foldName(x.label) === k) : null;
  return c ? c.slug : null;
}
const CATEGORY_CHOICES = () => Object.values(CATEGORY_BY_SLUG).map((c) => `${c.slug} (${c.label})`).join(', ');

export function importProducts(db, brand, userId, records, { overwriteStock = false } = {}) {
  const errors = [];
  const seen = new Set();
  const plan = [];
  for (const { line, data: raw } of records) {
    // Undo the spreadsheet formula guard our own export adds ('-TOTE-2 → -TOTE-2).
    const data = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === 'string' && /^'[=+\-@\t\r]/.test(v) ? v.slice(1) : v]));
    const f = { ...data, active: data.active === '' || data.active === undefined ? '1' : ['1', 'yes', 'y', 'true', 'on'].includes(String(data.active).toLowerCase()) ? '1' : '' };
    if (!f.uqc) f.uqc = 'NOS';
    if (!f.case_pack) f.case_pack = '1';
    // "Textiles & Apparel" -> textiles, "nos" -> NOS, "5%" / "5.0" -> 5
    const rawCategory = String(data.category ?? '').trim();
    f.category = importCategory(rawCategory) || rawCategory;
    f.uqc = String(f.uqc).trim().toUpperCase();
    if (typeof f.gst_rate === 'string') f.gst_rate = f.gst_rate.trim().replace(/\s*%$/, '').replace(/^(\d+)\.0+$/, '$1');
    try {
      if (!isCategory(f.category)) throw new AppError(`${rawCategory ? `Category "${rawCategory}" is not one we use` : 'Category is missing'}. Use one of: ${CATEGORY_CHOICES()}.`);
      if (!RULES.uqcs.includes(f.uqc)) throw new AppError(`Unit (uqc) "${f.uqc}" is not supported. Use one of: ${RULES.uqcs.join(', ')}.`);
      const v = validateProduct(f);
      if (brand.gst_scheme === 'composition' && v.gstRateBp !== 0) throw new AppError('Composition brands must use 0% GST.');
      if (seen.has(v.sku.toLowerCase())) throw new AppError(`SKU ${v.sku} appears twice in the file.`);
      seen.add(v.sku.toLowerCase());
      const existing = db.prepare('SELECT * FROM products WHERE brand_id = ? AND sku = ?').get(brand.id, v.sku);
      plan.push({ f, v, existing });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      errors.push({ line, sku: data.sku || '', message: e.message });
    }
  }
  if (errors.length) return { ok: false, errors, created: 0, updated: 0 };
  let created = 0;
  let updated = 0;
  tx(db, () => {
    for (const { f, existing } of plan) {
      if (existing) {
        const form = overwriteStock ? f : { ...f, stock: String(existing.stock), stock_seen: String(existing.stock) };
        saveProduct(db, brand, userId, form, existing.id);
        updated++;
      } else {
        saveProduct(db, brand, userId, f);
        created++;
      }
    }
  });
  audit(db, userId, 'import', 'products', brand.id, { created, updated });
  return { ok: true, errors: [], created, updated };
}
