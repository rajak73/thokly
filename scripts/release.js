// Build the file to upload to the server: release/thokly-<date>.tar.gz (code, docs and deploy kit; never data or secrets).
// Usage: npm run release
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = process.env.THOKLY_RELEASE_DIR || join(root, 'release');
const stamp = new Date(Date.now() + 330 * 60_000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13); // IST yyyymmdd-hhmm
mkdirSync(dir, { recursive: true });
// Keep only the newest release here, so "scp release/thokly-*.tar.gz" always sends exactly one file.
const older = readdirSync(dir).filter((f) => /^thokly-\d{8}-\d{4}\.tar\.gz$/.test(f));
for (const f of older) unlinkSync(join(dir, f));
const name = `thokly-${stamp}.tar.gz`;
const out = join(dir, name);
// The database, uploads, demo snapshots and the founder's filled-in values (secrets) never leave this machine.
const exclude = ['./data', './snapshots', './node_modules', './release', './.claude', './.git', './.github', './launch-values.env', '*.db', '*.db-wal', '*.db-shm', '.DS_Store'];
execFileSync('tar', ['--no-xattrs', '-czf', out, ...exclude.flatMap((p) => ['--exclude', p]), '-C', root, '.'], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } }); // no macOS ._ files
const listing = execFileSync('tar', ['-tzf', out], { encoding: 'utf8' }).split('\n').filter(Boolean);
const leaked = listing.filter((f) => /(^|\/)(data\/|\.git\/|launch-values\.env$)|\.db$/.test(f));
if (leaked.length) {
  console.error(`Refusing: the release contains data or secrets: ${leaked.join(', ')}`);
  process.exit(1);
}
const sha = createHash('sha256').update(readFileSync(out)).digest('hex');
console.log(`Release: ${out}${older.length ? `  (replaced ${older.join(', ')})` : ''}
  ${(statSync(out).size / 1024).toFixed(0)} KB, ${listing.length} entries, sha256 ${sha}
Send it to the server (see GO-LIVE.md):
  scp ${out} root@YOUR-SERVER-IP:~/thokly.tar.gz
On the server:
  rm -rf ~/thokly-release && mkdir ~/thokly-release && tar -xzf ~/thokly.tar.gz -C ~/thokly-release && cd ~/thokly-release
  sudo bash deploy/setup.sh ~/launch-values.env      (first time)
  sudo bash deploy/update.sh                          (every later release)`);
