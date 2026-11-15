import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { parseCsv } from '../src/lib/csvparse.js';
import { freshDb, makeAdmin, makeBrand, client, appFor } from './helpers.js';

let db, app, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

const HEADER = 'name,sku,category,hsn,gst_rate,wholesale,mrp,case_pack,stock,uqc,net_qty,shelf_life,description,active';

test('CSV parser handles quotes, commas, newlines, BOM and CRLF', () => {
  const rows = parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n"multi\nline",z\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'say "hi"'], ['multi\nline', 'z']]);
  assert.throws(() => parseCsv('a,"open'), /not closed/);
});

test('bulk import: all-or-nothing validation, upsert by SKU, stock kept unless overwrite is ticked', () => {
  const brand = makeBrand(db, admin);
  const c = client(app);
  c.login(brand.email);
  const tpl = c.get('/brand/products/template.csv');
  assert.match(tpl.body, /name,sku,category/);
  const bad = `${HEADER}\nCushion,CU-1,textiles,6304,5,350,799,4,40,NOS,,,,yes\nThrow,TH-1,textiles,6304,5,900,800,1,10,NOS,,,,yes\n`;
  let r = c.upload('/brand/products/import', {}, [{ field: 'file', filename: 'p.csv', type: 'text/csv', data: Buffer.from(bad) }], { csrfFrom: '/brand/products/import' });
  assert.equal(r.status, 400);
  assert.match(r.body, /1 of 2 rows need fixing/);
  assert.match(r.body, /below MRP/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products').get().n, 0);
  const good = `${HEADER}\nCushion,CU-1,textiles,6304,5,350,799,4,40,NOS,1 piece,,"Cotton, hidden zip",yes\n"Throw, kantha",TH-1,textiles,6304,5,1100,2499,1,10,NOS,,,,no\n`;
  r = c.upload('/brand/products/import', {}, [{ field: 'file', filename: 'p.csv', type: 'text/csv', data: Buffer.from(good) }], { csrfFrom: '/brand/products/import' });
  assert.equal(r.status, 303);
  const rows = db.prepare('SELECT sku, name, stock, active, description FROM products ORDER BY sku').all();
  assert.deepEqual(rows.map((x) => [x.sku, x.stock, x.active]), [['CU-1', 40, 1], ['TH-1', 10, 0]]);
  assert.equal(rows[0].description, 'Cotton, hidden zip');
  // Re-import with new stock: kept by default, overwritten only when asked
  const again = `${HEADER}\nCushion v2,CU-1,textiles,6304,5,360,799,4,999,NOS,,,,yes\n`;
  c.upload('/brand/products/import', {}, [{ field: 'file', filename: 'p.csv', type: 'text/csv', data: Buffer.from(again) }], { csrfFrom: '/brand/products/import' });
  let cu = db.prepare("SELECT * FROM products WHERE sku = 'CU-1'").get();
  assert.equal(cu.name, 'Cushion v2');
  assert.equal(cu.stock, 40);
  c.upload('/brand/products/import', { overwrite_stock: '1' }, [{ field: 'file', filename: 'p.csv', type: 'text/csv', data: Buffer.from(again) }], { csrfFrom: '/brand/products/import' });
  cu = db.prepare("SELECT * FROM products WHERE sku = 'CU-1'").get();
  assert.equal(cu.stock, 999);
  // Missing columns and duplicate SKUs are reported
  r = c.upload('/brand/products/import', {}, [{ field: 'file', filename: 'p.csv', type: 'text/csv', data: Buffer.from('name,sku\nA,B\n') }], { csrfFrom: '/brand/products/import' });
  assert.match(r.body, /Missing columns/);
  const dup = `${HEADER}\nAlpha,DUP,textiles,6304,5,100,500,1,1,NOS,,,,yes\nBeta,dup,textiles,6304,5,100,500,1,1,NOS,,,,yes\n`;
  r = c.upload('/brand/products/import', {}, [{ field: 'file', filename: 'p.csv', type: 'text/csv', data: Buffer.from(dup) }], { csrfFrom: '/brand/products/import' });
  assert.match(r.body, /appears twice/);
});
