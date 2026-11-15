import { clock } from './dates.js';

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
