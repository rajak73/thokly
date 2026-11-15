import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { clock } from '../src/lib/dates.js';
import { parseMultipart, sniffImage, boundaryOf } from '../src/lib/multipart.js';
import { freshDb, makeAdmin, makeBrand, makeProduct, makeRetailer, client, appFor } from './helpers.js';

// Smallest valid PNG (1x1 transparent pixel).
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);

let db, app, admin, dir, savedDir;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  savedDir = config.uploadsDir;
  dir = mkdtempSync(join(tmpdir(), 'thokly-up-'));
  config.uploadsDir = dir;
  db = freshDb();
  app = appFor(db);
  admin = makeAdmin(db);
});
afterEach(() => {
  clock.set(null);
  config.uploadsDir = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

const productForm = (over = {}) => ({ name: 'Cushion', category: 'textiles', sku: 'CU-1', hsn: '6304', gst_rate: '5', wholesale: '350', mrp: '799', case_pack: '4', stock: '40', active: '1', ...over });

test('multipart parser: fields, files, boundary quoting, limits', () => {
  const body = Buffer.from('--XyZ\r\nContent-Disposition: form-data; name="a"\r\n\r\nhello\r\n--XyZ\r\nContent-Disposition: form-data; name="f"; filename="x.png"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n--XyZ--\r\n');
  const r = parseMultipart(body, 'multipart/form-data; boundary="XyZ"');
  assert.equal(r.fields.a, 'hello');
  assert.equal(r.files.length, 1);
  assert.equal(r.files[0].filename, 'x.png');
  assert.equal(r.files[0].data.toString(), 'PNGDATA');
  assert.equal(boundaryOf('multipart/form-data; boundary=abc'), 'abc');
  assert.throws(() => parseMultipart(Buffer.from('garbage'), 'multipart/form-data; boundary=XyZ'), /Malformed/);
  assert.throws(() => parseMultipart(body, 'multipart/form-data'), /boundary/);
  const empty = Buffer.from('--B\r\nContent-Disposition: form-data; name="f"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--B--\r\n');
  assert.equal(parseMultipart(empty, 'multipart/form-data; boundary=B').files.length, 0); // no file chosen
});

test('image sniffing ignores the declared type', () => {
  assert.equal(sniffImage(PNG).ext, 'png');
  assert.equal(sniffImage(JPG).ext, 'jpg');
  assert.equal(sniffImage(Buffer.from('<svg onload=alert(1)></svg>.......')), null);
  assert.equal(sniffImage(Buffer.from('RIFF0000WEBPVP8 ')).ext, 'webp');
});

test('brand uploads a photo; it is stored, served safely and shown to shops', () => {
  const brand = makeBrand(db, admin, { min: 1000 });
  const c = client(app);
  c.login(brand.email);
  const r = c.upload('/brand/products', productForm(), [{ field: 'image', filename: 'cushion.png', type: 'image/png', data: PNG }], { csrfFrom: '/brand/products/new' });
  assert.equal(r.status, 303, r.body.slice(0, 300));
  const p = db.prepare("SELECT * FROM products WHERE sku = 'CU-1'").get();
  assert.match(p.image_path, /^[a-f0-9]{32}\.png$/);
  assert.deepEqual(readdirSync(dir), [p.image_path]);

  const img = client(app).get(`/uploads/${p.image_path}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers['Content-Type'], 'image/png');
  assert.equal(img.headers['X-Content-Type-Options'], 'nosniff');
  assert.ok(Buffer.isBuffer(img.body) && img.body.equals(PNG));

  const shop = makeRetailer(db, admin);
  const s = client(app);
  s.login(shop.email);
  assert.match(s.get('/shop').body, new RegExp(`<img src="/uploads/${p.image_path}"`));
  assert.match(s.get(`/products/${p.id}`).body, new RegExp(`/uploads/${p.image_path}`));
});

test('replacing and removing a photo deletes the old file', () => {
  const brand = makeBrand(db, admin);
  const c = client(app);
  c.login(brand.email);
  c.upload('/brand/products', productForm(), [{ field: 'image', filename: 'a.png', type: 'image/png', data: PNG }], { csrfFrom: '/brand/products/new' });
  const p = db.prepare("SELECT * FROM products WHERE sku = 'CU-1'").get();
  const first = p.image_path;
  c.upload(`/brand/products/${p.id}`, productForm(), [{ field: 'image', filename: 'b.jpg', type: 'image/jpeg', data: JPG }], { csrfFrom: `/brand/products/${p.id}/edit` });
  const second = db.prepare('SELECT image_path FROM products WHERE id = ?').get(p.id).image_path;
  assert.match(second, /\.jpg$/);
  assert.deepEqual(readdirSync(dir), [second]);
  assert.notEqual(first, second);
  // Saving without a new file keeps the photo
  c.upload(`/brand/products/${p.id}`, productForm({ stock: '30' }), [], { csrfFrom: `/brand/products/${p.id}/edit` });
  assert.equal(db.prepare('SELECT image_path FROM products WHERE id = ?').get(p.id).image_path, second);
  c.upload(`/brand/products/${p.id}`, productForm({ remove_image: '1' }), [], { csrfFrom: `/brand/products/${p.id}/edit` });
  assert.equal(db.prepare('SELECT image_path FROM products WHERE id = ?').get(p.id).image_path, null);
  assert.deepEqual(readdirSync(dir), []);
});

test('uploads reject non-images, oversize files, missing CSRF and other endpoints', () => {
  const brand = makeBrand(db, admin);
  const c = client(app);
  c.login(brand.email);
  let r = c.upload('/brand/products', productForm(), [{ field: 'image', filename: 'evil.png', type: 'image/png', data: Buffer.from('<html><script>alert(1)</script></html>') }], { csrfFrom: '/brand/products/new' });
  assert.equal(r.status, 400);
  assert.match(r.body, /JPG, PNG or WebP/);
  const big = Buffer.concat([PNG, Buffer.alloc(config.maxImageBytes, 0)]);
  r = c.upload('/brand/products', productForm({ sku: 'CU-2' }), [{ field: 'image', filename: 'big.png', type: 'image/png', data: big }], { csrfFrom: '/brand/products/new' });
  assert.equal(r.status, 400);
  assert.match(r.body, /under 2 MB/);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products').get().n, 0);

  // multipart is only accepted on product endpoints
  r = c.upload('/brand/settings', { tagline: 'x' }, [], { csrfFrom: '/brand/settings' });
  assert.equal(r.status, 415);
  // CSRF still enforced for multipart
  const raw = app({ method: 'POST', url: '/brand/products', headers: { host: 'localhost:3000', cookie: Object.entries(c.jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; '), 'content-type': 'multipart/form-data; boundary=Q' }, body: Buffer.from('--Q\r\nContent-Disposition: form-data; name="name"\r\n\r\nX\r\n--Q--\r\n'), ip: '1.1.1.1' });
  assert.equal(raw.status, 403);
});

test('upload route never serves anything outside the uploads folder', () => {
  const c = client(app);
  for (const u of ['/uploads/..%2f..%2fsrc%2fconfig.js', '/uploads/../../package.json', '/uploads/abc.png', '/uploads/' + 'a'.repeat(32) + '.svg', '/uploads/' + 'a'.repeat(32) + '.png']) {
    assert.equal(c.get(u).status, 404, u);
  }
});

test('photos survive a product validation error without leaving orphan files', () => {
  const brand = makeBrand(db, admin);
  const c = client(app);
  c.login(brand.email);
  const r = c.upload('/brand/products', productForm({ mrp: '100' }), [{ field: 'image', filename: 'a.png', type: 'image/png', data: PNG }], { csrfFrom: '/brand/products/new' });
  assert.equal(r.status, 400);
  assert.match(r.body, /below MRP/);
  assert.deepEqual(readdirSync(dir), []);
  void makeProduct;
});
