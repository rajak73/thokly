// Go-live kit: the founder's short form becomes the server settings and HTTPS config, checked by the app's rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, utimesSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseValues, checkLaunch, envFile, caddyFile } from '../scripts/launch-env.js';
import { makeGstin } from '../src/lib/gstin.js';

const form = `
# comment
SITE_DOMAIN=www.thokly-example.in
COMPANY_LEGAL_NAME=Thokly Commerce Private Limited
COMPANY_GSTIN=${makeGstin('29', 'AAICT1234K')}
COMPANY_ADDRESS=2nd Floor, 12 MG Road, Bengaluru 560001
COURT_CITY=Bengaluru
PAY_UPI_ID=thokly.collect@hdfcbank
PAY_ACCOUNT_NAME="Thokly Commerce Private Limited"
PAY_ACCOUNT_NUMBER=5020 0012 3456 78
PAY_IFSC=hdfc0001234
SUPPORT_WHATSAPP=98123 45678
SUPPORT_EMAIL=help@thokly-example.in
GRIEVANCE_NAME=A. Sharma
GRIEVANCE_EMAIL=grievance@thokly-example.in
GRIEVANCE_PHONE=+91 80 1234 5678
ADMIN_EMAIL=Founder@thokly-example.in
ADMIN_NAME=Raja
ADMIN_MOBILE=98765 43210
NET60=off
RESEND_API_KEY=re_test_123
EMAIL_FROM=Thokly <no-reply@thokly-example.in>
`;

test('a complete form passes the app’s own production checks and derives the rest', async () => {
  const r = await checkLaunch(parseValues(form));
  assert.deepEqual(r.problems, []);
  assert.equal(r.env.THOKLY_STATE_CODE, '29'); // from the GSTIN
  assert.equal(r.env.PUBLIC_URL, 'https://www.thokly-example.in');
  assert.equal(r.env.THOKLY_PAY_ACCOUNT_NO, '50200012345678');
  assert.equal(r.env.THOKLY_PAY_IFSC, 'HDFC0001234');
  assert.equal(r.env.THOKLY_SUPPORT_WA, '919812345678');
  assert.equal(r.env.THOKLY_EMAIL_PROVIDER, 'resend');
  assert.equal(r.env.THOKLY_WA_PROVIDER, 'off');
  assert.equal(r.env.THOKLY_NET60, 'off');
  assert.deepEqual(r.admin, { email: 'founder@thokly-example.in', name: 'Raja', mobile: '9876543210' });
  assert.equal(r.redirectFrom, 'thokly-example.in');
  const caddy = caddyFile(r);
  assert.match(caddy, /^thokly-example\.in \{\n\tredir https:\/\/www\.thokly-example\.in\{uri\} permanent/m);
  assert.match(caddy, /^www\.thokly-example\.in \{\n\tencode gzip\n\treverse_proxy 127\.0\.0\.1:3000/m);
  // The settings file reads back exactly (systemd and a shell both accept plain double-quoted values).
  assert.deepEqual(parseValues(envFile(r.env)), r.env);
});

test('an empty or wrong form names the form fields to fix, once each', async () => {
  const r = await checkLaunch(parseValues('SITE_DOMAIN=not a domain\nPAY_IFSC=ICIC0000000\nNET60=maybe\nADMIN_MOBILE=12345'));
  const text = r.problems.join('\n');
  for (const f of ['COMPANY_GSTIN is empty', 'PAY_UPI_ID is empty', 'GRIEVANCE_NAME is empty', 'ADMIN_EMAIL is empty']) assert.match(text, new RegExp(f));
  assert.match(text, /SITE_DOMAIN "not a domain" is not a domain name/);
  assert.match(text, /PAY_IFSC must be a real IFSC/);
  assert.match(text, /NET60 must be on or off/);
  assert.match(text, /ADMIN_MOBILE must be a 10-digit/);
  assert.doesNotMatch(text, /THOKLY_/); // the founder never sees internal setting names
  assert.equal(r.problems.length, new Set(r.problems).size);
  const bad = await checkLaunch({ ...parseValues(form), COMPANY_ADDRESS: 'Shop $1 "A"' });
  assert.match(bad.problems.join(), /COMPANY_ADDRESS contains a character/);
});

test('the command line checks a filled form and refuses to write settings from a bad one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thokly-golive-'));
  const good = join(dir, 'launch-values.env');
  writeFileSync(good, form);
  const ok = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/launch-env.js', 'check', good], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /All go-live values look right/);
  const env = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/launch-env.js', 'env', good], { encoding: 'utf8' });
  assert.match(env, /^THOKLY_GSTIN="29AAICT1234K1Z.?"$/m);
  // The untouched template is refused with a readable list.
  const tpl = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/launch-env.js', 'check', 'deploy/launch-values.example'], { encoding: 'utf8' });
  assert.equal(tpl.status, 1);
  assert.match(tpl.stderr, /COMPANY_GSTIN is empty/);
  const refused = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/launch-env.js', 'env', 'deploy/launch-values.example'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.ok(readFileSync('deploy/setup.sh', 'utf8').includes('launch-env.js" check'));
});

test('the release file holds the code and the deploy kit, never data or secrets, and replaces the older one', () => {
  const out = mkdtempSync(join(tmpdir(), 'thokly-release-'));
  writeFileSync(join(out, 'thokly-20200101-0000.tar.gz'), 'old'); // an earlier release: the docs' scp glob must match one file
  writeFileSync(join(out, 'notes.txt'), 'keep me');
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/release.js'], { encoding: 'utf8', env: { ...process.env, THOKLY_RELEASE_DIR: out } });
  assert.equal(run.status, 0, run.stderr);
  const files = readdirSync(out).sort();
  const tarballs = files.filter((f) => f.endsWith('.tar.gz'));
  assert.equal(tarballs.length, 1, files.join(', '));
  assert.match(tarballs[0], /^thokly-\d{8}-\d{4}\.tar\.gz$/);
  assert.ok(files.includes('notes.txt'), 'only older release files are removed');
  assert.match(run.stdout, /replaced thokly-20200101-0000\.tar\.gz/);
  const listing = execFileSync('tar', ['-tzf', join(out, tarballs[0])], { encoding: 'utf8' }).split('\n').filter(Boolean).map((f) => f.replace(/^\.\//, ''));
  for (const need of ['GO-LIVE.md', 'deploy/setup.sh', 'deploy/update.sh', 'deploy/restore.sh', 'deploy/launch-values.example', 'scripts/launch-env.js', 'src/server.js', 'docs/LAUNCH.md']) assert.ok(listing.includes(need), need);
  assert.deepEqual(listing.filter((f) => /^(data|snapshots|node_modules|release|\.claude)\/|launch-values\.env$|\.db(-wal|-shm)?$|(^|\/)\._/.test(f)), []);
});

test('the ops mobile is accepted the way Indians write it: +91, 91, a leading 0, spaces', async () => {
  const { deriveLaunch } = await import('../scripts/launch-env.js');
  for (const typed of ['9876501234', '+91 98765 01234', '919876501234', '098765 01234', '98765-01234']) {
    const d = deriveLaunch({ ...parseValues(form), ADMIN_MOBILE: typed });
    assert.equal(d.admin.mobile, '9876501234', typed);
    assert.deepEqual(d.problems, [], typed);
  }
  assert.match(deriveLaunch({ ...parseValues(form), ADMIN_MOBILE: '12345' }).problems.join(' '), /ADMIN_MOBILE/);
});

test('a database left one step ahead by a rolled-back update still opens, with a clear warning', async (t) => {
  const { openDb, DATA_VERSION } = await import('../src/db.js');
  const dir = mkdtempSync(join(tmpdir(), 'thokly-dv-'));
  const path = join(dir, 'thokly.db');
  let db = openDb(path);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, DATA_VERSION, 'a new database gets every data fix; bump DATA_VERSION with a new one');
  db.exec(`PRAGMA user_version = ${DATA_VERSION + 1}`);
  db.close();
  const warn = t.mock.method(console, 'warn', () => {});
  db = openDb(path);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);
  db.close();
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /upgraded by a newer version of Thokly \(data version 5; this version knows up to 4\).*backup taken just before/);
});

test('a backup is written as .partial, checked, then renamed; a failed or interrupted one never looks finished', async () => {
  const { openDb } = await import('../src/db.js');
  const dir = mkdtempSync(join(tmpdir(), 'thokly-backup-'));
  const dbPath = join(dir, 'thokly.db');
  openDb(dbPath).close();
  const bdir = join(dir, 'backups');
  mkdirSync(bdir);
  const run = (env = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/backup.js'], { encoding: 'utf8', env: { ...process.env, THOKLY_DB: dbPath, THOKLY_BACKUP_DIR: bdir, ...env } });
  // Left by runs that died two hours ago: new-style partial files, and an old-style unfinished .db next to its hot journal.
  const twoHoursAgo = Date.now() / 1000 - 7200;
  for (const f of ['thokly-20200101-000000.db.partial', 'thokly-20200101-000000.db.partial-journal', 'thokly-20200102-000000.db', 'thokly-20200102-000000.db-journal']) {
    writeFileSync(join(bdir, f), 'x');
    utimesSync(join(bdir, f), twoHoursAgo, twoHoursAgo);
  }
  writeFileSync(join(bdir, 'thokly-20200103-000000.db.partial'), 'x'); // fresh: could belong to a backup running right now
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  const written = ok.stdout.match(/^Backup written: (.*\.db) \(\d+ KB, 0 orders, integrity ok\)$/m); // deploy/update.sh parses this line
  assert.ok(written, ok.stdout);
  assert.deepEqual(readdirSync(bdir).sort(), [basename(written[1]), 'thokly-20200103-000000.db.partial'].sort());
  // Retention keeps the newest 14 finished backups (old hhmm names included); partial files are never counted.
  for (let d = 1; d <= 15; d++) writeFileSync(join(bdir, `thokly-201901${String(d).padStart(2, '0')}-0000.db`), 'old');
  const again = run();
  assert.equal(again.status, 0, again.stderr);
  const finished = readdirSync(bdir).filter((f) => f.endsWith('.db'));
  assert.equal(finished.length, 14);
  assert.ok(finished.includes(basename(written[1])) && finished.includes('thokly-20190115-0000.db') && !finished.includes('thokly-20190103-0000.db'), finished.join());
  assert.ok(readdirSync(bdir).includes('thokly-20200103-000000.db.partial'));
  // A failure (here: the file is not a database) exits 1 and leaves nothing new behind.
  writeFileSync(join(dir, 'garbage.db'), 'not a database '.repeat(500));
  const before = readdirSync(bdir).sort();
  const bad = run({ THOKLY_DB: join(dir, 'garbage.db') });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^Backup FAILED: /m);
  assert.deepEqual(readdirSync(bdir).sort(), before);
});

test('the HTTPS config answers on both names: the other one redirects to the address in the form', async () => {
  const { deriveLaunch } = await import('../scripts/launch-env.js');
  const caddy = (site) => caddyFile(deriveLaunch({ ...parseValues(form), SITE_DOMAIN: site }));
  assert.match(caddy('thokly-example.in'), /^www\.thokly-example\.in \{\n\tredir https:\/\/thokly-example\.in\{uri\} permanent\n\}\n\nthokly-example\.in \{\n\tencode gzip/m);
  assert.match(caddy('thokly.co.in'), /^www\.thokly\.co\.in \{\n\tredir https:\/\/thokly\.co\.in\{uri\} permanent/m);
  assert.match(caddy('www.thokly-example.in'), /^thokly-example\.in \{\n\tredir https:\/\/www\.thokly-example\.in\{uri\} permanent/m);
  assert.doesNotMatch(caddy('shop.thokly-example.in'), /redir/); // a subdomain has no www twin
});

test('the deploy scripts parse, and every command in the founder docs pastes cleanly into a Mac terminal', () => {
  for (const f of ['deploy/setup.sh', 'deploy/update.sh', 'deploy/restore.sh']) {
    const r = spawnSync('bash', ['-n', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
  // macOS zsh does not treat "# ..." as a comment when pasted: the words would become arguments of the command.
  for (const doc of ['GO-LIVE.md', 'docs/LAUNCH.md']) {
    const lines = (readFileSync(doc, 'utf8').match(/```[a-z]*\n[\s\S]*?```/g) || []).flatMap((b) => b.split('\n').slice(1, -1));
    assert.ok(lines.length > 5, doc);
    for (const line of lines) assert.doesNotMatch(line, /(^|\s)#/, `${doc}: ${line.trim()}`);
  }
});

test('the optional form keys reach the settings, and a mistyped SAC code or terms version is caught', async () => {
  const { deriveLaunch } = await import('../scripts/launch-env.js');
  const d = deriveLaunch({ ...parseValues(form), RESEND_API_KEY: '', COMMISSION_SAC: '998311', TERMS_VERSION: '2027-01', EMAIL_WEBHOOK: 'https://relay.example.in/mail' });
  assert.deepEqual(d.problems, []);
  assert.equal(d.env.THOKLY_COMMISSION_SAC, '998311');
  assert.equal(d.env.THOKLY_TERMS_VERSION, '2027-01');
  assert.equal(d.env.THOKLY_EMAIL_PROVIDER, 'webhook');
  const empty = deriveLaunch({ ...parseValues(form), COMMISSION_SAC: '', TERMS_VERSION: '' });
  assert.equal(empty.env.THOKLY_COMMISSION_SAC, '998599');
  assert.equal(empty.env.THOKLY_TERMS_VERSION, '2026-11');
  const bad = deriveLaunch({ ...parseValues(form), COMMISSION_SAC: '12', TERMS_VERSION: 'next year' }).problems.join(' ');
  assert.match(bad, /COMMISSION_SAC "12"/);
  assert.match(bad, /TERMS_VERSION "next year"/);
});

test('the Node minimum (first Node 22 with SQLite fts5) is the same in package.json, deploy/setup.sh and the app', async () => {
  const { NODE_MIN } = await import('../src/db.js');
  const [maj, min] = NODE_MIN.split('.').map(Number);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.engines.node, `>=${NODE_MIN}`);
  const setup = readFileSync(new URL('../deploy/setup.sh', import.meta.url), 'utf8');
  assert.ok(setup.includes(`a>${maj}||(a===${maj}&&b>=${min})`), 'setup.sh node_ok uses the same minimum');
  assert.ok(setup.includes(`Node.js ${NODE_MIN} or newer`));
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.ok(ci.includes(`'${NODE_MIN}'`), 'CI tests the minimum version');
});
