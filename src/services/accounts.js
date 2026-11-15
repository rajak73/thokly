import { randomBytes } from 'node:crypto';
import { tx } from '../db.js';
import { hashPassword, verifyPassword, randomToken } from '../lib/auth.js';
import { createHash } from 'node:crypto';
import { clock, addDays } from '../lib/dates.js';
import { validateGstin, validateUdyam, isStateCode, panOf } from '../lib/gstin.js';
import { nowIso } from '../lib/dates.js';
import { queueEmail, emailEnabled } from './outbox.js';
import { toPaise } from '../lib/money.js';
import { RULES, SHOP_TYPES, isCategory, config } from '../config.js';
import { AppError } from './errors.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE = /^[6-9]\d{9}$/;
const PIN = /^[1-9]\d{5}$/;

// Control characters and invisible/bidi formatting characters (keeping ZWJ/ZWNJ, which Indic scripts need).
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
export function clean(s, max = 200) {
  const text = String(s ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE, (c) => (c === '\n' || c === '\t' || c === '\u200c' || c === '\u200d' ? c : ''))
    .trim();
  const chars = Array.from(text); // code points, so emoji are never split in half
  return chars.length > max ? chars.slice(0, max).join('').trim() : text;
}

/** Strict whole number from a form field (rejects "1e3", "0x10", "1.5", "-1"). Returns NaN when invalid. */
export function wholeNumber(v, maxDigits = 7) {
  const s = String(v ?? '').trim();
  return new RegExp(`^\\d{1,${maxDigits}}$`).test(s) ? Number(s) : NaN;
}

/** "pune " / "PUNE" -> "Pune" so analytics don't split one city into several. */
export function normCity(s) {
  return clean(s, 80)
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/(^|[\s-])(\p{L})/gu, (m, p, c) => p + c.toUpperCase());
}

function validateUserFields(f) {
  const email = clean(f.email, 254).toLowerCase();
  const name = clean(f.name, 100);
  const phone = clean(f.phone, 20).replace(/\D/g, '').replace(/^(?:91|0)(?=\d{10}$)/, '');
  const password = String(f.password ?? '');
  if (!name) throw new AppError('Please enter your name.');
  if (!EMAIL.test(email)) throw new AppError('Please enter a valid email address.');
  if (!PHONE.test(phone)) throw new AppError('Please enter a valid 10-digit Indian mobile number.');
  if (password.length < 8) throw new AppError('Password must be at least 8 characters.');
  if (password.length > 200) throw new AppError('Password is too long.');
  const waOptIn = f.wa_opt_in === '1' || f.wa_opt_in === 'on';
  return { email, name, phone, password, waOptIn };
}

function insertUser(db, { email, name, phone, password, waOptIn = false }, role) {
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
    throw new AppError('An account with this email already exists. Try logging in.');
  }
  const r = db
    .prepare('INSERT INTO users (email, password_hash, role, name, phone, created_at, wa_opt_in, wa_opt_in_at, terms_version, terms_accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    // Signing up is accepting the Terms shown on the form; keep which version and when, as proof of notice and consent.
    .run(email, hashPassword(password), role, name, phone, nowIso(), waOptIn ? 1 : 0, waOptIn ? nowIso() : null, role === 'admin' ? null : config.termsVersion, role === 'admin' ? null : nowIso());
  return Number(r.lastInsertRowid);
}

export function createAdmin(db, { email, name, password }) {
  return insertUser(db, { email: email.toLowerCase(), name, phone: null, password }, 'admin');
}

export function audit(db, userId, action, entity, entityId, detail = null) {
  db.prepare('INSERT INTO audit_log (user_id, action, entity, entity_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    userId ?? null,
    action,
    entity,
    entityId ?? null,
    detail === null ? null : JSON.stringify(detail),
    nowIso(),
  );
}

export function notify(db, userId, bodyInput, link = null) {
  if (!userId) return;
  // User-typed text (names, couriers, references) must not add lines that look like a separate Thokly message.
  const body = String(bodyInput).replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  const now = nowIso();
  db.prepare('INSERT INTO notifications (user_id, body, link, created_at) VALUES (?, ?, ?, ?)').run(userId, body, link, now);
  const u = db.prepare('SELECT phone, wa_opt_in FROM users WHERE id = ?').get(userId);
  if (u?.wa_opt_in && u.phone) {
    const url = link && config.publicUrl ? `\n${config.publicUrl}${link}` : '';
    db.prepare("INSERT INTO outbox (user_id, channel, to_phone, body, next_try_at, created_at) VALUES (?, 'whatsapp', ?, ?, ?, ?)").run(userId, `91${u.phone}`, `Thokly: ${body}${url}`, now, now);
  }
}

/** Explicit, revocable consent for WhatsApp messages (DPDP: no pre-ticked boxes). */
export function setWhatsAppOptIn(db, userId, on) {
  if (on && !db.prepare('SELECT phone FROM users WHERE id = ?').get(userId)?.phone) throw new AppError('Add a mobile number to your account first.');
  db.prepare('UPDATE users SET wa_opt_in = ?, wa_opt_in_at = ? WHERE id = ?').run(on ? 1 : 0, on ? nowIso() : null, userId);
  audit(db, userId, on ? 'wa_opt_in' : 'wa_opt_out', 'user', userId);
}

export function notifyAdmins(db, body, link) {
  for (const a of db.prepare("SELECT id FROM users WHERE role = 'admin'").all()) notify(db, a.id, body, link);
}

// At most one ops alert per actor per kind per 10 minutes (key like "bank:12"), so one account re-saving a form in a
// loop cannot flood every ops user's notifications and the shared WhatsApp queue. Per database, bounded memory.
const alertsByDb = new WeakMap();
const ADMIN_ALERT_WINDOW_MS = 10 * 60_000;
export function notifyAdminsThrottled(db, key, body, link, now = clock.now()) {
  if (!alertsByDb.has(db)) alertsByDb.set(db, new Map());
  const adminAlertAt = alertsByDb.get(db);
  const t = now.getTime();
  const last = adminAlertAt.get(key);
  if (last !== undefined && t - last < ADMIN_ALERT_WINDOW_MS) return false;
  adminAlertAt.delete(key);
  adminAlertAt.set(key, t);
  while (adminAlertAt.size > 20_000) adminAlertAt.delete(adminAlertAt.keys().next().value);
  notifyAdmins(db, body, link);
  return true;
}

/** Tell the account owner about a security-relevant change: in the app, and by email when email is configured. */
function notifyOwner(db, userId, body, link, subject) {
  notify(db, userId, body, link);
  if (!emailEnabled()) return;
  const u = db.prepare('SELECT email, name FROM users WHERE id = ?').get(userId);
  if (u?.email) queueEmail(db, u.email, subject, `Namaste ${u.name || ''},\n\n${body}\n\nIf this wasn't you, message Thokly support on WhatsApp straight away.\n\nThokly`);
}

/** Sensitive changes need the current password (a stolen session alone must not be able to redirect payouts). */
function assertCurrentPassword(db, userId, typed, what) {
  const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId);
  if (!u || !verifyPassword(String(typed ?? ''), u.password_hash)) throw new AppError(`Enter your current password to change ${what}.`);
}

/** Look up an approved brand by invite code (case-insensitive). */
export function brandByInvite(db, code) {
  const c = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,12}$/.test(c)) return null;
  return db.prepare("SELECT id, name, gstin FROM brands WHERE referral_code = ? AND status = 'approved'").get(c) || null;
}

/**
 * Make a shop "Thokly Direct" with a brand. Allowed only when the shop has never ordered that brand
 * through the marketplace (the brand genuinely brought this shop) and the shop is not the brand's own business.
 */
export function linkDirect(db, retailer, brand, source) {
  if (retailer.gstin && panOf(retailer.gstin) === panOf(brand.gstin)) throw new AppError('A brand cannot invite its own business as a shop.');
  const prior = db.prepare(`SELECT 1 FROM orders WHERE retailer_id = ? AND brand_id = ? AND status NOT IN ('declined','cancelled')`).get(retailer.id, brand.id);
  if (prior) throw new AppError(`You already order ${brand.name} through Thokly, so this invite can't be applied.`);
  db.prepare('INSERT OR IGNORE INTO brand_retailer_links (brand_id, retailer_id, source, created_at) VALUES (?, ?, ?, ?)').run(brand.id, retailer.id, source, nowIso());
}

export const isDirect = (db, retailerId, brandId) =>
  Boolean(db.prepare('SELECT 1 FROM brand_retailer_links WHERE retailer_id = ? AND brand_id = ?').get(retailerId, brandId));

export function signupRetailer(db, f, { referralCode } = {}) {
  const u = validateUserFields(f);
  const shopName = clean(f.shop_name, 120);
  const shopType = clean(f.shop_type, 60);
  const city = normCity(f.city);
  const pincode = clean(f.pincode, 10).replace(/\s+/g, '');
  const address = clean(f.address, 300);
  if (!shopName) throw new AppError('Please enter your shop name.');
  if (!SHOP_TYPES.includes(shopType)) throw new AppError('Please pick your shop type.');
  if (!city) throw new AppError('Please enter your city.');
  if (!PIN.test(pincode)) throw new AppError('Please enter a valid 6-digit PIN code.');
  if (address.length < 10) throw new AppError('Please enter the full shop address.');

  let gstin = null;
  let udyam = null;
  let stateCode;
  if (clean(f.gstin, 20)) {
    const v = validateGstin(f.gstin);
    if (!v.ok) throw new AppError(v.error);
    gstin = v.gstin;
    stateCode = v.stateCode; // GST registration is state-wise; the shop must be in the GSTIN's state.
    if (db.prepare('SELECT 1 FROM retailers WHERE gstin = ?').get(gstin)) {
      throw new AppError('This GSTIN is already registered on Thokly. Try logging in.');
    }
  } else {
    const uv = validateUdyam(f.udyam);
    if (!uv.ok) throw new AppError(`Enter your GSTIN, or your Udyam number if you are not GST-registered. ${uv.error}`);
    udyam = uv.udyam;
    if (db.prepare('SELECT 1 FROM retailers WHERE udyam = ?').get(udyam)) throw new AppError('This Udyam number is already registered on Thokly. Try logging in.');
    stateCode = clean(f.state_code, 2);
    if (!isStateCode(stateCode)) throw new AppError('Please pick your state.');
  }

  return tx(db, () => {
    const userId = insertUser(db, u, 'retailer');
    // The invite code is a visible, editable signup field (prefilled from the invite link), not a silent cookie.
    const code = f.invite_code !== undefined ? f.invite_code : referralCode;
    const b = code ? brandByInvite(db, code) : null;
    // A brand cannot refer its own business (same PAN) to get Direct orders.
    const referredBy = b && !(gstin && panOf(gstin) === panOf(b.gstin)) ? b.id : null;
    const r = db
      .prepare(
        `INSERT INTO retailers (user_id, shop_name, shop_type, gstin, udyam, state_code, city, pincode, address, referred_by_brand_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, shopName, shopType, gstin, udyam, stateCode, city, pincode, address, referredBy, nowIso());
    const retailerId = Number(r.lastInsertRowid);
    if (referredBy) db.prepare("INSERT INTO brand_retailer_links (brand_id, retailer_id, source, created_at) VALUES (?, ?, 'signup', ?)").run(referredBy, retailerId, nowIso());
    audit(db, userId, 'signup', 'retailer', retailerId, { referredBy });
    notifyAdmins(db, `New retailer to verify: ${shopName}, ${city}`, '/admin/kyc');
    return userId;
  });
}

export function slugify(s) {
  return (
    String(s)
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 50) || 'brand'
  );
}

function uniqueSlug(db, base) {
  let slug = base;
  for (let i = 2; db.prepare('SELECT 1 FROM brands WHERE slug = ?').get(slug); i++) slug = `${base}-${i}`;
  return slug;
}

function referralCode(db) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    const bytes = randomBytes(8);
    const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
    if (!db.prepare('SELECT 1 FROM brands WHERE referral_code = ?').get(code)) return code;
  }
}

export function validateBrandProfile(f) {
  const tagline = clean(f.tagline, 120);
  const story = clean(f.story, 1500);
  const category = clean(f.category, 40);
  const city = normCity(f.city);
  const minOrder = toPaise(f.min_order);
  const leadTime = wholeNumber(f.lead_time_days, 2);
  if (!isCategory(category)) throw new AppError('Please pick your main category.');
  if (!city) throw new AppError('Please enter the city you ship from.');
  if (minOrder === null) throw new AppError('Please enter your minimum order in rupees.');
  if (minOrder < RULES.brandMinOrderFloorPaise || minOrder > RULES.brandMinOrderCapPaise) {
    throw new AppError('Minimum order must be between ₹1,000 and ₹25,000. Low minimums get more first orders.');
  }
  if (!Number.isInteger(leadTime) || leadTime < 1 || leadTime > 30) throw new AppError('Dispatch time must be 1–30 days.');
  const shipFee = String(f.shipping_fee ?? '').trim() === '' ? 0 : toPaise(f.shipping_fee);
  const freeAbove = String(f.free_shipping_above ?? '').trim() === '' ? 0 : toPaise(f.free_shipping_above);
  if (shipFee === null || shipFee < 0 || shipFee > 2_000_00) throw new AppError('Shipping fee must be between ₹0 and ₹2,000 per order (0 = free shipping).');
  if (freeAbove === null || freeAbove < 0 || freeAbove > 1_00_000_00) throw new AppError('Free-shipping threshold must be between ₹0 and ₹1,00,000.');
  const reorderMin = String(f.reorder_min ?? '').trim() === '' ? 0 : toPaise(f.reorder_min);
  if (reorderMin === null || reorderMin < 0 || (reorderMin && (reorderMin < RULES.brandMinOrderFloorPaise || reorderMin > minOrder))) {
    throw new AppError('Reorder minimum must be empty, or between ₹1,000 and your first-order minimum.');
  }
  const legalName = clean(f.legal_name, 120);
  const scheme = f.gst_scheme === 'composition' ? 'composition' : 'regular';
  const einvoice = f.einvoice === '1' || f.einvoice === 'on' ? 1 : 0;
  const fssai = clean(f.fssai, 14);
  if (fssai && !/^\d{14}$/.test(fssai)) throw new AppError('FSSAI licence/registration number is 14 digits.');
  if (category === 'food' && !fssai && f.require_fssai === '1') throw new AppError('Food brands need an FSSAI licence or registration number.');
  return { tagline, story, category, city, minOrder, leadTime, shipFee, freeAbove, reorderMin, legalName, scheme, einvoice, fssai: fssai || null };
}

export function signupBrand(db, f) {
  const u = validateUserFields(f);
  const name = clean(f.brand_name, 80);
  if (name.length < 2) throw new AppError('Please enter your brand name.');
  const v = validateGstin(f.gstin);
  if (!v.ok) throw new AppError(v.error);
  if (db.prepare('SELECT 1 FROM brands WHERE gstin = ?').get(v.gstin)) throw new AppError('This GSTIN already has a brand on Thokly.');
  const p = validateBrandProfile(f);

  return tx(db, () => {
    const userId = insertUser(db, u, 'brand');
    const r = db
      .prepare(
        `INSERT INTO brands (user_id, name, slug, tagline, story, category, gstin, state_code, city, min_order_paise, lead_time_days, referral_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, name, uniqueSlug(db, slugify(name)), p.tagline, p.story, p.category, v.gstin, v.stateCode, p.city, p.minOrder, p.leadTime, referralCode(db), nowIso());
    db.prepare('UPDATE brands SET legal_name = ?, gst_scheme = ?, einvoice = ?, fssai = ? WHERE id = ?').run(p.legalName || name, p.scheme, p.einvoice, p.fssai, Number(r.lastInsertRowid));
    audit(db, userId, 'signup', 'brand', Number(r.lastInsertRowid));
    notifyAdmins(db, `New brand to verify: ${name}`, '/admin/kyc');
    return userId;
  });
}

export function updateBrandProfile(db, brandId, userId, f, opts = {}) {
  const p = validateBrandProfile(f);
  const current = db.prepare('SELECT gst_scheme, legal_name, name, user_id FROM brands WHERE id = ?').get(brandId);
  // The legal name is what ops matches the payout penny-drop against: changing it needs the password, re-opens
  // bank verification, alerts the owner and ops, and is audited.
  const legalBefore = current ? current.legal_name || current.name : '';
  const legalChanged = Boolean(current && p.legalName && p.legalName !== legalBefore);
  if (legalChanged && opts.requirePassword) assertCurrentPassword(db, userId, f.current_password, 'the legal name');
  if (current && current.gst_scheme !== p.scheme) {
    // Open orders were priced (with or without GST) under the old scheme; their documents must match.
    const open = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE brand_id = ? AND status IN ('placed','accepted')").get(brandId).n;
    if (open) throw new AppError(`Ship or decline your ${open} open order${open === 1 ? '' : 's'} before changing your GST scheme. They were priced under the current scheme.`);
  }
  db.prepare(
    `UPDATE brands SET tagline = ?, story = ?, category = ?, city = ?, min_order_paise = ?, lead_time_days = ?, shipping_fee_paise = ?, free_shipping_above_paise = ?, reorder_min_paise = ?,
       legal_name = COALESCE(NULLIF(?, ''), legal_name), gst_scheme = ?, einvoice = ?, fssai = ? WHERE id = ?`,
  ).run(p.tagline, p.story, p.category, p.city, p.minOrder, p.leadTime, p.shipFee, p.freeAbove, p.reorderMin, p.legalName, p.scheme, p.einvoice, p.fssai, brandId);
  if (current && current.gst_scheme !== p.scheme) {
    if (p.scheme === 'composition') {
      // Composition: no GST on bills of supply. Remember each product's rate for a later switch back.
      db.prepare('UPDATE products SET regular_gst_rate_bp = gst_rate_bp, gst_rate_bp = 0 WHERE brand_id = ?').run(brandId);
    } else {
      // Back to regular: restore the remembered rates. Products added while on composition have none, so they are
      // hidden until the brand enters the right rate (selling taxable goods on a 0% invoice is worse than a pause).
      db.prepare('UPDATE products SET gst_rate_bp = regular_gst_rate_bp, regular_gst_rate_bp = NULL WHERE brand_id = ? AND regular_gst_rate_bp IS NOT NULL').run(brandId);
      const hidden = db.prepare('UPDATE products SET active = 0 WHERE brand_id = ? AND gst_rate_bp = 0 AND active = 1').run(brandId).changes;
      if (hidden) {
        const u = db.prepare('SELECT user_id FROM brands WHERE id = ?').get(brandId).user_id;
        notify(db, u, `You are now on the regular GST scheme. ${hidden} product${hidden === 1 ? ' was' : 's were'} at 0% GST and ${hidden === 1 ? 'is' : 'are'} hidden until you check the rate and make ${hidden === 1 ? 'it' : 'them'} visible again.`, '/brand/products');
      }
    }
  }
  if (legalChanged) {
    db.prepare('UPDATE brands SET bank_verified_at = NULL WHERE id = ?').run(brandId);
    notifyOwner(db, current.user_id, `Your legal name on Thokly was changed from "${legalBefore}" to "${p.legalName}". Payouts pause until Thokly re-verifies your bank account.`, '/brand/settings', 'Your Thokly legal name was changed');
    notifyAdminsThrottled(db, `legal:${brandId}`, `${current.name} changed its legal name from "${legalBefore}" to "${p.legalName}". Bank verification was reset: re-check the GST portal name before the next payout.`, '/admin/brands');
  }
  audit(db, userId, 'update_profile', 'brand', brandId, { minOrder: p.minOrder, leadTime: p.leadTime, scheme: p.scheme, ...(legalChanged ? { legalFrom: legalBefore, legalTo: p.legalName } : {}) });
}

const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;

/** Brand bank account for payouts. Any change resets verification and alerts ops (payout-redirection fraud check). */
export function updateBankDetails(db, brand, userId, f, opts = {}) {
  const holder = clean(f.bank_holder, 100);
  const acct = String(f.bank_account_no ?? '').replace(/\s+/g, '');
  const confirm = String(f.bank_account_confirm ?? '').replace(/\s+/g, '');
  const ifsc = clean(f.bank_ifsc, 11).toUpperCase();
  if (holder.length < 3) throw new AppError('Enter the account holder name exactly as in the bank.');
  if (!/^[A-Za-z0-9 .&'()\/-]+$/.test(holder)) throw new AppError('The account holder name can use letters, numbers, spaces and . & \' ( ) / - only.');
  if (!/^\d{9,18}$/.test(acct)) throw new AppError('Bank account number must be 9–18 digits.');
  if (acct !== confirm) throw new AppError('The two account numbers do not match.');
  if (!IFSC.test(ifsc)) throw new AppError('IFSC looks like SBIN0001234 (11 characters).');
  if (opts.requirePassword) assertCurrentPassword(db, userId, f.current_password, 'your bank account');
  db.prepare('UPDATE brands SET bank_holder = ?, bank_account_no = ?, bank_ifsc = ?, bank_updated_at = ?, bank_verified_at = NULL WHERE id = ?').run(holder, acct, ifsc, nowIso(), brand.id);
  audit(db, userId, 'update_bank', 'brand', brand.id, { last4: acct.slice(-4), ifsc });
  notifyOwner(db, userId, `Your payout bank account was changed to A/c ••••${acct.slice(-4)} (${ifsc}, holder ${holder}). Payouts pause until Thokly verifies it with a ₹1 transfer.`, '/brand/settings', 'Your Thokly payout bank account was changed');
  notifyAdminsThrottled(db, `bank:${brand.id}`, `${brand.name} changed payout bank details (A/c ••••${acct.slice(-4)}, ${ifsc}). Verify with a ₹1 penny-drop before the next payout.`, '/admin/brands');
}

export function updatePickupAddress(db, brand, userId, f) {
  const address = clean(f.pickup_address, 300);
  const pin = clean(f.pickup_pincode, 10).replace(/\s+/g, '');
  if (address.length < 10) throw new AppError('Enter the full pickup address couriers should collect from.');
  if (!PIN.test(pin)) throw new AppError('Enter a valid 6-digit pickup PIN code.');
  db.prepare('UPDATE brands SET pickup_address = ?, pickup_pincode = ? WHERE id = ?').run(address, pin, brand.id);
  audit(db, userId, 'update_pickup', 'brand', brand.id);
}

/** Load the logged-in actor: user row plus retailer/brand profile. */
/** True when the user's brand or shop is suspended by ops (login is refused while it is). */
export function accountSuspended(db, userId) {
  const u = db.prepare('SELECT role FROM users WHERE id = ?').get(userId);
  if (u?.role === 'brand') return Boolean(db.prepare('SELECT suspended_at FROM brands WHERE user_id = ?').get(userId)?.suspended_at);
  if (u?.role === 'retailer') return Boolean(db.prepare('SELECT suspended_at FROM retailers WHERE user_id = ?').get(userId)?.suspended_at);
  return false;
}

export function loadActor(db, userId) {
  const user = db.prepare('SELECT id, email, role, name, phone, wa_opt_in FROM users WHERE id = ?').get(userId);
  if (!user) return null;
  if (user.role === 'retailer') user.retailer = db.prepare('SELECT * FROM retailers WHERE user_id = ?').get(userId);
  if (user.role === 'brand') user.brand = db.prepare('SELECT * FROM brands WHERE user_id = ?').get(userId);
  return user;
}

/** Change password; signs out every other session of this user. */
export function changePassword(db, userId, keepTokenHash, { current, password, confirm }) {
  const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId);
  if (!u || !verifyPassword(String(current ?? ''), u.password_hash)) throw new AppError('Your current password is not correct.');
  const next = String(password ?? '');
  if (next.length < 8) throw new AppError('New password must be at least 8 characters.');
  if (next.length > 200) throw new AppError('New password is too long.');
  if (next !== String(confirm ?? '')) throw new AppError('The two new passwords do not match.');
  if (next === String(current)) throw new AppError('Choose a password different from your current one.');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), userId);
  const signedOut = db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, keepTokenHash).changes;
  audit(db, userId, 'change_password', 'user', userId, { signedOut });
  return { signedOut };
}

const sha = (t) => createHash('sha256').update(String(t)).digest('hex');
const RESET_MINUTES = 30;

/** Ops issues a one-time reset link after verifying the person (e.g. WhatsApp from the registered number). */
export function issueResetLink(db, adminId, userId) {
  const u = db.prepare('SELECT id, email FROM users WHERE id = ?').get(Number(userId) || 0);
  if (!u) throw new AppError('User not found.', 404);
  const token = randomToken(24);
  const now = clock.now();
  db.prepare('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL').run(u.id);
  db.prepare('INSERT INTO password_resets (token_hash, user_id, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
    sha(token),
    u.id,
    adminId,
    new Date(now.getTime() + RESET_MINUTES * 60_000).toISOString(),
    now.toISOString(),
  );
  audit(db, adminId, 'issue_reset', 'user', u.id);
  return { token, email: u.email, minutes: RESET_MINUTES };
}

export function checkResetToken(db, token) {
  const r = db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(sha(token));
  if (!r || r.used_at || r.expires_at <= clock.now().toISOString()) return null;
  return r;
}

export function resetPassword(db, token, { password, confirm }) {
  const r = checkResetToken(db, token);
  if (!r) throw new AppError('This reset link has expired or was already used. Ask Thokly support for a new one.');
  const next = String(password ?? '');
  if (next.length < 8) throw new AppError('New password must be at least 8 characters.');
  if (next.length > 200) throw new AppError('New password is too long.');
  if (next !== String(confirm ?? '')) throw new AppError('The two passwords do not match.');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), r.user_id);
  db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?').run(nowIso(), r.token_hash);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(r.user_id);
  audit(db, r.user_id, 'reset_password', 'user', r.user_id);
}

export function findUserByEmail(db, email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return null;
  return db.prepare('SELECT id, email, role, name, phone, created_at FROM users WHERE email = ?').get(e) || null;
}

/**
 * Where Thokly sends a shop's refunds: a UPI ID, or a bank account. Every change alerts ops, who check it before
 * the next refund goes out (refund-redirection fraud).
 */
export function updateRefundAccount(db, retailer, userId, f) {
  const upi = clean(f.refund_upi, 80).toLowerCase();
  const name = clean(f.refund_account_name, 100);
  const typed = String(f.refund_account_no ?? '').replace(/\s+/g, '');
  const confirm = String(f.refund_account_confirm ?? '').replace(/\s+/g, '');
  const current = db.prepare('SELECT refund_account_no FROM retailers WHERE id = ?').get(retailer.id)?.refund_account_no || '';
  // A blank number keeps the saved account (the form never shows it in full); "remove" clears it.
  const remove = f.remove_bank === '1';
  if (typed && typed !== confirm) throw new AppError('The two account numbers do not match.');
  const acct = remove ? '' : typed || current;
  const ifsc = clean(f.refund_ifsc, 11).toUpperCase();
  if (!upi && !acct) throw new AppError('Enter a UPI ID, or a bank account with IFSC.');
  if (upi && !/^[\w.-]{2,}@[a-z][\w.-]*$/.test(upi)) throw new AppError('That does not look like a UPI ID (for example shopname@okhdfcbank).');
  if (acct) {
    if (name.length < 3) throw new AppError('Enter the account holder name exactly as in the bank.');
    if (!/^\d{9,18}$/.test(acct)) throw new AppError('Bank account number must be 9–18 digits.');
    if (!IFSC.test(ifsc)) throw new AppError('Enter a valid IFSC (for example HDFC0001234).');
  }
  db.prepare('UPDATE retailers SET refund_upi = ?, refund_account_name = ?, refund_account_no = ?, refund_ifsc = ?, refund_updated_at = ? WHERE id = ?').run(
    upi || null, acct ? name : null, acct || null, acct ? ifsc : null, nowIso(), retailer.id,
  );
  notifyAdminsThrottled(db, `refund:${retailer.id}`, `${retailer.shop_name} changed where refunds go (${upi ? `UPI ${upi}` : ''}${upi && acct ? ', ' : ''}${acct ? `A/c ••••${acct.slice(-4)} ${ifsc}` : ''}). Check before sending the next refund.`, '/admin/refunds');
  audit(db, userId, 'refund_account', 'retailer', retailer.id, { upi: upi || null, account: acct ? `••••${acct.slice(-4)}` : null, ifsc: acct ? ifsc : null });
}

/**
 * A shop updates its owner name and delivery address. Issued invoices keep the address they were issued with;
 * new orders use the new one. The state stays (it is tied to the GSTIN / place of supply). Ops is told, because an
 * address change on a credit account is a classic fraud signal.
 */
export function updateShopProfile(db, retailer, userId, f) {
  const name = clean(f.owner_name, 80);
  const address = clean(f.address, 300);
  const city = normCity(f.city);
  const pincode = clean(f.pincode, 10).replace(/\s+/g, '');
  if (name.length < 2) throw new AppError('Enter the owner’s name.');
  if (address.length < 8) throw new AppError('Enter the full shop address (building, street, area).');
  if (city.length < 2) throw new AppError('Enter the city.');
  if (!PIN.test(pincode)) throw new AppError('Please enter a valid 6-digit PIN code.');
  return tx(db, () => {
    const before = db.prepare('SELECT r.address, r.city, r.pincode, u.name FROM retailers r JOIN users u ON u.id = r.user_id WHERE r.id = ?').get(retailer.id);
    db.prepare('UPDATE retailers SET address = ?, city = ?, pincode = ? WHERE id = ?').run(address, city, pincode, retailer.id);
    db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, userId);
    const moved = before.address !== address || before.city !== city || before.pincode !== pincode;
    if (moved) notifyAdminsThrottled(db, `address:${retailer.id}`, `${retailer.shop_name} changed its address to: ${address}, ${city} ${pincode} (was ${before.address}, ${before.city} ${before.pincode}). Check before approving large Net 60 orders.`, '/admin/retailers');
    audit(db, userId, 'update_profile', 'retailer', retailer.id, { moved, from: moved ? `${before.address}, ${before.city} ${before.pincode}` : undefined });
    return { moved };
  });
}

/**
 * Self-service reset: email a one-time link (30 minutes) if an account exists. The caller always shows the same
 * reply, so the form cannot be used to find out which emails have accounts. At most 3 links per account per hour.
 */
export function requestPasswordReset(db, emailInput, baseUrl) {
  const email = String(emailInput || '').trim().toLowerCase().slice(0, 200);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new AppError('Enter the email address you signed up with.');
  const u = db.prepare("SELECT id, email, name FROM users WHERE email = ? AND role != 'admin'").get(email);
  if (!u) return;
  // Count links already emailed (older unused links are replaced, so the reset table alone cannot tell).
  const recent = db.prepare("SELECT COUNT(*) AS n FROM email_outbox WHERE to_email = ? AND subject = 'Reset your Thokly password' AND created_at >= ?").get(u.email, new Date(clock.now().getTime() - 3_600_000).toISOString()).n;
  if (recent >= 3) return;
  const token = randomToken(24);
  const now = clock.now();
  db.prepare('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL').run(u.id);
  db.prepare('INSERT INTO password_resets (token_hash, user_id, created_by, expires_at, created_at) VALUES (?, ?, NULL, ?, ?)').run(sha(token), u.id, new Date(now.getTime() + RESET_MINUTES * 60_000).toISOString(), now.toISOString());
  queueEmail(
    db,
    u.email,
    'Reset your Thokly password',
    `Namaste ${u.name || ''},\n\nUse this link to set a new Thokly password (it works once, for ${RESET_MINUTES} minutes):\n${baseUrl}/reset/${token}\n\nIf you didn't ask for this, ignore this email; your password stays the same.\n\nThokly`,
  );
  audit(db, null, 'reset_requested', 'user', u.id);
}
