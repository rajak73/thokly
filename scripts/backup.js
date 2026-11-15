// Consistent online backup of the SQLite database (safe while the server runs), keeping the newest 14.
// Usage: npm run backup            (cron it nightly, and copy data/backups off the machine)
// The copy is written as <name>.db.partial, checked (integrity and the orders table), and only then renamed to <name>.db,
// so an interrupted backup (killed, server rebooted, disk full) never looks like a finished one. Exit code 1 on any failure.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, statSync, statfsSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../src/config.js';

const KEEP = 14;
const DONE = /^thokly-(\d{8})-(\d{4,6})(?:-(\d+))?\.db$/; // a finished backup (yyyymmdd-hhmm[ss], -2 when two land in one second)
const LEFTOVER = /^thokly-.+\.db(\.partial|\.partial-journal|-journal)$/;
const STALE_MS = 60 * 60 * 1000; // a running backup keeps writing its files; one untouched for an hour belongs to a run that died
const MB = (bytes) => Math.ceil(bytes / 1024 / 1024);

const dir = process.env.THOKLY_BACKUP_DIR || join(dirname(config.dbPath), 'backups');
let partial = null;

/** Finished backups, oldest first (by the time in the name; "-2" sorts after its twin). An unfinished pre-fix copy has a -journal next to it. */
function finishedBackups(names) {
  const key = (f) => {
    const [, day, time, n] = f.match(DONE);
    return `${day}-${time.padEnd(6, '0')}-${String(n || 1).padStart(4, '0')}`;
  };
  const all = new Set(names);
  return names.filter((f) => DONE.test(f) && !all.has(`${f}-journal`)).sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

/** Remove what interrupted runs left behind: *.db.partial(-journal), and an old-style unfinished .db with its hot -journal. */
function removeLeftovers(now = Date.now()) {
  const names = readdirSync(dir);
  for (const f of names.filter((n) => LEFTOVER.test(n))) {
    try {
      if (now - statSync(join(dir, f)).mtimeMs < STALE_MS) continue;
      unlinkSync(join(dir, f));
      if (f.endsWith('.db-journal') && names.includes(f.slice(0, -'-journal'.length))) unlinkSync(join(dir, f.slice(0, -'-journal'.length)));
      console.log(`Removed an unfinished backup left by an earlier run: ${f.replace(/(-journal|\.partial-journal)$/, '')}`);
    } catch {
      /* already gone */
    }
  }
}

function freeBytes(path) {
  try {
    const s = statfsSync(path);
    return s.bavail * s.bsize;
  } catch {
    return Infinity;
  }
}

try {
  mkdirSync(dir, { recursive: true });
  removeLeftovers();
  // IST yyyymmdd-hhmmss: two backups in the same minute (an update right after another) must not collide.
  const stamp = new Date(Date.now() + 330 * 60_000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  let name = `thokly-${stamp}.db`;
  for (let n = 2; existsSync(join(dir, name)) || existsSync(join(dir, `${name}.partial`)); n++) name = `thokly-${stamp}-${n}.db`;
  const target = join(dir, name);
  const size = (p) => (existsSync(p) ? statSync(p).size : 0);
  const need = size(config.dbPath) + size(`${config.dbPath}-wal`) + 16 * 1024 * 1024;
  const free = freeBytes(dir);
  if (free < need) throw new Error(`not enough free disk space in ${dir}: the backup needs about ${MB(need)} MB, only ${MB(free)} MB is free. Free some space (docs/LAUNCH.md §4, "Disk full").`);

  partial = `${target}.partial`;
  const db = new DatabaseSync(config.dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(`VACUUM INTO '${partial.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  const check = new DatabaseSync(partial, { readOnly: true });
  let ok;
  let orders;
  try {
    ok = Object.values(check.prepare('PRAGMA integrity_check').get())[0];
    orders = check.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
  } finally {
    check.close();
  }
  if (ok !== 'ok') throw new Error(`the copy failed its integrity check (${ok})`);
  const fd = openSync(partial, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(partial, target);
  partial = null;
  try {
    const d = openSync(dir, 'r');
    try {
      fsyncSync(d);
    } finally {
      closeSync(d);
    }
  } catch {
    /* directory sync is best effort */
  }
  const done = finishedBackups(readdirSync(dir));
  for (const f of done.slice(0, Math.max(0, done.length - KEEP))) unlinkSync(join(dir, f));
  console.log(`Backup written: ${target} (${(statSync(target).size / 1024).toFixed(0)} KB, ${orders} orders, integrity ${ok})`);
} catch (e) {
  if (partial) {
    for (const f of [partial, `${partial}-journal`]) {
      try {
        unlinkSync(f);
      } catch {
        /* not created */
      }
    }
  }
  console.error(`Backup FAILED: ${e.message}`);
  process.exit(1);
}
