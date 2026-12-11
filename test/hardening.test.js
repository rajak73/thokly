// Hardening: reset links from PUBLIC_URL only, IPv6 rate-limit keys, streamed image responses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createServer } from '../src/server.js';
import { rateKey, TokenBucket } from '../src/lib/ratelimit.js';
import { loginThrottled, recordLoginFailure, clearLoginFailures } from '../src/lib/auth.js';
import { freshDb, makeAdmin, makeRetailer, client } from './helpers.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

function resetMailBody(publicUrl, host) {
  const db = freshDb();
  const admin = makeAdmin(db);
  const shop = makeRetailer(db, admin);
  const before = config.email.provider;
  config.email.provider = 'log';
  try {
    const c = client(createApp(db, { demo: false, publicUrl }), { host });
    c.post('/forgot', { email: shop.email }, { csrfFrom: '/forgot' });
    return db.prepare('SELECT body FROM email_outbox').get()?.body || '';
  } finally {
    config.email.provider = before;
  }
}

test('password reset links never use the request Host header', () => {
  const body = resetMailBody('https://thokly.example.in', 'evil.example');
  assert.match(body, /https:\/\/thokly\.example\.in\/reset\/[A-Za-z0-9_-]+/);
  assert.doesNotMatch(body, /evil\.example/);

  // Without PUBLIC_URL (demo/dev) the link points at this machine, still not at the Host header.
  const dev = resetMailBody('', 'evil.example');
  assert.match(dev, new RegExp(`http://localhost:${config.port}/reset/`));
  assert.doesNotMatch(dev, /evil\.example/);
});

test('rateKey: IPv4 as is, IPv4-mapped as IPv4, IPv6 grouped by /64', () => {
  assert.equal(rateKey('203.0.113.7'), '203.0.113.7');
  assert.equal(rateKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(rateKey('2001:db8:85a3:12:aaaa:bbbb:cccc:dddd'), '2001:db8:85a3:12::/64');
  assert.equal(rateKey('2001:0DB8:85a3:0012::1'), '2001:db8:85a3:12::/64');
  assert.equal(rateKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(rateKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(rateKey(''), 'unknown');
  const bucket = new TokenBucket({ capacity: 2, refillPerSec: 0 });
  assert.deepEqual([1, 2, 3].map((i) => bucket.take(rateKey(`2001:db8:1:2::${i}`))), [true, true, false]);
});

test('login throttle: rotating addresses inside one IPv6 /64 does not reset the per-IP count', () => {
  const email = 'rotate@example.in';
  try {
    for (let i = 1; i <= 8; i++) recordLoginFailure(`2001:db8:aa:bb::${i.toString(16)}`, email);
    assert.equal(loginThrottled('2001:db8:aa:bb::9999', email), 'ip');
    assert.equal(loginThrottled('2001:db8:aa:bc::1', email), null, 'another /64 is not throttled by this one');
  } finally {
    clearLoginFailures('2001:db8:aa:bb::1', email);
  }
});

test('product photos are streamed by the HTTP server (GET and HEAD), with Content-Length', async () => {
  const saved = config.uploadsDir;
  const dir = mkdtempSync(join(tmpdir(), 'thokly-stream-'));
  config.uploadsDir = dir;
  const name = `${'a'.repeat(32)}.png`;
  writeFileSync(join(dir, name), PNG);
  const server = createServer(createApp(freshDb(), { demo: false }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/uploads/${name}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('content-length'), String(PNG.length));
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(PNG));
    const head = await fetch(`${base}/uploads/${name}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(PNG.length));
    const missing = await fetch(`${base}/uploads/${'b'.repeat(32)}.png`);
    assert.equal(missing.status, 404);
    await missing.arrayBuffer();
  } finally {
    await new Promise((r) => server.close(r));
    config.uploadsDir = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
