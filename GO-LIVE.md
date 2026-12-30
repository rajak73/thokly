# Go live with Thokly

Everything is built and tested. To go live you need three things, then about 20 minutes.

## 1. Get these ready

| What | Where to get it |
|---|---|
| **A domain** (e.g. thokly.in) | Any registrar (GoDaddy, Hostinger, Namecheap…) |
| **A server**: Ubuntu 22.04 or 24.04, 1–2 GB RAM, India region | DigitalOcean (Bangalore), AWS Lightsail (Mumbai), Hostinger VPS… about ₹500–1,000/month |
| **Your details** for the form below | Company GST certificate, bank account, UPI ID |

Then:
- at your domain registrar, add two **A records** pointing to the server's IP address: one for `www`, one for `@`;
- in your server provider's firewall or networking settings, allow ports **22, 80 and 443** (AWS Lightsail opens only 22 and 80 until you add 443).

## 2. Fill in the form

Copy `deploy/launch-values.example` to `launch-values.env` and fill in every line:
- your website address;
- company legal name, GSTIN and address, and the court city;
- the UPI ID and bank account shops pay into;
- the support WhatsApp number and email;
- the grievance officer (name, email, phone);
- your email and name for the first ops login.

Check it on your computer:

```bash
npm run preflight -- launch-values.env
```

It lists anything missing or wrong in plain words (an invalid GSTIN or IFSC, a placeholder account number…), or prints a summary when everything is right.

## 3. Put it on the server

On your computer (in the Thokly folder), build the upload file (it creates `release/thokly-<date>.tar.gz`) and send it with your form:

```bash
npm run release
scp release/thokly-*.tar.gz root@YOUR-SERVER-IP:~/thokly.tar.gz
scp launch-values.env root@YOUR-SERVER-IP:~/
```

On the server (`ssh root@YOUR-SERVER-IP`):

```bash
rm -rf ~/thokly-release && mkdir ~/thokly-release && tar -xzf ~/thokly.tar.gz -C ~/thokly-release && cd ~/thokly-release
sudo bash deploy/setup.sh ~/launch-values.env
```

Some providers log you in as `ubuntu` instead of `root` (AWS Lightsail, for example): write `ubuntu@YOUR-SERVER-IP` instead; every command stays the same.

The setup does everything:
- installs Node.js and Caddy;
- checks your values again;
- copies the app and writes the settings and the HTTPS config;
- starts the service and the nightly backup;
- creates your ops login and **prints its password once**;
- confirms the site answers.

It is safe to run again: after fixing a value, just repeat the last command. Keep `launch-values.env` on the server: to change a setting later, edit it there and run `sudo bash /opt/thokly/deploy/setup.sh ~/launch-values.env`.

Open `https://www.your-domain.in/login`, sign in, and do the **launch-day test** in `docs/LAUNCH.md` §3, with small real payments.

## Later

- **Updates:** build and send the new release the same way, then run the update instead of the setup. It takes a backup first, and if the new version does not start, it switches back to the previous one automatically.

  On your computer, in the Thokly folder:
  ```bash
  npm run release && scp release/thokly-*.tar.gz root@YOUR-SERVER-IP:~/thokly.tar.gz
  ```
  On the server (`ssh root@YOUR-SERVER-IP`):
  ```bash
  rm -rf ~/thokly-release && mkdir ~/thokly-release && tar -xzf ~/thokly.tar.gz -C ~/thokly-release && cd ~/thokly-release
  sudo bash deploy/update.sh
  ```
- **Something wrong?** `docs/LAUNCH.md` §4 covers restoring a backup (one command: `sudo bash /opt/thokly/deploy/restore.sh`), a site that is down, and a full disk.
- **Before taking real money:** the lawyer and CA questions in `docs/LAUNCH.md` §1 (Net 60 credit structure, payment aggregator rules, GST on returns). Until the lawyer answers, keep `NET60=off`: shops pay first by UPI.

Prefer not to do the server part yourself? Give your developer (or Claude) SSH access to the server and the filled-in `launch-values.env`; the steps above are all that is needed.
