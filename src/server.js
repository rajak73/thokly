import http from 'node:http';
import { readFileSync, readdirSync, statSync, createReadStream, fstat } from 'node:fs';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { join, extname } from 'node:path';
import { config, productionConfigProblems } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { runDailyJobs } from './services/admin.js';
import { processOutbox, adapterFor, processEmailOutbox, emailAdapterFor } from './services/outbox.js';
import { verifyPassword } from './lib/auth.js';
import { DEMO_PASSWORD } from './seed.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

/** Static files are an exact-name whitelist built at startup: no path handling, no traversal, no directories. */
function loadStatic() {
  const files = new Map();
  for (const name of readdirSync(PUBLIC_DIR)) {
    const full = join(PUBLIC_DIR, name);
    if (statSync(full).isFile()) files.set(name, { body: readFileSync(full), type: TYPES[extname(name)] || 'application/octet-stream' });
  }
  return files;
}

function sendPlain(res, status, text) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(text);
}

/** Stream a file response (uploaded images) without blocking the event loop on a disk read. */
function sendFile(req, res, out, headers) {
  const stream = createReadStream(out.file);
  stream.once('error', (e) => {
    if (!res.headersSent) sendPlain(res, e.code === 'ENOENT' ? 404 : 500, e.code === 'ENOENT' ? 'Not found.' : 'Something went wrong. Please try again.');
    else res.destroy();
  });
  stream.once('open', (fd) => {
    fstat(fd, (err, st) => {
      if (err) {
        stream.destroy();
        sendPlain(res, 500, 'Something went wrong. Please try again.');
        return;
      }
      res.writeHead(out.status, { ...headers, 'Content-Length': String(st.size) });
      if (req.method === 'HEAD') {
        stream.destroy();
        res.end();
        return;
      }
      pipeline(stream, res, () => {});
    });
  });
}

/** A small friendly HTML page for a rejected (too-large) upload, with a back link and the limit. */
function sendTooLarge(res, maxBytes) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const mb = Math.round(Number(maxBytes || 0) / 1024 / 1024) || 3;
  const body = `<!doctype html><html lang="en-IN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>File too large \u00b7 Thokly</title><style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:32rem;margin:12vh auto;padding:0 16px;color:#22243a;background:#fff}a{color:#2f3aa5}</style></head><body><h1>That file is too large</h1><p>The photo you tried to upload is bigger than the ${mb}\u202fMB limit. Please pick a smaller photo (or let your phone shrink it) and try again.</p><p><a href="javascript:history.back()">\u2190 Go back</a></p></body></html>`;
  res.writeHead(413, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
  res.end(body);
}

/** Client IP: the socket address, or the right-most X-Forwarded-For hop when behind a trusted proxy. The right-most
 *  entry is the one the nearest (trusted) proxy appended; entries a client prepends sit to its left and are ignored. */
export function clientIp(req) {
  if (config.trustProxy) {
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((h) => h.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1].slice(0, 64);
  }
  return req.socket?.remoteAddress || '';
}

/** Refuse to run a non-demo server while an admin still has the published demo password. */
export function assertNoDemoAdmin(db) {
  if (config.demo) return;
  const admins = db.prepare("SELECT email, password_hash FROM users WHERE role = 'admin'").all();
  const weak = admins.filter((a) => verifyPassword(DEMO_PASSWORD, a.password_hash));
  if (weak.length) {
    throw new Error(
      `Refusing to start: admin account(s) ${weak.map((a) => a.email).join(', ')} still use the public demo password. ` +
        'Run "npm run create-admin -- <email>" to set a strong password, or start with THOKLY_DEMO=1 for a local demo.',
    );
  }
  if (!admins.length) console.warn('[thokly] No admin account yet. Create one with: npm run create-admin -- you@example.com');
}

export function createServer(handle) {
  const statics = loadStatic();
  const server = http.createServer((req, res) => {
    try {
      const url = req.url || '/';
      if (req.method === 'GET' || req.method === 'HEAD') {
        const path = url.split('?')[0];
        const name = path === '/favicon.ico' ? 'favicon.svg' : path.startsWith('/static/') ? path.slice('/static/'.length) : null;
        if (name !== null) {
          const f = statics.get(name);
          if (!f) return sendPlain(res, 404, 'Not found');
          res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
          return res.end(req.method === 'HEAD' ? undefined : f.body);
        }
      }

      const isMultipart = String(req.headers['content-type'] || '').toLowerCase().startsWith('multipart/form-data');
      // Problem reports carry up to 3 phone photos; every other upload is a single product photo or a CSV.
      // The 13 MB tier is allowed only when the cookie maps to a valid, unexpired session in the DB (checked before
      // buffering), so a forged or absent session cannot unlock it. Anonymous/invalid traffic gets the 3 MB cap.
      const issueUpload =
        /^\/orders\/\d+\/problem\/?$/.test(String(req.url || '').split('?')[0]) &&
        typeof handle.hasActiveSession === 'function' &&
        handle.hasActiveSession(req.headers.cookie);
      const limit = isMultipart ? (issueUpload ? config.maxIssueUploadBytes : config.maxUploadBytes) : config.maxFormBytes;
      if (Number(req.headers['content-length'] || 0) > limit) {
        sendTooLarge(res, limit);
        req.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      let aborted = false;
      req.on('data', (c) => {
        if (aborted) return;
        size += c.length;
        if (size > limit) {
          aborted = true;
          sendTooLarge(res, limit);
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('error', () => {
        aborted = true;
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const out = handle({ method: req.method, url, headers: req.headers, body: Buffer.concat(chunks), ip: clientIp(req) });
          const headers = { ...out.headers };
          if (out.cookies.length) headers['Set-Cookie'] = out.cookies;
          if (out.file) {
            sendFile(req, res, out, headers);
            return;
          }
          res.writeHead(out.status, headers);
          res.end(req.method === 'HEAD' ? undefined : out.body);
        } catch (e) {
          console.error('[thokly] request failed', e);
          sendPlain(res, 500, 'Something went wrong. Please try again.');
        }
      });
    } catch (e) {
      console.error('[thokly] request failed', e);
      sendPlain(res, 500, 'Something went wrong. Please try again.');
    }
  });
  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  return server;
}

export function startServer({ port = config.port, host = config.host, dbPath = config.dbPath } = {}) {
  const db = openDb(dbPath);
  assertNoDemoAdmin(db);
  const handle = createApp(db, { demo: config.demo });
  const server = createServer(handle);

  // Housekeeping: reminders, overdue flags, auto-delivery, stale orders. Idempotent; runs at start and hourly.
  const tick = () => {
    try {
      runDailyJobs(db);
    } catch (e) {
      console.error('[thokly] jobs failed', e);
    }
  };
  tick();
  const timer = setInterval(tick, 60 * 60 * 1000);
  timer.unref();
  const send = adapterFor();
  const sendEmail = emailAdapterFor();
  let sending = false;
  const outboxTimer = setInterval(async () => {
    if (sending) return;
    sending = true;
    try {
      await processOutbox(db, send);
      await processEmailOutbox(db, sendEmail);
    } catch (e) {
      console.error('[thokly] outbox failed', e);
    } finally {
      sending = false;
    }
  }, 60 * 1000);
  outboxTimer.unref();

  const shutdown = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  server.on('error', (e) => {
    console.error(`[thokly] Cannot listen on ${host}:${port}: ${e.code === 'EADDRINUSE' ? 'the port is already in use' : e.message}`);
    process.exit(1);
  });
  server.listen(port, host, () =>
    console.log(`Thokly running at http://${host}:${port}${config.demo ? ' (DEMO mode: demo logins shown, payments simulated)' : ''}`),
  );
  return { server, db };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // A real launch must not print placeholder GSTINs, bank details or grievance contacts: refuse to start until set.
  const problems = config.demo ? [] : await productionConfigProblems();
  if (problems.length) {
    const list = problems.map((p) => `  - ${p}`).join('\n');
    if (process.env.THOKLY_ALLOW_INCOMPLETE_CONFIG === '1') {
      console.warn(`[thokly] Running with incomplete settings (THOKLY_ALLOW_INCOMPLETE_CONFIG=1). Do not take real orders:\n${list}`);
    } else {
      console.error(`[thokly] Not starting: these settings are missing or invalid (see docs/LAUNCH.md):\n${list}\nFor a private trial run set THOKLY_ALLOW_INCOMPLETE_CONFIG=1, or use npm run demo.`);
      process.exit(78); // EX_CONFIG: the systemd unit does not restart on this code

    }
  }
  try {
    startServer();
  } catch (e) {
    console.error(e.message);
    process.exit(e.code === 'THOKLY_OLD_NODE' ? 78 : 1); // 78: the systemd unit does not restart-loop on a setup problem
  }
}
