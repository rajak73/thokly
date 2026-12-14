import { isIPv4, isIPv6 } from 'node:net';
import { clock } from './dates.js';

/**
 * The key a client IP is rate-limited under. One IPv6 subscriber usually holds a whole /64 and can
 * pick a fresh address per request, so IPv6 addresses are grouped by their /64 prefix; an
 * IPv4-mapped IPv6 address ("::ffff:1.2.3.4") counts as the IPv4 address. Use this for limits only;
 * logs and audit rows keep the full address.
 */
export function rateKey(ip) {
  let s = String(ip || '').trim();
  if (!s) return 'unknown';
  s = s.replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, ''); // [addr] and zone ids (fe80::1%eth0)
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  if (mapped && isIPv4(mapped[1])) return mapped[1];
  if (isIPv4(s)) return s;
  if (!isIPv6(s)) return s.slice(0, 64);
  const [head, tail] = s.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? [] : tail ? tail.split(':') : [];
  const width = (g) => (g.includes('.') ? 2 : 1); // an embedded IPv4 fills two groups
  const missing = 8 - [...h, ...t].reduce((n, g) => n + width(g), 0);
  const groups = tail === undefined ? h : [...h, ...Array(missing).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/**
 * Token bucket per key (e.g. client IP). Bounded memory: the least recently used keys are evicted,
 * never "clear everything" (which would let an attacker wipe all limits by flooding new keys).
 */
export class TokenBucket {
  constructor({ capacity, refillPerSec, maxKeys = 50_000 }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.maxKeys = maxKeys;
    this.buckets = new Map();
  }

  take(key, cost = 1) {
    const now = clock.now().getTime() / 1000;
    let b = this.buckets.get(key);
    if (b) {
      this.buckets.delete(key); // re-insert to mark as most recently used
      b.tokens = Math.min(this.capacity, b.tokens + (now - b.at) * this.refillPerSec);
      b.at = now;
    } else {
      b = { tokens: this.capacity, at: now };
    }
    const ok = b.tokens >= cost;
    if (ok) b.tokens -= cost;
    this.buckets.set(key, b);
    while (this.buckets.size > this.maxKeys) this.buckets.delete(this.buckets.keys().next().value);
    return ok;
  }
}
