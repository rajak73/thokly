# Launching Thokly

The app is built and tested. This page lists what only you can provide, how to put it on a server, how to test it on launch day, and what ops does every day.

## 1. What only you can provide

### Company, tax and money
- [ ] **Company and GSTIN.** Thokly's legal name, GSTIN, state and registered address. Thokly acts as an e-commerce operator under GST s.52, so it also needs **TCS registration**.
- [ ] **Collection account.** A current account plus a UPI collect ID that shops pay into. These appear on every payment QR code.
- [ ] **Grievance officer.** A named person with an email and phone, published under the IT Rules 2021. The app promises acknowledgement in 24 hours and resolution in 15 days.
- [ ] **Support channels.** A WhatsApp number and email shown on every page.

### Decisions for a lawyer before taking real money (see docs/PRODUCT.md §7a)
- [ ] **Net 60 credit.** Thokly pays brands within 7 days, but shops pay in 60, so Thokly is funding credit. Choose a structure: an NBFC partner, invoice discounting/TReDS, or seller-extended credit with Thokly as collection agent. Until this is settled, launch with **Pay now only** by setting `THOKLY_NET60=off`: checkout then offers only Pay now, and Net 60 shows "coming soon".
- [ ] **Payment aggregator.** Holding brands' sale money in Thokly's own account can count as payment aggregation (Payment and Settlement Systems Act 2007; RBI payment aggregator rules). The long-term fix is an RBI-authorised aggregator with escrow, such as Razorpay Route or Cashfree marketplace settlements.
- [ ] **Legal pages.** Review Terms, Privacy (DPDP Act 2023), Credit & returns, and Grievance at `/legal/*`.

### Questions for a CA
- [ ] SAC code for the commission invoice (default 998599).
- [ ] GST treatment of free returns. Today Thokly funds a financial credit and the brand keeps its payout.
- [ ] Credit notes on delivery problems. When a problem (damaged, short, wrong or not received) is credited to the shop and charged to the brand, Thokly deducts it from that order's payout, never more than the payout; Thokly bears any rest ("Credit note part covered by Thokly" in the brand's sales register). Commission, the GST on it, TCS and TDS are **not** reversed, and GSTR-8 "Returns" is 0. Should they be reduced by the credited value? For short or not-received goods, must the brand also issue its own s.34 credit note?
- [ ] Commission invoice at year end. Each month's commission invoice is issued after the month ends, dated and numbered on the day it is issued (normally the 1st). So March's is dated 1 April, in the new financial year's series, although the commission was deducted from March payouts. Is that right, or should it be dated 31 March?
- [ ] GSTR-8 rows marked in the Note column (an invoice dated in an earlier month but dispatched in this one) are not in this month's totals: add them to the invoice month's return only if it was filed without them.
- [ ] TDS under s.194-O: are the labels still right under the Income-tax Act 2025?
- [ ] Composition brands selling through an e-commerce operator. TCS is now collected on their full value.

### Email for password resets (optional at launch)
- [ ] With an email provider, shops and brands reset forgotten passwords themselves ("Forgot password?" emails a one-time link, valid 30 minutes). Without one, they message support on WhatsApp and ops issues a link from **More → Users & access**.
- [ ] Easiest: a free [Resend](https://resend.com) account. Verify your domain there, then set `THOKLY_EMAIL_PROVIDER=resend`, `THOKLY_EMAIL_KEY` and `THOKLY_EMAIL_FROM` (for example `Thokly <no-reply@your-domain.in>`).

### WhatsApp (optional at launch)
- [ ] A WhatsApp Business provider (Gupshup, Interakt or Meta Cloud API). Business-initiated messages need **approved templates**.
- [ ] A small relay that receives `{to, text}` from `THOKLY_WA_WEBHOOK` and sends the matching template.
- [ ] Until then, keep `THOKLY_WA_PROVIDER=off`. All notifications still appear inside the app.

## 2. Put it on a server (about 20 minutes)

**The quick way (recommended):** follow **GO-LIVE.md**. Fill in `deploy/launch-values.example`, check it with `npm run preflight -- launch-values.env`, upload the release, and run `sudo bash deploy/setup.sh ~/launch-values.env` on the server. That one command does every step below and prints your ops password. To change a setting later, edit `~/launch-values.env` on the server and run `sudo bash /opt/thokly/deploy/setup.sh ~/launch-values.env` again: the setup rewrites `/etc/thokly.env` from it, so do not edit that file by hand. It was tested end to end on a fresh Ubuntu 24.04 system: first setup, a repeat run, a broken update that rolled itself back, and a normal update.

**The manual way** (same result, if you prefer to do it by hand):


**What you need:**
- A small Linux VPS (1 vCPU, 1–2 GB RAM, Ubuntu 22.04 or 24.04) in an Indian region.
- Node.js 22.16 or newer (tested on 22.16 and 22.23; older Node 22 releases lack the SQLite full-text search Thokly needs, and Thokly refuses to start on them). Ubuntu's own `nodejs` package is too old: install Node 22 from the NodeSource repository, which puts it at `/usr/bin/node` as the service expects.
- Caddy for HTTPS.
- A domain (and `www.` subdomain) pointing at the server.

**Steps:**
1. Prepare the server:
   ```
   sudo timedatectl set-timezone Asia/Kolkata
   sudo useradd --system --create-home --home-dir /opt/thokly --shell /usr/sbin/nologin thokly
   sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable
   ```
2. Copy the project to `/opt/thokly` (everything except `data/`, `snapshots/` and `node_modules/`; there are no dependencies to install), then `sudo mkdir -p /opt/thokly/data && sudo chown -R thokly: /opt/thokly/data`.
3. Copy `deploy/thokly.env.example` to `/etc/thokly.env` and fill it in. WhatsApp settings stay as they are unless you have a relay, and keep `THOKLY_NET60=off` until the credit structure is settled. Then `sudo chmod 600 /etc/thokly.env`.
4. Copy `deploy/thokly.service` to `/etc/systemd/system/` and run `sudo systemctl daemon-reload && sudo systemctl enable --now thokly`.
   - If a setting is missing or wrong, the service stops (it does not keep restarting) and `journalctl -u thokly` lists exactly what to fix. Fix `/etc/thokly.env`, then `sudo systemctl restart thokly`.
5. Copy `deploy/Caddyfile` to `/etc/caddy/Caddyfile`, put your domain in it (both lines), and run `sudo systemctl reload caddy`.
6. Create the first ops login (it prints a strong password once; the mobile number is optional and sends ops alerts to WhatsApp):
   ```
   cd /opt/thokly && sudo -u thokly THOKLY_DB=/opt/thokly/data/thokly.db node --disable-warning=ExperimentalWarning scripts/create-admin.js you@your-domain.in "Your Name" 98XXXXXXXX
   ```
7. Turn on backups: copy `deploy/backup.cron` to `/etc/cron.d/thokly`. Also copy `/opt/thokly/data/backups` off the machine every night, for example with rclone to cloud storage. Backups go to `data/backups` unless `THOKLY_BACKUP_DIR` says otherwise.
8. Check the site responds: `curl https://www.your-domain.in/healthz` should print `ok`.

**Updating later:** the easy way is `deploy/update.sh` (GO-LIVE.md, "Updates"): it backs up, installs, and switches back on its own if the new version fails to start. By hand: take a backup (`cd /opt/thokly && sudo -u thokly node --disable-warning=ExperimentalWarning scripts/backup.js`), copy the new files over, then `sudo systemctl restart thokly`. Database changes apply on start and are safe to run more than once.

**Never run `npm run demo` or `npm run seed` on the server.** They use a separate demo database and refuse to overwrite real accounts, but demo logins have no place on a live server.

## 3. Launch-day test (with real money, small amounts)

1. **Brand side.** Sign up a brand you know. In ops, approve it under **KYC** after checking its GSTIN on the GST portal. The brand adds its bank account under **Settings** and 2 products. In ops, open **More → Brands**, send ₹1 to that account, and press "Penny-drop matched: mark verified" once the holder name matches.
2. **Shop side.** Sign up a shop. In ops, tick all three KYC checks and approve it.
3. **Pay now.** The shop places a Pay-now order and pays by scanning the UPI QR, then sends the UTR with "Already paid?". In ops, confirm it under **Money → Payments reported**, entering the date the money reached the bank. The brand gets the order.
4. **Fulfil and invoice.** The brand accepts and ships with a tracking number. Open the GST invoice and check the GSTINs, address and tax.
5. **Delivery and payout.** The shop taps "Received, all good". After 72 hours the order appears under **Money → Brand payouts**: download the bank transfer file from that page, pay the brand, and record the UTR in the same page (reload first if the page was open for long).
6. **Net 60 (only if you turned it on).** Repeat with a small Net 60 order and check the shop's statement on **Credit & account**.
7. **Exports.** Log in as the brand: **Payouts → GST reports** has the sales register, the HSN summary and the B2C & nil-rated summary (empty when every buyer has a GSTIN). Send them to your CA for a look.

## 4. If something goes wrong

- **Restore a backup** (tested with a 14,000-order database; every statement balanced after restoring). One command lists the backups, checks the newest one, asks you to type `yes`, keeps the current database in `/opt/thokly/data/broken-<date>/`, puts the backup in place and starts Thokly again:
  ```
  sudo bash /opt/thokly/deploy/restore.sh
  ```
  To use an older backup, add its name from the list, for example `sudo bash /opt/thokly/deploy/restore.sh thokly-20261114-023000.db`. Orders placed after that backup are lost: check the bank statement and notifications for anything that needs re-entering. Delete the `broken-...` folder once you are sure.

  The same by hand, on a server without `deploy/restore.sh`: list the backups, stop Thokly, then (as the `thokly` user) move the database aside and copy the backup in, and start Thokly. Put the backup's name in place of `thokly-YYYYMMDD-HHMMSS.db`:
  ```
  sudo ls -l /opt/thokly/data/backups
  sudo systemctl stop thokly
  sudo -u thokly sh -c 'cd /opt/thokly/data && b=broken-$(date +%Y%m%d-%H%M%S) && mkdir $b && mv thokly.db* $b/ && cp backups/thokly-YYYYMMDD-HHMMSS.db thokly.db'
  sudo systemctl start thokly
  ```
- **Locked out of the ops login?** Ops logins can't use "Forgot password". On the server, run the command below with your email; it sets a new strong password (shown once) and signs out every session of that login:
  ```
  cd /opt/thokly && sudo -u thokly THOKLY_DB=/opt/thokly/data/thokly.db node --disable-warning=ExperimentalWarning scripts/create-admin.js you@your-domain.in
  ```
  While someone is guessing your password, a browser you have logged in from before can still sign in with the right password.
- **The site is down:** `systemctl status thokly` and `journalctl -u thokly -n 50` say why. A settings problem names the setting: fix it in `~/launch-values.env` and run `sudo bash /opt/thokly/deploy/setup.sh ~/launch-values.env`.
- **Disk full:** Thokly cannot save orders, and after a restart it cannot start at all, so free some space before restarting anything. See what uses it:
  ```
  df -h /
  sudo du -sh /opt/thokly/data/backups /opt/thokly/data/uploads /opt/thokly/data /var/log/journal
  ```
  Then shrink the system logs with `sudo journalctl --vacuum-size=200M`, and delete `broken-...` folders you no longer need and older backups you have already copied off the server (for example `sudo rm -r /opt/thokly/data/broken-20261114-101500`). Backups beyond the newest 14 are deleted automatically, and unfinished ones at the next backup. Keep at least 2 GB free; the database grows by roughly 2–3 MB per 1,000 orders.

## 5. Daily ops routine (about 30 minutes)

- **Overview page:** the queues show what needs action.
- **Money → Payments reported:** match each UTR in the bank statement, then confirm (with the bank date) or reject (with a reason). Do this at least twice a day; a report protects the shop for only 3 days. One payment can cover several orders from one checkout (shown as "one payment for one checkout"); less than the amount due is kept as a part payment, more is recorded and the extra refunded. A red "UTR already recorded" badge means a duplicate: reject it.
- **KYC:** check the GSTIN on the GST portal and call the owner. Approve with all three checks ticked, or reject with a reason.
- **Disputes → Returns / Delivery problems:** look at the shop's photos on the report, book the pickup for a return, and issue the credit when the goods are back (part credit if some items are damaged). For a reship, the brand's payout stays on hold until it enters the tracking number.
- **Retailers → a shop's page:** everything about one shop for support calls: contact, credit, statement, orders, payments, refunds and history.
- **Fraud or serious complaints:** **Suspend** a shop (on its page) or a brand (**More → Brands**). It signs them out and blocks login; a suspended brand's products are hidden and its payouts held. **Reinstate** undoes it.
- **Money → Collections:** the app sends reminders by itself. At 30 days late you get a "Call …" notification: call the shop and log the promise to pay.
- **Money → Brand payouts and Refunds to shops:** send money from the bank, then record each UTR. New bank accounts are verified under **More → Brands**.
- **Weekly:** look at receivables ageing. On the 1st of each month, check **More → Commission invoices** and send GSTR-8 data to your CA.

## 6. Not built yet (deliberately)

- **Payment gateway and automatic payouts.** Payments and payouts are recorded by ops with UTRs.
- **GSP integration for IRN and e-way bills.** Brands generate these on the government portals and paste the result into the app.
- **Courier APIs and tracking links.** Tracking numbers are shown as text.
- **Email notifications** other than password resets. Order updates go in the app and, with a WhatsApp relay, to WhatsApp.
