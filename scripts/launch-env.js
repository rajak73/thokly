// Turns the founder's short go-live form (deploy/launch-values.example) into everything the server needs.
//
//   node scripts/launch-env.js check  <values-file>        list problems (exit 1) or print a summary
//   node scripts/launch-env.js env    <values-file>        /etc/thokly.env contents
//   node scripts/launch-env.js caddy  <values-file>        /etc/caddy/Caddyfile contents
//   node scripts/launch-env.js get    <values-file> NAME   one value (SITE, ADMIN_EMAIL, ADMIN_NAME, ADMIN_MOBILE, ...)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { productionConfigProblems, indianWa } from '../src/config.js';

/** KEY=value lines; # comments and blank lines ignored; values may be wrapped in "double" or 'single' quotes. */
export function parseValues(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && ((val[0] === '"' && val.at(-1) === '"') || (val[0] === "'" && val.at(-1) === "'"))) val = val.slice(1, -1);
    out[key] = val;
  }
  return out;
}

const FIELDS = {
  SITE_DOMAIN: 'the address people type, e.g. www.thokly.in',
  COMPANY_LEGAL_NAME: "the company's legal name as on its GST certificate",
  COMPANY_GSTIN: "the company's GSTIN",
  COMPANY_ADDRESS: 'the registered office address',
  COURT_CITY: 'the city whose courts have jurisdiction (usually where the company is registered)',
  PAY_UPI_ID: 'the UPI ID shops pay to',
  PAY_ACCOUNT_NAME: 'the bank account name shops pay to',
  PAY_ACCOUNT_NUMBER: 'the bank account number',
  PAY_IFSC: 'the IFSC of that account',
  SUPPORT_WHATSAPP: 'the support WhatsApp number',
  SUPPORT_EMAIL: 'the support email',
  GRIEVANCE_NAME: "the Grievance Officer's name",
  GRIEVANCE_EMAIL: "the Grievance Officer's email",
  GRIEVANCE_PHONE: "the Grievance Officer's phone",
  ADMIN_EMAIL: 'the email for the first ops login',
  ADMIN_NAME: 'the name for the first ops login',
};

/**
 * Derive the full environment from the form. Returns { env, problems, site, redirectFrom, admin }.
 * Values go into a systemd EnvironmentFile and a shell, so a few characters are refused rather than escaped.
 */
export function deriveLaunch(v) {
  const problems = [];
  for (const [k, what] of Object.entries(FIELDS)) if (!String(v[k] || '').trim()) problems.push(`${k} is empty: ${what}.`);
  for (const [k, val] of Object.entries(v)) {
    if (/["\\`$\n]/.test(val)) problems.push(`${k} contains a character that cannot go in the settings file (" \\ \` or $). Please remove it.`);
  }
  const site = String(v.SITE_DOMAIN || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (site && !/^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(site)) problems.push(`SITE_DOMAIN "${site}" is not a domain name (like www.thokly.in).`);
  // One canonical address (one place for logins and links); the other name redirects to it: example.in -> www.example.in
  // when the form says www, www.example.in -> example.in when it gives the bare domain. A subdomain (shop.example.in) stands alone.
  const labels = site.split('.');
  const apex = labels.length === 2 || (labels.length === 3 && labels[2] === 'in' && ['co', 'net', 'org', 'firm', 'gen', 'ind'].includes(labels[1]));
  const redirectFrom = site.startsWith('www.') ? site.slice(4) : apex ? `www.${site}` : '';
  const gstin = String(v.COMPANY_GSTIN || '').trim().toUpperCase();
  const net60 = String(v.NET60 || 'off').trim().toLowerCase();
  if (!['on', 'off'].includes(net60)) problems.push('NET60 must be on or off (leave it off until the credit structure is settled).');
  // Printed on every commission invoice / recorded with every sign-up, so a typo must not slip through.
  const sac = String(v.COMMISSION_SAC || '998599').trim();
  if (!/^99\d{4}$/.test(sac)) problems.push(`COMMISSION_SAC "${sac}" is not a service (SAC) code: 6 digits starting with 99, like 998599 (confirm it with your CA).`);
  const terms = String(v.TERMS_VERSION || '2026-11').trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,19}$/.test(terms)) problems.push(`TERMS_VERSION "${terms}" must be a short label without spaces, like 2027-01.`);
  const resendKey = String(v.RESEND_API_KEY || '').trim();
  const emailWebhook = String(v.EMAIL_WEBHOOK || '').trim();
  const waWebhook = String(v.WHATSAPP_WEBHOOK || '').trim();
  const env = {
    PUBLIC_URL: site ? `https://${site}` : '',
    HOST: '127.0.0.1',
    PORT: '3000',
    TRUST_PROXY: '1',
    THOKLY_DB: '/opt/thokly/data/thokly.db',
    THOKLY_UPLOADS: '/opt/thokly/data/uploads/',
    THOKLY_LEGAL_NAME: String(v.COMPANY_LEGAL_NAME || '').trim(),
    THOKLY_GSTIN: gstin,
    THOKLY_STATE_CODE: gstin.slice(0, 2),
    THOKLY_ADDRESS: String(v.COMPANY_ADDRESS || '').trim(),
    THOKLY_JURISDICTION: String(v.COURT_CITY || '').trim(),
    THOKLY_COMMISSION_SAC: sac,
    THOKLY_PAY_UPI: String(v.PAY_UPI_ID || '').trim(),
    THOKLY_PAY_ACCOUNT_NAME: String(v.PAY_ACCOUNT_NAME || '').trim(),
    THOKLY_PAY_ACCOUNT_NO: String(v.PAY_ACCOUNT_NUMBER || '').replace(/\s+/g, ''),
    THOKLY_PAY_IFSC: String(v.PAY_IFSC || '').trim().toUpperCase(),
    THOKLY_SUPPORT_WA: indianWa(v.SUPPORT_WHATSAPP || ''),
    THOKLY_SUPPORT_EMAIL: String(v.SUPPORT_EMAIL || '').trim(),
    THOKLY_GRIEVANCE_NAME: String(v.GRIEVANCE_NAME || '').trim(),
    THOKLY_GRIEVANCE_EMAIL: String(v.GRIEVANCE_EMAIL || '').trim(),
    THOKLY_GRIEVANCE_PHONE: String(v.GRIEVANCE_PHONE || '').trim(),
    THOKLY_NET60: net60,
    THOKLY_TERMS_VERSION: terms,
    THOKLY_WA_PROVIDER: waWebhook ? 'webhook' : 'off',
    THOKLY_WA_WEBHOOK: waWebhook,
    THOKLY_WA_TOKEN: String(v.WHATSAPP_TOKEN || '').trim(),
    THOKLY_EMAIL_PROVIDER: resendKey ? 'resend' : emailWebhook ? 'webhook' : 'off',
    THOKLY_EMAIL_KEY: resendKey,
    THOKLY_EMAIL_FROM: String(v.EMAIL_FROM || '').trim(),
    THOKLY_EMAIL_WEBHOOK: emailWebhook,
  };
  const admin = {
    email: String(v.ADMIN_EMAIL || '').trim().toLowerCase(),
    name: String(v.ADMIN_NAME || '').trim(),
    mobile: String(v.ADMIN_MOBILE || '').replace(/\D/g, '').replace(/^(?:91|0)(?=\d{10}$)/, ''), // like signup: +91, 91 or a leading 0
  };
  if (admin.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(admin.email)) problems.push('ADMIN_EMAIL is not an email address.');
  if (admin.mobile && !/^[6-9]\d{9}$/.test(admin.mobile)) problems.push('ADMIN_MOBILE must be a 10-digit Indian mobile number (or leave it empty).');
  return { env, problems, site, redirectFrom, admin };
}

/** Everything wrong with a filled-in form: missing fields, then the app's own production checks. */
export async function checkLaunch(v) {
  const d = deriveLaunch(v);
  const fromApp = await productionConfigProblems(d.env);
  // The app's messages name its own settings; point the founder at the form field instead.
  const NAMES = {
    THOKLY_GSTIN: 'COMPANY_GSTIN', THOKLY_STATE_CODE: 'COMPANY_GSTIN', THOKLY_LEGAL_NAME: 'COMPANY_LEGAL_NAME', THOKLY_ADDRESS: 'COMPANY_ADDRESS',
    THOKLY_JURISDICTION: 'COURT_CITY', THOKLY_PAY_UPI: 'PAY_UPI_ID', THOKLY_PAY_ACCOUNT_NAME: 'PAY_ACCOUNT_NAME', THOKLY_PAY_ACCOUNT_NO: 'PAY_ACCOUNT_NUMBER',
    THOKLY_PAY_IFSC: 'PAY_IFSC', THOKLY_SUPPORT_WA: 'SUPPORT_WHATSAPP', THOKLY_SUPPORT_EMAIL: 'SUPPORT_EMAIL', THOKLY_GRIEVANCE_NAME: 'GRIEVANCE_NAME',
    THOKLY_GRIEVANCE_EMAIL: 'GRIEVANCE_EMAIL', THOKLY_GRIEVANCE_PHONE: 'GRIEVANCE_PHONE', PUBLIC_URL: 'SITE_DOMAIN', THOKLY_EMAIL_KEY: 'RESEND_API_KEY',
    THOKLY_EMAIL_FROM: 'EMAIL_FROM', THOKLY_EMAIL_WEBHOOK: 'EMAIL_WEBHOOK', THOKLY_WA_WEBHOOK: 'WHATSAPP_WEBHOOK', THOKLY_NET60: 'NET60',
  };
  // A field the form check already reported (empty or malformed) needs no second message from the app's check.
  const reported = new Set(d.problems.map((p) => p.split(/[ "]/)[0]));
  const renamed = fromApp
    .filter((p) => !reported.has(NAMES[p.split(' ')[0]]))
    .map((p) => p.replace(/^[A-Z0-9_]+/, (k) => NAMES[k] || k));
  return { ...d, problems: [...new Set([...d.problems, ...renamed])] };
}

/** /etc/thokly.env: every value double-quoted (safe for both systemd and a shell; unsafe characters were refused). */
export function envFile(env) {
  return `# Written by deploy/setup.sh from launch-values.env. Do not edit this file: change launch-values.env and run the setup again\n# (sudo bash /opt/thokly/deploy/setup.sh ~/launch-values.env), which rewrites it.\n${Object.entries(env)
    .map(([k, val]) => `${k}="${val}"`)
    .join('\n')}\n`;
}

export function caddyFile({ site, redirectFrom }) {
  return `# Written by deploy/setup.sh. Caddy gets and renews the HTTPS certificate automatically.
${redirectFrom ? `${redirectFrom} {\n\tredir https://${site}{uri} permanent\n}\n\n` : ''}${site} {
\tencode gzip
\treverse_proxy 127.0.0.1:3000
\trequest_body {
\t\tmax_size 14MB
\t}
}
`;
}

async function main() {
  const [cmd, file, name] = process.argv.slice(2);
  if (!cmd || !file) {
    console.error('Usage: node scripts/launch-env.js check|env|caddy|get <values-file> [NAME]');
    process.exit(2);
  }
  const values = parseValues(readFileSync(file, 'utf8'));
  const r = await checkLaunch(values);
  if (cmd === 'check') {
    if (r.problems.length) {
      console.error(`These go-live values need fixing (${file}):\n${r.problems.map((p) => `  - ${p}`).join('\n')}`);
      process.exit(1);
    }
    console.log(`All go-live values look right.\n  Site: https://${r.site}${r.redirectFrom ? ` (${r.redirectFrom} redirects here)` : ''}\n  Company: ${r.env.THOKLY_LEGAL_NAME}, GSTIN ${r.env.THOKLY_GSTIN}\n  Shops pay: UPI ${r.env.THOKLY_PAY_UPI} · A/c ${r.env.THOKLY_PAY_ACCOUNT_NO} ${r.env.THOKLY_PAY_IFSC}\n  Net 60: ${r.env.THOKLY_NET60} · Password-reset email: ${r.env.THOKLY_EMAIL_PROVIDER} · WhatsApp: ${r.env.THOKLY_WA_PROVIDER}\n  First ops login: ${r.admin.email}`);
    return;
  }
  if (r.problems.length) {
    console.error(`Fix the go-live values first: node scripts/launch-env.js check ${file}`);
    process.exit(1);
  }
  if (cmd === 'env') process.stdout.write(envFile(r.env));
  else if (cmd === 'caddy') process.stdout.write(caddyFile(r));
  else if (cmd === 'get') {
    const map = { SITE: r.site, REDIRECT_FROM: r.redirectFrom, ADMIN_EMAIL: r.admin.email, ADMIN_NAME: r.admin.name, ADMIN_MOBILE: r.admin.mobile };
    if (!(name in map)) {
      console.error(`Unknown value ${name}`);
      process.exit(2);
    }
    process.stdout.write(map[name]);
  } else {
    console.error(`Unknown command ${cmd}`);
    process.exit(2);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
