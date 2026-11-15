// Full-text product search (FTS5) with synonym expansion and a safe fallback.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, makeAdmin, makeBrand, makeProduct } from './helpers.js';
import { listProducts, parseFilters } from '../src/services/catalog.js';

let db, admin;
beforeEach(() => {
  db = freshDb();
  admin = makeAdmin(db);
});
const search = (q) => listProducts(db, parseFilters(new URLSearchParams({ q }))).rows.map((r) => r.name);

test('search: word prefixes, synonyms, SKU and brand name; odd input never errors', () => {
  const brand = makeBrand(db, admin, { min: 1000, name: 'Neel Pottery' });
  makeProduct(db, brand, { name: 'Blue glazed tea cups', sku: 'NP-CUP-01' });
  makeProduct(db, brand, { name: 'Terracotta lamp', sku: 'NP-DIYA-02', description: 'Hand-thrown clay' });
  assert.deepEqual(search('glaz'), ['Blue glazed tea cups']);
  assert.deepEqual(search('chai cups'), ['Blue glazed tea cups']); // chai → tea
  assert.deepEqual(search('diya'), ['Terracotta lamp']); // synonym and SKU
  assert.deepEqual(search('np-cup'), ['Blue glazed tea cups']);
  assert.equal(search('neel').length, 2); // brand name
  assert.deepEqual(search('clay lamp'), ['Terracotta lamp']);
  for (const odd of ['"', 'AND', 'cup*', '(tea', 'NEAR(', '-', '^cups', 'a:b']) assert.doesNotThrow(() => search(odd), odd);
  // Edits are re-indexed.
  const p = db.prepare("SELECT id FROM products WHERE name = 'Terracotta lamp'").get();
  db.prepare("UPDATE products SET name = 'Brass diya stand' WHERE id = ?").run(p.id);
  assert.deepEqual(search('brass'), ['Brass diya stand']);
  assert.deepEqual(search('terracotta'), []);
});
