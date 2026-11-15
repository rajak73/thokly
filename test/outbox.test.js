import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { clock } from '../src/lib/dates.js';
import { notify, setWhatsAppOptIn } from '../src/services/accounts.js';
import { processOutbox, outboxStats } from '../src/services/outbox.js';
import { freshDb, makeAdmin, makeRetailer, client, appFor } from './helpers.js';

let db, admin;
beforeEach(() => {
  clock.set('2026-11-01T05:00:00Z');
  db = freshDb();
  admin = makeAdmin(db);
});
afterEach(() => clock.set(null));

test('WhatsApp is opt-in: nothing is queued without consent', () => {
  const shop = makeRetailer(db, admin);
  notify(db, shop.id, 'Hello');
  assert.equal(outboxStats(db).queued, 0);
  setWhatsAppOptIn(db, shop.id, true);
  notify(db, shop.id, 'Your order shipped', '/orders/1');
  const row = db.prepare('SELECT * FROM outbox').get();
  assert.equal(row.to_phone, '919123456789');
  assert.match(row.body, /^Thokly: Your order shipped/);
});

test('outbox delivers, retries with backoff, and gives up after 5 attempts', async () => {
  const shop = makeRetailer(db, admin);
  setWhatsAppOptIn(db, shop.id, true);
  notify(db, shop.id, 'One');
  notify(db, shop.id, 'Two');
  const sent = [];
  let r = await processOutbox(db, async (m) => sent.push(m.body));
  assert.deepEqual(r, { sent: 2, failed: 0, retried: 0 });
  assert.equal(sent.length, 2);
  notify(db, shop.id, 'Three');
  const boom = async () => {
    throw new Error('provider down');
  };
  r = await processOutbox(db, boom);
  assert.equal(r.retried, 1);
  assert.equal((await processOutbox(db, boom)).retried, 0); // not due yet (backoff)
  for (let i = 0; i < 6; i++) {
    clock.set(new Date(clock.now().getTime() + 13 * 3600_000));
    await processOutbox(db, boom);
  }
  assert.equal(outboxStats(db).failed, 1);
});

test('signup opt-in checkbox is unticked by default and toggles from the notifications page', () => {
  const app = appFor(db);
  const c = client(app);
  assert.doesNotMatch(c.get('/signup/retailer').body, /name="wa_opt_in" value="1" checked/);
  const shop = makeRetailer(db, admin);
  c.login(shop.email);
  c.post('/account/whatsapp', { on: '1' }, { csrfFrom: '/notifications' });
  assert.equal(db.prepare('SELECT wa_opt_in FROM users WHERE id = ?').get(shop.id).wa_opt_in, 1);
  c.post('/account/whatsapp', { on: '0' }, { csrfFrom: '/notifications' });
  assert.equal(db.prepare('SELECT wa_opt_in FROM users WHERE id = ?').get(shop.id).wa_opt_in, 0);
});
