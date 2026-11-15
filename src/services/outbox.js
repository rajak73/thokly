// Delivers queued WhatsApp messages through a pluggable adapter, with retries and backoff.
import { config } from '../config.js';
import { clock, nowIso } from '../lib/dates.js';

const BACKOFF_MIN = [1, 5, 30, 120, 720];

export function adapterFor(cfg = config.whatsapp) {
  if (cfg.provider === 'off') return null;
  if (cfg.provider === 'webhook') {
    if (!cfg.webhook) throw new Error('THOKLY_WA_WEBHOOK is required when THOKLY_WA_PROVIDER=webhook');
    return async (msg) => {
      const res = await fetch(cfg.webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}) },
        body: JSON.stringify({ to: msg.to_phone, text: msg.body, id: msg.id }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`webhook responded ${res.status}`);
    };
  }
  return async (msg) => {
    console.log(`[whatsapp:log] to +${msg.to_phone}: ${msg.body.replace(/\n/g, ' ')}`);
  };
}

/** Send up to `limit` due messages. Returns { sent, failed, retried }. Safe to call repeatedly. */
export async function processOutbox(db, send = adapterFor(), { limit = 50 } = {}) {
  const out = { sent: 0, failed: 0, retried: 0 };
  if (!send) return out;
  const due = db.prepare("SELECT * FROM outbox WHERE status = 'queued' AND next_try_at <= ? ORDER BY id LIMIT ?").all(nowIso(), limit);
  for (const msg of due) {
    try {
      await send(msg);
      db.prepare("UPDATE outbox SET status = 'sent', sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?").run(nowIso(), msg.id);
      out.sent++;
    } catch (e) {
      const attempts = msg.attempts + 1;
      if (attempts >= BACKOFF_MIN.length) {
        db.prepare("UPDATE outbox SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?").run(attempts, String(e.message).slice(0, 300), msg.id);
        out.failed++;
      } else {
        const next = new Date(clock.now().getTime() + BACKOFF_MIN[attempts - 1] * 60_000).toISOString();
        db.prepare('UPDATE outbox SET attempts = ?, last_error = ?, next_try_at = ? WHERE id = ?').run(attempts, String(e.message).slice(0, 300), next, msg.id);
        out.retried++;
      }
    }
  }
  return out;
}

export function outboxStats(db) {
  const row = (s) => db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE status = ?').get(s).n;
  return { queued: row('queued'), sent: row('sent'), failed: row('failed') };
}

/** True when password-reset emails can actually be delivered. */
export const emailEnabled = (cfg = config.email) => ['resend', 'webhook', 'log'].includes(cfg.provider);

/** Email adapter: Resend's HTTP API, your own relay, or the console (development). */
export function emailAdapterFor(cfg = config.email) {
  if (cfg.provider === 'resend') {
    return async (m) => {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify({ from: cfg.from, to: [m.to_email], subject: m.subject, text: m.body }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`resend responded ${res.status}`);
    };
  }
  if (cfg.provider === 'webhook') {
    return async (m) => {
      const res = await fetch(cfg.webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}) },
        body: JSON.stringify({ to: m.to_email, from: cfg.from, subject: m.subject, text: m.body, id: m.id }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`email webhook responded ${res.status}`);
    };
  }
  if (cfg.provider === 'log') return async (m) => console.log(`[email:log] to ${m.to_email}: ${m.subject}`);
  return null;
}

export function queueEmail(db, to, subject, body) {
  const now = nowIso();
  db.prepare('INSERT INTO email_outbox (to_email, subject, body, next_try_at, created_at) VALUES (?, ?, ?, ?, ?)').run(to, subject, body, now, now);
}

/** Send due emails with the same retry schedule as WhatsApp. */
export async function processEmailOutbox(db, send = emailAdapterFor(), { limit = 50 } = {}) {
  const out = { sent: 0, failed: 0, retried: 0 };
  if (!send) return out;
  const due = db.prepare("SELECT * FROM email_outbox WHERE status = 'queued' AND next_try_at <= ? ORDER BY id LIMIT ?").all(nowIso(), limit);
  for (const m of due) {
    try {
      await send(m);
      db.prepare("UPDATE email_outbox SET status = 'sent', sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?").run(nowIso(), m.id);
      out.sent++;
    } catch (e) {
      const attempts = m.attempts + 1;
      if (attempts >= BACKOFF_MIN.length) {
        db.prepare("UPDATE email_outbox SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?").run(attempts, String(e.message).slice(0, 300), m.id);
        out.failed++;
      } else {
        db.prepare('UPDATE email_outbox SET attempts = ?, last_error = ?, next_try_at = ? WHERE id = ?').run(attempts, String(e.message).slice(0, 300), new Date(clock.now().getTime() + BACKOFF_MIN[attempts - 1] * 60_000).toISOString(), m.id);
        out.retried++;
      }
    }
  }
  return out;
}
