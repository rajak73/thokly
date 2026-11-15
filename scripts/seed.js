import { existsSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { seedDemo, DEMO_PASSWORD } from '../src/seed.js';
import { verifyPassword } from '../src/lib/auth.js';

const path = config.dbPath;
// Seeding replaces the database. Refuse when it holds real accounts (anything not using the demo password).
if (existsSync(path) && !process.argv.includes('--force')) {
  const old = new DatabaseSync(path, { readOnly: true });
  let users = [];
  try {
    users = old.prepare('SELECT email, password_hash FROM users').all();
  } catch {
    users = [];
  }
  old.close();
  const real = users.find((u) => !verifyPassword(DEMO_PASSWORD, u.password_hash));
  if (real) {
    console.error(`Not seeding: ${path} has real accounts (e.g. ${real.email}). Seeding would delete them. Use THOKLY_DB=<another file>, or add --force if you really mean it.`);
    process.exit(1);
  }
}
for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) rmSync(f);
const db = openDb(path);
seedDemo(db);
db.close();
console.log(`Seeded demo data into ${path}`);
console.log(`Demo logins (password "${DEMO_PASSWORD}"): shop@thokly.in · brand@thokly.in · admin@thokly.in`);
console.log('Start with "npm run demo" (THOKLY_DEMO=1). A non-demo server refuses to start while the demo admin password exists.');
