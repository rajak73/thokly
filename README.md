# Thokly

Wholesale marketplace for India's independent shops. A Faire-style model for India:
- Shops buy from small Indian brands with **low minimums**, **Net 60 terms** and **free returns on first orders**.
- Brands get **paid on delivery**, with **0% commission** on shops they bring themselves.

Product spec: [docs/PRODUCT.md](docs/PRODUCT.md)

## Run it

Requires Node.js 22.16+ (tested on 22.16 and 22.23; 22.16 is the first Node 22 whose built-in SQLite has the full-text search that product search uses). There are **no npm dependencies**: it uses only Node's built-in `http`, `node:sqlite`, `crypto` and `node:test`.

```bash
npm run demo     # seeds data/demo.db with demo data and starts in DEMO mode (payments simulated)
npm test         # unit, flow, HTTP, security, compliance and upload tests
```

Production: follow **docs/LAUNCH.md** (server setup, `/etc/thokly.env` from `deploy/thokly.env.example`, systemd, Caddy, backups). In short:

```bash
npm run create-admin -- ops@yourcompany.in "Ops Team" 98XXXXXXXX   # prints a strong password once
npm start   # with every setting from deploy/thokly.env.example in the environment
```

A non-demo server refuses to start while a required setting is missing or a placeholder (it lists them), or while any admin still has the public demo password. `THOKLY_ALLOW_INCOMPLETE_CONFIG=1` allows a private trial run.

Backups: `npm run backup` writes a consistent snapshot to `data/backups/` (safe while the server runs) and keeps the newest 14. It writes `<name>.db.partial`, checks it, and only then renames it, so an interrupted backup never looks finished (exit code 1 on any failure). Run it nightly from cron and copy the folder off the machine. Restore on the server: `sudo bash /opt/thokly/deploy/restore.sh` (docs/LAUNCH.md §4).

Demo logins (password `thokly123`):

| Role | Email |
|---|---|
| Shop (The Gift Box, Pune) | `shop@thokly.in` |
| Brand (Indigo Loom, Jaipur) | `brand@thokly.in` |
| Admin / ops | `admin@thokly.in` |

Environment variables:

| Variable | Purpose |
|---|---|
| `PORT`, `HOST` | Listen address (default `127.0.0.1:3000`) |
| `THOKLY_DB`, `THOKLY_UPLOADS` | SQLite file and product-photo folder |
| `PUBLIC_URL` | Canonical URL (invite, password-reset and WhatsApp links, Origin checks; links are never built from the request's Host header). An `https://` URL also turns on Secure/`__Host-` cookies and HSTS |
| `SECURE_COOKIES=1` | Force Secure/`__Host-` cookies and HSTS without an `https://` `PUBLIC_URL` (default: off) |
| `TRUST_PROXY=1` | Behind a reverse proxy: use X-Forwarded-For/Host |
| `THOKLY_DEMO=1` | Demo mode: demo logins on the landing page, simulated payments |
| `THOKLY_SIMULATE_PAYMENTS=0/1` | Override payment simulation |
| `THOKLY_PAY_UPI`, `THOKLY_PAY_ACCOUNT_NAME`, `THOKLY_PAY_ACCOUNT_NO`, `THOKLY_PAY_IFSC` | Where shops pay in production mode |
| `THOKLY_SUPPORT_WA`, `THOKLY_SUPPORT_EMAIL` | Support contacts shown everywhere |
| `THOKLY_WA_PROVIDER` (`off`/`webhook`; `log` for development), `THOKLY_WA_WEBHOOK`, `THOKLY_WA_TOKEN` | WhatsApp delivery (webhook to your Gupshup/Interakt/Meta relay). The default is `log`, which only prints messages to the server log; a non-demo server refuses to start with it, so set `off` or `webhook` |
| `THOKLY_LEGAL_NAME`, `THOKLY_ADDRESS`, `THOKLY_GSTIN`, `THOKLY_STATE_CODE`, `THOKLY_COMMISSION_SAC`, `THOKLY_JURISDICTION` | Company details on legal pages and commission invoices |
| `THOKLY_GRIEVANCE_NAME`, `THOKLY_GRIEVANCE_EMAIL`, `THOKLY_GRIEVANCE_PHONE` | Grievance officer (DPDP / IT Rules) |
| `THOKLY_NET60` (`on`/`off`) | Net 60 credit; `off` sells Pay now only and removes credit promises from every page |
| `THOKLY_TERMS_VERSION` | Terms version recorded with each sign-up; change it when the Terms change (on a server set up with `deploy/setup.sh`: `TERMS_VERSION` in `launch-values.env`, then run the setup again) |
| `THOKLY_BACKUP_DIR` | Where `npm run backup` writes (default `data/backups`) |
| `THOKLY_RELEASE_DIR` | Where `npm run release` writes the upload tarball (default `release`) |
| `THOKLY_EMAIL_PROVIDER` (`off`/`resend`/`webhook`), `THOKLY_EMAIL_KEY`, `THOKLY_EMAIL_FROM`, `THOKLY_EMAIL_WEBHOOK` | Self-service password-reset emails |
| `THOKLY_SECRET` | Optional. Pins the "known device" login cookie secret so restarts don't reset it (random per process when unset). Generate with `openssl rand -base64 32` |
| `THOKLY_ALLOW_INCOMPLETE_CONFIG=1` | Start without the full production settings (private trials only) |

## What's inside

```
src/
  config.js          business rules (commission, TCS/TDS, Net 60, credit, returns, GST slabs)
  db.js              SQLite schema + transaction helper
  seed.js            demo data (brands, shops, orders in every state)
  lib/money.js       paise arithmetic, GST (CGST/SGST vs IGST), payout deductions, margin
  lib/gstin.js       GSTIN checksum + state codes, Udyam format
  lib/dates.js       IST display, Indian financial year, test clock
  lib/auth.js        scrypt passwords, hashed sessions, login throttling
  lib/html.js        auto-escaping templates
  lib/csv.js         CSV export with a spreadsheet formula-injection guard
  lib/csvparse.js    CSV parser (bulk product import)
  lib/multipart.js   multipart/form-data parser (photo and CSV uploads)
  lib/einvoice.js    reads pasted e-invoice (IRP) data and checks its signed QR code
  lib/qr.js          QR code encoder (UPI and e-invoice QR codes)
  lib/ratelimit.js   token-bucket rate limits, IPv6 grouped by /64
  services/          accounts, catalog (FTS5 search, photos, CSV import), cart, orders, credit, collections,
                     ledger (credit notes, refunds), returns, issues, claims ("I've paid"), references (bank UTRs),
                     commission, reports, picks (curated collections), outbox (WhatsApp and email delivery),
                     admin (jobs, metrics, payouts), errors
  views/             server-rendered pages (retailer, brand, admin, invoice)
  app.js             router, sessions, CSRF, role guards, flash messages
  server.js          node:http adapter, static files, hourly housekeeping
public/              styles.css (mobile-first), app.js (progressive enhancement only)
scripts/             seed.js, snapshots.js (render pages to HTML for review), create-admin.js, backup.js,
                     launch-env.js (go-live form → settings; `npm run preflight`), release.js (`npm run release`)
test/                money, flows (full order lifecycle), ledger (credits, refunds, statement), compliance (GST),
                     search, http (auth, CSRF, IDOR, XSS) and more: `npm test`
deploy/              setup.sh, update.sh, restore.sh, systemd unit, Caddyfile, backup cron, settings templates
docs/                PRODUCT.md (product spec), LAUNCH.md (deployment background and ops)
```

### Money rules (defaults)
- Commission is 15% of goods value (Thokly Direct: 0% on Pay now, 3% on Net 60), plus 18% GST on the commission.
- TCS is 0.5% (GST s.52) and TDS is 0.1% (s.194-O).
- Brand payout = invoice total − the deductions above.
- The GST invoice is issued by the brand at dispatch. Invoice numbers are ≤16 characters and unique per financial year.
- The Net 60 clock starts at shipment. Credit is reserved at checkout, released on decline or cancel, and grows 10% after qualifying on-time payments (see docs/PRODUCT.md §4).
- Credit notes are capped at what is still uncredited. Overpaid money first pays the shop's other open invoices; the rest becomes a refund in the ops queue (`/admin/refunds`), sent by bank transfer with its UTR recorded.

### Production checklist
**To go live, follow GO-LIVE.md**: fill in one form (`deploy/launch-values.example`), check it with `npm run preflight`, build the upload with `npm run release`, and run `sudo bash deploy/setup.sh` on an Ubuntu server.

The background is in **docs/LAUNCH.md**: what only the founder can provide (GSTIN, collection account, grievance officer, legal and CA sign-offs), how to deploy with the files in `deploy/` (systemd, Caddy for HTTPS, nightly backups), the launch-day test, and the daily ops routine.

- In production the server refuses to start until every required setting is real (company GSTIN and address, UPI/bank details, grievance officer, support contacts, an https `PUBLIC_URL`). `THOKLY_ALLOW_INCOMPLETE_CONFIG=1` allows a private trial run.
- `THOKLY_NET60=off` launches with Pay now only, until the Net 60 credit structure is settled with counsel (docs/PRODUCT.md §7a).
- Not built yet: payment gateway and automatic payouts, GSP integration for IRN / e-way bills, courier APIs.
