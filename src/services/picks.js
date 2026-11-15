// Curated seasonal picks (merchandising): "Diwali gifting", "Under ₹499 MRP", ...
import { tx } from '../db.js';
import { nowIso } from '../lib/dates.js';
import { AppError, notFound } from './errors.js';
import { audit, clean, slugify } from './accounts.js';

/** Resolve "12", "#12" or a SKU (unique across brands) to product ids. Returns { ids, problems }. */
export function resolveProducts(db, text) {
  const ids = [];
  const problems = [];
  for (const raw of String(text || '').split(/[\n,]+/).map((x) => x.trim()).filter(Boolean).slice(0, 100)) {
    const num = /^#?(\d{1,9})$/.exec(raw);
    const rows = num ? db.prepare('SELECT id FROM products WHERE id = ? AND active = 1').all(Number(num[1])) : db.prepare('SELECT id FROM products WHERE sku = ? AND active = 1').all(raw);
    if (rows.length === 1) {
      if (!ids.includes(rows[0].id)) ids.push(rows[0].id);
    } else problems.push(rows.length ? `${raw} matches several brands (use the product number)` : `${raw} not found`);
  }
  return { ids, problems };
}

export function savePick(db, adminId, f, pickId = null) {
  const title = clean(f.title, 80);
  const description = clean(f.description, 300);
  const arriveBy = String(f.arrive_by || '').trim();
  if (title.length < 3) throw new AppError('Give the pick a title, e.g. "Diwali gifting".');
  if (arriveBy && !/^\d{4}-\d{2}-\d{2}$/.test(arriveBy)) throw new AppError('Arrive-by date looks like 2026-11-01.');
  const { ids, problems } = resolveProducts(db, f.products);
  if (problems.length) throw new AppError(`Fix these products: ${problems.join('; ')}.`);
  if (!ids.length) throw new AppError('Add at least one product (product number like #12, or SKU).');
  const active = f.active === '1' || f.active === 'on' ? 1 : 0;
  return tx(db, () => {
    let id = Number(pickId) || 0;
    if (id) {
      if (!db.prepare('SELECT 1 FROM picks WHERE id = ?').get(id)) throw notFound('Pick');
      db.prepare('UPDATE picks SET title = ?, description = ?, arrive_by = ?, active = ? WHERE id = ?').run(title, description, arriveBy || null, active, id);
      db.prepare('DELETE FROM pick_products WHERE pick_id = ?').run(id);
    } else {
      let slug = slugify(title);
      for (let i = 2; db.prepare('SELECT 1 FROM picks WHERE slug = ?').get(slug); i++) slug = `${slugify(title)}-${i}`;
      id = Number(db.prepare('INSERT INTO picks (slug, title, description, arrive_by, active, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(slug, title, description, arriveBy || null, active, nowIso()).lastInsertRowid);
    }
    const ins = db.prepare('INSERT INTO pick_products (pick_id, product_id, position) VALUES (?, ?, ?)');
    ids.forEach((pid, i) => ins.run(id, pid, i));
    audit(db, adminId, pickId ? 'update' : 'create', 'pick', id, { products: ids.length });
    return id;
  });
}

export function listPicks(db, { activeOnly = true } = {}) {
  return db
    .prepare(
      `SELECT k.*, (SELECT COUNT(*) FROM pick_products pp JOIN products p ON p.id = pp.product_id JOIN brands b ON b.id = p.brand_id
                    WHERE pp.pick_id = k.id AND p.active = 1 AND b.status = 'approved') AS product_count
       FROM picks k ${activeOnly ? 'WHERE k.active = 1' : ''} ORDER BY k.id DESC`,
    )
    .all()
    .filter((k) => !activeOnly || k.product_count > 0);
}

export function getPick(db, slug) {
  const k = db.prepare('SELECT * FROM picks WHERE slug = ? AND active = 1').get(String(slug));
  if (!k) throw notFound('Pick');
  return k;
}

export function pickProductIds(db, pickId) {
  return db.prepare('SELECT product_id FROM pick_products WHERE pick_id = ? ORDER BY position').all(pickId).map((r) => r.product_id);
}
