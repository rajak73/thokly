// Create (or reset) an admin account with a strong random password, printed once.
// Usage: npm run create-admin -- ops@yourcompany.in "Ops Team" [10-digit mobile for WhatsApp alerts]
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { hashPassword, randomToken } from '../src/lib/auth.js';
import { createAdmin } from '../src/services/accounts.js';

const email = String(process.argv[2] || '').trim().toLowerCase();
const name = String(process.argv[3] || 'Thokly Ops').trim();
const phone = String(process.argv[4] || '').replace(/\D/g, '').replace(/^(?:91|0)(?=\d{10}$)/, '');
if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || (phone && !/^[6-9]\d{9}$/.test(phone))) {
  console.error('Usage: npm run create-admin -- <email> [name] [10-digit mobile]');
  process.exit(1);
}
const db = openDb(config.dbPath);
const password = randomToken(15);
const existing = db.prepare('SELECT id, role FROM users WHERE email = ?').get(email);
if (existing && existing.role !== 'admin') {
  console.error(`${email} belongs to a ${existing.role} account; use a different email for admin.`);
  process.exit(1);
}
if (existing) {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), existing.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id);
  console.log(`Password reset for admin ${email}.`);
} else {
  const id = createAdmin(db, { email, name, password });
  // With a mobile number (and WhatsApp opted in), ops alerts such as "Call …" and new payment reports reach WhatsApp too.
  if (phone) db.prepare('UPDATE users SET phone = ?, wa_opt_in = 1, wa_opt_in_at = ? WHERE id = ?').run(phone, new Date().toISOString(), id);
  console.log(`Admin ${email} created${phone ? ` (WhatsApp alerts to +91 ${phone})` : ''}.`);
}
console.log(`Password (shown once, store it in your password manager): ${password}`);
db.close();
