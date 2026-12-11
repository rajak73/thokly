import { randomBytes, scryptSync, timingSafeEqual, createHash, createHmac } from 'node:crypto';
import { config } from '../config.js';
import { clock, addDays, nowIso } from './dates.js';
import { rateKey } from './ratelimit.js';

const SCRYPT_N = 16384;

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, 64, { N: SCRYPT_N });
  return `scrypt$${SCRYPT_N}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const salt = Buffer.from(parts[2], 'base64');
  const expected = Buffer.from(parts[3], 'base64');
  const actual = scryptSync(String(password), salt, expected.length, { N });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** Sessions are stored by SHA-256 of the cookie token, so a DB leak does not leak live sessions. */
export function createSession(db, userId) {
  const token = randomToken();
  const now = clock.now();
  db.prepare('INSERT INTO sessions (token_hash, user_id, csrf, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
    sha256(token),
    userId,
    randomToken(24),
    addDays(now, config.sessionDays).toISOString(),
    now.toISOString(),
  );
  return token;
}

export function loadSession(db, token) {
  if (!token) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha256(token));
  if (!s) return null;
  if (s.expires_at <= nowIso()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(s.token_hash);
    return null;
  }
  return s;
}

export function destroySession(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

// "Known device" marker: a cookie set after a successful login. It is an HMAC of the lower-cased email with a
// per-process secret (optionally pinned by THOKLY_SECRET so it survives restarts), so it cannot be forged without
// a prior successful login. A known device may log in with the correct password even while an account is under a
// distributed lockout attack (it still obeys the per-(ip,email) cap, so it cannot itself be used to brute force).
const KD_SECRET = process.env.THOKLY_SECRET ? Buffer.from(String(process.env.THOKLY_SECRET)) : randomBytes(32);
export function knownDeviceToken(email) {
  return createHmac('sha256', KD_SECRET).update(String(email || '').toLowerCase()).digest('base64url');
}
export function isKnownDevice(email, token) {
  if (!token || typeof token !== 'string') return false;
  const expected = knownDeviceToken(email);
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// In-memory login throttle (per process):
//  - 8 failures / 15 min per (ip, email): stops a single client guessing one account
//  - 30 failures / 15 min per email from any IP: stops distributed guessing on one account
// Bounded memory with oldest-first eviction (never a full clear, which would reset every lockout).
const attempts = new Map();
const WINDOW_MS = 15 * 60_000;
const MAX_FAILS = 8;
const MAX_FAILS_ACCOUNT = 30;
const MAX_KEYS = 50_000;

function current(key) {
  const rec = attempts.get(key);
  if (!rec) return null;
  if (clock.now().getTime() - rec.first > WINDOW_MS) {
    attempts.delete(key);
    return null;
  }
  return rec;
}

function bump(key) {
  const now = clock.now().getTime();
  const rec = current(key);
  attempts.delete(key);
  attempts.set(key, rec ? { first: rec.first, count: rec.count + 1 } : { first: now, count: 1 });
  while (attempts.size > MAX_KEYS) attempts.delete(attempts.keys().next().value);
}

/** Returns null when allowed, or a reason string when throttled. A known device skips the per-account cap only. */
export function loginThrottled(ip, email, { knownDevice = false } = {}) {
  if ((current(`ip:${rateKey(ip)}|${email}`)?.count || 0) >= MAX_FAILS) return 'ip';
  if (!knownDevice && (current(`acct:${email}`)?.count || 0) >= MAX_FAILS_ACCOUNT) return 'account';
  return null;
}

export function recordLoginFailure(ip, email) {
  bump(`ip:${rateKey(ip)}|${email}`);
  bump(`acct:${email}`);
}

export function clearLoginFailures(ip, email) {
  attempts.delete(`ip:${rateKey(ip)}|${email}`);
  attempts.delete(`acct:${email}`);
}
