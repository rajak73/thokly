import { fileURLToPath } from 'node:url';

const publicUrl = process.env.PUBLIC_URL || '';

/** WhatsApp numbers for wa.me links: digits only, with India's 91 in front of a 10-digit mobile number. */
export function indianWa(input) {
  const d = String(input || '').replace(/\D/g, '').replace(/^0+/, '');
  return d.length === 10 ? `91${d}` : d;
}
const demo = process.env.THOKLY_DEMO === '1';

export const config = {
  publicUrl,
  // Demo mode is opt-in: shows demo logins on the landing page and simulates payments.
  demo,
  // Payments are simulated only in demo mode (or when explicitly forced for local testing).
  simulatePayments: process.env.THOKLY_SIMULATE_PAYMENTS ? process.env.THOKLY_SIMULATE_PAYMENTS === '1' : demo,
  // Behind a reverse proxy, set TRUST_PROXY=1 so rate limits use the real client IP from X-Forwarded-For.
  trustProxy: process.env.TRUST_PROXY === '1',
  // Where shops send money in non-simulated mode (shown on orders and the account page).
  payTo: {
    upi: process.env.THOKLY_PAY_UPI || 'thokly@icici',
    accountName: process.env.THOKLY_PAY_ACCOUNT_NAME || 'Thokly Commerce Pvt Ltd',
    accountNo: process.env.THOKLY_PAY_ACCOUNT_NO || '000000000000',
    ifsc: process.env.THOKLY_PAY_IFSC || 'ICIC0000000',
  },
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '127.0.0.1',
  // Demo mode keeps its own database, so `npm run demo` can never touch real data.
  dbPath: process.env.THOKLY_DB || fileURLToPath(new URL(demo ? '../data/demo.db' : '../data/thokly.db', import.meta.url)),
  uploadsDir: process.env.THOKLY_UPLOADS || fileURLToPath(new URL('../data/uploads/', import.meta.url)),
  secureCookies: process.env.SECURE_COOKIES === '1' || publicUrl.startsWith('https://'),
  supportWhatsApp: indianWa(process.env.THOKLY_SUPPORT_WA || '919876500000'),
  supportEmail: process.env.THOKLY_SUPPORT_EMAIL || 'help@thokly.in',
  // WhatsApp delivery: 'log' (print to console), 'webhook' (POST {to, text} to THOKLY_WA_WEBHOOK, e.g. your Gupshup/Interakt/Meta relay) or 'off'.
  whatsapp: {
    provider: process.env.THOKLY_WA_PROVIDER || 'log',
    webhook: process.env.THOKLY_WA_WEBHOOK || '',
    token: process.env.THOKLY_WA_TOKEN || '',
  },
  // THOKLY_NET60=off launches with Pay now only (e.g. until the credit structure is settled with counsel).
  net60: !['off', 'false', '0', 'no'].includes(String(process.env.THOKLY_NET60 || 'on').trim().toLowerCase()),
  // Email (password resets): off | resend (Resend API key) | webhook (your relay: POST {to, subject, text}) | log (development).
  email: {
    provider: process.env.THOKLY_EMAIL_PROVIDER || 'off',
    from: process.env.THOKLY_EMAIL_FROM || '',
    key: process.env.THOKLY_EMAIL_KEY || '',
    webhook: process.env.THOKLY_EMAIL_WEBHOOK || '',
  },
  // Bump when the Terms / Credit & returns terms change; each user's accepted version is stored (DPDP Act s.6(10)).
  termsVersion: process.env.THOKLY_TERMS_VERSION || '2026-11',
  company: {
    legalName: process.env.THOKLY_LEGAL_NAME || 'Thokly Commerce Private Limited',
    address: process.env.THOKLY_ADDRESS || 'Registered office address (set THOKLY_ADDRESS)',
    gstin: process.env.THOKLY_GSTIN || 'GSTIN to be added',
    city: process.env.THOKLY_JURISDICTION || 'Bengaluru',
    stateCode: process.env.THOKLY_STATE_CODE || '29',
    commissionSac: process.env.THOKLY_COMMISSION_SAC || '998599', // confirm with your CA
  },
  grievance: {
    name: process.env.THOKLY_GRIEVANCE_NAME || 'Grievance Officer',
    email: process.env.THOKLY_GRIEVANCE_EMAIL || 'grievance@thokly.in',
    phone: process.env.THOKLY_GRIEVANCE_PHONE || '+91 98765 00000',
  },
  sessionDays: 14,
  maxFormBytes: 64 * 1024, // urlencoded forms (parsing cost grows with size; real forms are tiny)
  maxUploadBytes: 3 * 1024 * 1024, // multipart (one product photo + fields)
  maxImageBytes: 2 * 1024 * 1024,
  maxIssuePhotoBytes: 4 * 1024 * 1024, // phone photos of a damaged parcel (up to 3)
  maxIssueUploadBytes: 13 * 1024 * 1024,
};

// Business rules. Money in paise, rates in basis points (1% = 100 bp).
export const RULES = Object.freeze({
  commissionBp: 1500, // marketplace orders
  directCommissionBp: 0, // "Thokly Direct" + Pay now: shop brought by the brand itself
  directNet60CommissionBp: 300, // "Thokly Direct" + Net 60: covers Thokly's cost of funding 60 days of credit
  commissionGstBp: 1800, // GST on Thokly's commission invoice to the brand
  tcsBp: 50, // GST s.52 TCS by e-commerce operator (0.5% since 10-Jul-2024)
  tdsBp: 10, // Income-tax s.194-O (0.1% since 1-Oct-2024)

  netTermsDays: 60, // counted from shipment
  returnWindowDays: 60, // counted from delivery, first order with a brand only
  autoDeliverDays: 14, // shipped orders auto-marked delivered after this
  acceptWithinHours: 48, // placed orders not accepted in time are auto-cancelled
  shopCancelGraceDays: 2, // shop may cancel an accepted order this long after the promised dispatch date
  returnGraceDays: 7,
  refundWithinDays: 5,
  issueWindowHours: 72, // shops can report damaged/short/wrong items this long after delivery; payouts wait for it
  notReceivedAfterDays: 7, // "not received" can be reported this long after dispatch // after a return is rejected, extra days to pay before the order counts as overdue
  reminderDaysBefore: 7,
  // Unpaid Pay-now checkouts a shop may keep open at once (each reserves stock until paid or cancelled at 48 h);
  // a shop not yet KYC-approved gets fewer, and a value cap too (stops one free account locking a brand's inventory).
  unpaidCheckouts: 5,
  unverifiedUnpaidCheckouts: 2,
  unverifiedUnpaidMaxPaise: 50_000_00,

  provisionalGstPaise: 10_000_00, // Net 60 for shops still in verification (orders held until approved)
  provisionalUdyamPaise: 5_000_00,
  kycHoldHours: 72, // held orders are cancelled if the shop isn't verified in time
  creditDefaultGstPaise: 25_000_00,
  creditDefaultNonGstPaise: 10_000_00,
  creditUnverifiedMaxPaise: 10_000_00, // approval without all three KYC checks caps the limit here
  creditMaxPaise: 2_00_000_00,
  creditBumpBp: 1000, // +10% of limit per qualifying on-time payment...
  creditBumpMinPaise: 5_000_00, // ...of at least ₹5,000 (net of credit notes)...
  creditBumpMinShareBp: 2000, // ...and at least 20% of the current limit...
  creditBumpCooldownDays: 30, // ...at most once every 30 days (stops limit farming with tiny orders)

  brandMinOrderFloorPaise: 1_000_00,
  brandMinOrderCapPaise: 25_000_00,

  ewayBillThresholdPaise: 50_000_00,
  maxUnitPricePaise: 10_00_000_00, // ₹10 lakh per unit
  maxLineQty: 100_000,
  maxCheckoutPaise: 50_00_000_00, // ₹50 lakh per checkout
  gstRatesBp: [0, 300, 500, 1800, 4000],
  // GST unit quantity codes most used by small brands.
  uqcs: ['NOS', 'PCS', 'SET', 'PAC', 'PRS', 'DOZ', 'BOX', 'GMS', 'KGS', 'MLT', 'LTR', 'MTR'],
});

// One payout promise, used everywhere in the UI.
export const PAYOUT_PROMISE = 'within 7 days of delivery';

// Search synonyms common in Indian retail (both directions).
export const SYNONYMS = [
  ['diya', 'lamp'],
  ['achaar', 'pickle'],
  ['agarbatti', 'incense'],
  ['dupatta', 'stole'],
  ['kurta', 'tunic'],
  ['chai', 'tea'],
  ['masala', 'spice'],
  ['matka', 'pot'],
  ['jhumka', 'earring'],
  ['thali', 'plate'],
  ['katori', 'bowl'],
  ['dhurrie', 'rug'],
];

export const MRP_BANDS = [
  { key: 'u500', label: 'Under ₹500', min: 0, max: 499_99 },
  { key: '500-1000', label: '₹500 – ₹1,000', min: 500_00, max: 1000_00 },
  { key: '1000-2500', label: '₹1,000 – ₹2,500', min: 1000_01, max: 2500_00 },
  { key: 'o2500', label: 'Above ₹2,500', min: 2500_01, max: Number.MAX_SAFE_INTEGER },
];

export const CATEGORIES = [
  { slug: 'home-decor', label: 'Home & Décor', icon: '🪔' },
  { slug: 'kitchen', label: 'Kitchen & Dining', icon: '🫖' },
  { slug: 'textiles', label: 'Textiles & Apparel', icon: '🧵' },
  { slug: 'food', label: 'Gourmet Food', icon: '🌶️' },
  { slug: 'beauty', label: 'Beauty & Wellness', icon: '🌿' },
  { slug: 'stationery', label: 'Stationery & Gifts', icon: '✏️' },
  { slug: 'kids', label: 'Kids & Toys', icon: '🪀' },
  { slug: 'jewellery', label: 'Jewellery & Accessories', icon: '💍' },
];
export const CATEGORY_BY_SLUG = Object.fromEntries(CATEGORIES.map((c) => [c.slug, c]));
/** Own-property check (never matches "__proto__", "constructor", ...). */
export const isCategory = (slug) => typeof slug === 'string' && Object.hasOwn(CATEGORY_BY_SLUG, slug);

export const SHOP_TYPES = [
  'Gift shop',
  'Boutique',
  'Home décor store',
  'Concept store',
  'Café with retail',
  'Pharmacy / wellness',
  'Kids store',
  'Gourmet / organic store',
  'Online reseller',
  'Other',
];

/**
 * What must be set before Thokly can run for real (not demo): every value here is printed on tax invoices,
 * payment instructions or the grievance page, so a placeholder there would mislead shops, brands or the tax office.
 * Returns a list of problems in plain words (empty = ready).
 */
export async function productionConfigProblems(env = process.env) {
  const { validateGstin } = await import('./lib/gstin.js');
  const problems = [];
  const need = (key, what) => {
    if (!String(env[key] || '').trim()) problems.push(`${key} is not set: ${what}.`);
    return String(env[key] || '').trim();
  };
  const gstin = need('THOKLY_GSTIN', "Thokly's GSTIN (printed on commission invoices and as the e-commerce operator)");
  if (gstin) {
    const g = validateGstin(gstin);
    if (!g.ok) problems.push(`THOKLY_GSTIN is not a valid GSTIN (${g.error || 'check digit or format'}).`);
    else if (env.THOKLY_STATE_CODE && gstin.slice(0, 2) !== String(env.THOKLY_STATE_CODE)) problems.push('THOKLY_STATE_CODE does not match the first two digits of THOKLY_GSTIN.');
  }
  if (!env.THOKLY_STATE_CODE) problems.push('THOKLY_STATE_CODE is not set: the state of Thokly’s registration (decides CGST+SGST or IGST on commission).');
  need('THOKLY_LEGAL_NAME', 'the company’s legal name as on its GST certificate');
  need('THOKLY_ADDRESS', 'the registered office address (printed on commission invoices and legal pages)');
  const upi = need('THOKLY_PAY_UPI', 'the UPI ID shops pay to');
  if (upi && !/^[\w.-]{2,}@[A-Za-z][\w.-]*$/.test(upi)) problems.push('THOKLY_PAY_UPI does not look like a UPI ID (name@bank).');
  need('THOKLY_PAY_ACCOUNT_NAME', 'the bank account name shops pay to');
  const acct = need('THOKLY_PAY_ACCOUNT_NO', 'the bank account number shops pay to');
  if (acct && (!/^\d{9,18}$/.test(acct) || /^0+$/.test(acct))) problems.push('THOKLY_PAY_ACCOUNT_NO must be the real 9–18 digit account number.');
  const ifsc = need('THOKLY_PAY_IFSC', 'the IFSC of that account');
  if (ifsc && (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc) || /0{6}$/.test(ifsc))) problems.push('THOKLY_PAY_IFSC must be a real IFSC (e.g. HDFC0001234).');
  need('THOKLY_GRIEVANCE_NAME', 'the Grievance Officer’s name (published under the IT Rules 2021)');
  need('THOKLY_GRIEVANCE_EMAIL', 'the Grievance Officer’s email');
  need('THOKLY_GRIEVANCE_PHONE', 'the Grievance Officer’s phone');
  const wa = need('THOKLY_SUPPORT_WA', 'the support WhatsApp number shown on every page');
  if (wa && !/^91[6-9]\d{9}$/.test(indianWa(wa))) problems.push('THOKLY_SUPPORT_WA must be an Indian mobile number (10 digits, or 91 followed by 10 digits).');
  need('THOKLY_JURISDICTION', 'the city whose courts have jurisdiction in the Terms (usually where the company is registered)');
  need('THOKLY_SUPPORT_EMAIL', 'the support email shown on every page');
  if (!String(env.PUBLIC_URL || '').startsWith('https://')) problems.push('PUBLIC_URL must be the https:// address of the site (secure cookies and links depend on it).');
  if (env.THOKLY_NET60 !== undefined && !['on', 'off'].includes(String(env.THOKLY_NET60).trim().toLowerCase())) problems.push('THOKLY_NET60 must be on or off.');
  const waProvider = String(env.THOKLY_WA_PROVIDER || 'log').trim();
  if (waProvider === 'log') problems.push('THOKLY_WA_PROVIDER=log only prints WhatsApp messages (with phone numbers) to the server log: set webhook (with THOKLY_WA_WEBHOOK) or off.');
  else if (waProvider === 'webhook' && !String(env.THOKLY_WA_WEBHOOK || '').startsWith('https://')) problems.push('THOKLY_WA_WEBHOOK must be the https:// address of your WhatsApp relay.');
  const mail = String(env.THOKLY_EMAIL_PROVIDER || 'off').trim();
  if (!['off', 'resend', 'webhook', 'log'].includes(mail)) problems.push('THOKLY_EMAIL_PROVIDER must be off, resend or webhook.');
  if (mail === 'log') problems.push('THOKLY_EMAIL_PROVIDER=log prints password-reset links to the server log: use resend, webhook or off.');
  if (mail === 'resend' && (!env.THOKLY_EMAIL_KEY || !/@/.test(String(env.THOKLY_EMAIL_FROM || '')))) problems.push('THOKLY_EMAIL_PROVIDER=resend needs THOKLY_EMAIL_KEY and THOKLY_EMAIL_FROM (an address on your verified domain).');
  if (mail === 'webhook' && !String(env.THOKLY_EMAIL_WEBHOOK || '').startsWith('https://')) problems.push('THOKLY_EMAIL_WEBHOOK must be the https:// address of your email relay.');
  if (env.THOKLY_SIMULATE_PAYMENTS === '1') problems.push('THOKLY_SIMULATE_PAYMENTS=1 marks orders paid without money: remove it in production.');
  return problems;
}
