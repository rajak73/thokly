import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config, isCategory, RULES } from './config.js';
import { parseMultipart, MultipartError } from './lib/multipart.js';
import { TokenBucket, rateKey } from './lib/ratelimit.js';
import { html } from './lib/html.js';
import { inr, toPaise } from './lib/money.js';
import { clock, fmtDate, istDateInput } from './lib/dates.js';
import {
  verifyPassword,
  createSession,
  loadSession,
  destroySession,
  randomToken,
  safeEqual,
  loginThrottled,
  recordLoginFailure,
  clearLoginFailures,
  isKnownDevice,
  knownDeviceToken,
} from './lib/auth.js';
import { AppError, notFound, forbidden } from './services/errors.js';
import { signupRetailer, signupBrand, updateBrandProfile, loadActor, changePassword, brandByInvite, linkDirect, isDirect, updateBankDetails, updatePickupAddress, issueResetLink, checkResetToken, resetPassword, findUserByEmail, setWhatsAppOptIn, updateRefundAccount, updateShopProfile, requestPasswordReset, accountSuspended } from './services/accounts.js';
import {
  parseFilters,
  listProducts,
  listBrands,
  countBrands,
  getBrandBySlug,
  getProductForRetail,
  listBrandProducts,
  getOwnProduct,
  saveProduct,
  importProducts,
  IMPORT_COLUMNS,
  IMAGE_NAME,
  categoryCounts,
  liveStates,
  cached,
  trendingInCity, buyAgain, privateImagePath } from './services/catalog.js';
import { addToCart, setCartQty, removeFromCart, getCart, cartQtys } from './services/cart.js';
import {
  checkout,
  acceptOrder,
  declineOrder,
  shipOrder,
  markDelivered,
  cancelOrder,
  recordPayment,
  reorder,
  listRetailerOrders,
  getRetailerOrder,
  listBrandOrders,
  getBrandOrder,
  getOrderAny,
  adminCancelOrder,
  prepareInvoice, adjustOrder, checkoutSiblings, recordCheckoutPayment } from './services/orders.js';
import { listRefunds, markRefundSent } from './services/ledger.js';
import { creditSummary } from './services/credit.js';
import { purchaseRegisterCsv, salesRegisterCsv, hsnSummaryCsv, gstr1SummaryCsv, receivablesCsv, payoutsCsv, payoutsBankCsv, gstr8Csv, productsCsv, monthRange } from './services/reports.js';
import { listCommissionInvoices, getCommissionInvoice, issueCommissionInvoices, previousMonth, listAllCommissionInvoices, monthLabel } from './services/commission.js';
import { recordShopPayment, statement, collectionsList, setPromise, payableOrders, statementRange } from './services/collections.js';
import { savePick, listPicks, getPick, pickProductIds } from './services/picks.js';
import { csvResponse, toCsv, rupees } from './lib/csv.js';
import { csvObjects } from './lib/csvparse.js';
import { returnEligibility, requestReturn, resolveReturn, listReturns, arrangePickup, creditNote } from './services/returns.js';
import { issueOptions, reportIssue, resolveIssue, listIssues, recordReship } from './services/issues.js';
import {
  pendingKyc,
  listRetailers,
  countRetailers,
  decideRetailer,
  setCreditLimit,
  decideBrand,
  receivables,
  awaitingUpfront,
  verifyBank,
  searchOrders,
  payoutsDue,
  markPayoutSent,
  platformMetrics,
  recentAudit,
  runDailyJobs,
  brandStats,
  shopDetail,
  adminBrandList,
  brandShops,
  KYC_CHECKS,
  brandOrderCounts,
  brandPayoutLedger,
  brandPayoutTotals,
  listNotifications,
  unreadCount,
  markAllRead,
  suspendBrand,
  reinstateBrand,
  suspendRetailer,
  reinstateRetailer,
} from './services/admin.js';
import { layout, homeFor } from './views/layout.js';
import * as pub from './views/public.js';
import * as rv from './views/retailer.js';
import * as bv from './views/brand.js';
import * as av from './views/admin.js';
import * as mv from './views/misc.js';
import { createClaim, listClaims, confirmClaim, rejectClaim, claimFor, latePayable } from './services/claims.js';
import { emailEnabled } from './services/outbox.js';

// Only these endpoints accept file uploads.
const MULTIPART_PATHS = /^\/(?:brand\/products(?:\/\d+|\/import)?|orders\/\d+\/problem)\/?$/;

// "__Host-" cookies are locked to this exact origin over HTTPS (no Domain, Path=/, Secure).
const COOKIE_PREFIX = config.secureCookies ? '__Host-' : '';
const SESSION_COOKIE = `${COOKIE_PREFIX}tk_sess`;
const CSRF_COOKIE = `${COOKIE_PREFIX}tk_csrf`;
const FLASH_COOKIE = `${COOKIE_PREFIX}tk_flash`;
const REF_COOKIE = `${COOKIE_PREFIX}tk_ref`;
// Set after a successful login: lets that browser log in with the right password during a lockout attack.
const KD_COOKIE = `${COOKIE_PREFIX}tk_kd`;

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || k in out) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[k] = '';
    }
  }
  return out;
}

function cookieStr(name, value, { maxAge, httpOnly = true } = {}) {
  let s = `${name}=${encodeURIComponent(value)}; Path=/; SameSite=Lax`;
  if (httpOnly) s += '; HttpOnly';
  if (maxAge !== undefined) s += `; Max-Age=${maxAge}`;
  if (config.secureCookies) s += '; Secure';
  return s;
}

const hostOnly = (h) => String(h || '').toLowerCase().replace(/:(80|443)$/, '');
/** Origin check that works behind proxies: PUBLIC_URL wins; otherwise the (forwarded) Host header. */
function sameOrigin(headers) {
  let origin;
  try {
    origin = new URL(headers.origin);
  } catch {
    return false;
  }
  if (config.publicUrl) {
    try {
      if (origin.origin === new URL(config.publicUrl).origin) return true;
    } catch {
      /* ignore bad PUBLIC_URL */
    }
  }
  const host = config.trustProxy && headers['x-forwarded-host'] ? String(headers['x-forwarded-host']).split(',')[0].trim() : headers.host;
  return hostOnly(origin.host) === hostOnly(host);
}

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  ...(config.secureCookies ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
};

/** Only allow local redirects ("/orders/5"), never "//evil.com" or absolute URLs. */
function safeLocal(path, fallback) {
  const p = String(path || '');
  if (!p.startsWith('/') || p.startsWith('//') || p.startsWith('/\\')) return fallback;
  try {
    // Parse like a browser would (strips tabs/newlines, resolves dots) and keep only same-origin paths.
    // The result is always ASCII (percent-encoded), so it is safe to put in a Location header.
    const u = new URL(p, 'http://x.invalid');
    if (u.origin !== 'http://x.invalid') return fallback;
    const out = u.pathname + u.search;
    return out.startsWith('//') ? fallback : out;
  } catch {
    return fallback;
  }
}

export function createApp(db, { demo = false, publicUrl = process.env.PUBLIC_URL || '' } = {}) {
  const routes = [];
  const route = (method, pattern, roles, handler) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/\./g, '\\.').replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}/?$`);
    routes.push({ method, re, keys, roles, handler });
  };
  const ANY = null;
  const R = ['retailer'];
  const B = ['brand'];
  const A = ['admin'];
  const LOGGED = ['retailer', 'brand', 'admin'];

  // ---------- helpers ----------
  const page = (ctx, title, body, status = 200) => ({ status, body: layout(ctx, { title, body }).toString() });
  // Password hashing is deliberately slow (scrypt); cap how often one client can trigger it.
  const hashLimiter = new TokenBucket({ capacity: 12, refillPerSec: 12 / 60 });
  // Global ceiling on scrypt work for the whole server (~10/sec sustained, short bursts absorbed): scrypt runs on the
  // single event loop, so a flood of parallel logins from many IPs must not be able to peg the CPU.
  const hashBudget = new TokenBucket({ capacity: 60, refillPerSec: 10 });
  const tooFast = (ctx) => !hashBudget.take('global') || !hashLimiter.take(rateKey(ctx.req.ip));
  const slowDown = (ctx, title, view) => page(ctx, title, view, 429);

  function setFlash(ctx, type, text, form = null) {
    if (ctx.session) {
      const v = JSON.stringify(form ? { type, text, form } : { type, text });
      db.prepare('UPDATE sessions SET flash = ? WHERE token_hash = ?').run(v, ctx.session.token_hash);
    } else ctx.setCookies.push(cookieStr(FLASH_COOKIE, JSON.stringify({ type, text }), { maxAge: 60 }));
  }
  const redirect = (ctx, location, flash) => {
    if (flash) setFlash(ctx, flash[0], flash[1], flash[2] || null);
    return { status: 303, headers: { Location: location } };
  };
  // Never kept: passwords (and their confirmations) and the CSRF token. Files are never in ctx.form.
  const NEVER_KEEP = /password|^current$|^confirm$|^_csrf$/i;
  /** What was typed into the failed form, tagged with its action path, for the page to show again (src/views/posted.js). */
  function keptForm(ctx) {
    if (!ctx.session) return null;
    const values = {};
    let size = 0;
    for (const [k, v] of Object.entries(ctx.form || {})) {
      if (NEVER_KEEP.test(k) || typeof v !== 'string') continue;
      const s = v.slice(0, 40_000); // the IRP response pasted on the ship form is the longest field
      size += k.length + s.length;
      if (size > 64_000) break;
      values[k] = s;
    }
    return { action: ctx.req.path.replace(/\/+$/, ''), values };
  }
  const ok = (ctx, location, text) => redirect(ctx, location, ['ok', text]);
  function back(ctx, fallback) {
    const ref = ctx.req.headers.referer;
    if (!ref) return fallback;
    try {
      const u = new URL(ref);
      if (u.host !== ctx.req.headers.host) return fallback;
      return safeLocal(u.pathname + u.search, fallback);
    } catch {
      return fallback;
    }
  }
  // Links that leave the site (password resets, brand share links) are built from PUBLIC_URL only,
  // never from the request Host header, which the client controls (reset-link poisoning).
  const origin = () => (publicUrl || `http://localhost:${config.port}`).replace(/\/+$/, '');
  const retailerOf = (ctx) => ctx.user.retailer;
  const brandOf = (ctx) => ctx.user.brand;

  function login(ctx, userId, next) {
    if (ctx.cookies[SESSION_COOKIE]) destroySession(db, ctx.cookies[SESSION_COOKIE]); // no session fixation
    const token = createSession(db, userId);
    ctx.setCookies.push(cookieStr(SESSION_COOKIE, token, { maxAge: config.sessionDays * 86400 }));
    ctx.session = loadSession(db, token);
    ctx.user = loadActor(db, userId);
    return redirect(ctx, safeLocal(next, homeFor(ctx.user.role)));
  }

  // ---------- public ----------
  route('GET', '/', ANY, (ctx) => {
    if (ctx.user) return redirect(ctx, homeFor(ctx.user.role));
    return page(ctx, '', pub.landing(ctx, { brands: cached(db, 'landing-brands', 5 * 60_000, () => listBrands(db, { limit: 6 })), demo }));
  });
  route('GET', '/healthz', ANY, () => ({ status: 200, headers: { 'Content-Type': 'text/plain' }, body: 'ok' }));
  route('GET', '/uploads/:name', ANY, (ctx, { name }) => {
    if (!IMAGE_NAME.test(name)) throw notFound('Image');
    const file = join(config.uploadsDir, name);
    if (!existsSync(file)) throw notFound('Image');
    const type = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[name.split('.').pop()];
    // `file` is streamed by the HTTP server (no blocking read on the request path).
    return { status: 200, headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400, immutable', 'Content-Security-Policy': "default-src 'none'" }, file };
  });

  route('GET', '/login', ANY, (ctx) => {
    if (ctx.user) return redirect(ctx, homeFor(ctx.user.role));
    return page(ctx, 'Log in', pub.loginPage(ctx, { next: safeLocal(ctx.req.query.get('next'), '') }));
  });
  route('POST', '/login', ANY, (ctx) => {
    const email = String(ctx.form.email || '').trim().toLowerCase().slice(0, 254);
    const next = safeLocal(ctx.form.next, '');
    // A browser that logged in successfully before may skip the per-account cap (not the per-ip+email cap).
    const knownDevice = isKnownDevice(email, ctx.cookies[KD_COOKIE]);
    const throttled = loginThrottled(ctx.req.ip, email, { knownDevice });
    if (throttled || tooFast(ctx)) {
      const error = throttled === 'account' ? 'Too many failed attempts on this account. Try again in 15 minutes, or reset your password.' : 'Too many attempts. Please wait a few minutes and try again.';
      return slowDown(ctx, 'Log in', pub.loginPage(ctx, { email, next, error }));
    }
    const u = db.prepare('SELECT id, password_hash FROM users WHERE email = ?').get(email);
    // Always run scrypt so response time does not reveal whether the email exists.
    const valid = verifyPassword(String(ctx.form.password || ''), u?.password_hash || 'scrypt$16384$AAAAAAAAAAAAAAAAAAAAAA==$AAAA');
    if (!u || !valid) {
      recordLoginFailure(ctx.req.ip, email);
      return page(ctx, 'Log in', pub.loginPage(ctx, { email, next, error: 'Email or password is incorrect.' }), 401);
    }
    clearLoginFailures(ctx.req.ip, email);
    if (accountSuspended(db, u.id)) {
      return page(ctx, 'Log in', pub.loginPage(ctx, { email, next, error: 'This account is suspended. Please contact Thokly support on WhatsApp or by email.' }), 403);
    }
    ctx.setCookies.push(cookieStr(KD_COOKIE, knownDeviceToken(email), { maxAge: 180 * 86400 }));
    return login(ctx, u.id, next);
  });
  route('POST', '/logout', LOGGED, (ctx) => {
    destroySession(db, ctx.cookies[SESSION_COOKIE]);
    ctx.session = null;
    ctx.setCookies.push(cookieStr(SESSION_COOKIE, '', { maxAge: 0 }));
    return redirect(ctx, '/', ['info', 'You are logged out.']);
  });

  const referralBrandFor = (ctx) => {
    const code = ctx.cookies[REF_COOKIE];
    const b = code ? brandByInvite(db, code) : null;
    return b ? { ...b, code: String(code).toUpperCase() } : null;
  };
  route('GET', '/r/:code', ANY, (ctx, { code }) => {
    const b = brandByInvite(db, code);
    if (!b) return redirect(ctx, '/', ['error', "This invite link isn't active. Ask the brand for a new one, or join without it."]);
    const slug = db.prepare('SELECT slug FROM brands WHERE id = ?').get(b.id).slug;
    if (ctx.user?.role === 'retailer') return redirect(ctx, `/brands/${slug}?invite=${encodeURIComponent(String(code).toUpperCase())}`);
    if (ctx.user) return redirect(ctx, homeFor(ctx.user.role), ['info', 'Invite links are for shops.']);
    // First click wins: a later link (e.g. from another brand) never silently replaces an existing invite.
    if (!referralBrandFor(ctx)) ctx.setCookies.push(cookieStr(REF_COOKIE, String(code).toUpperCase(), { maxAge: 30 * 86400 }));
    return redirect(ctx, `/brands/${slug}?invite=${encodeURIComponent(String(code).toUpperCase())}`);
  });
  route('POST', '/invites/accept', R, (ctx) => {
    const b = brandByInvite(db, ctx.form.code);
    if (!b) throw new AppError('That invite code is not valid.');
    linkDirect(db, retailerOf(ctx), b, 'invite');
    const slug = db.prepare('SELECT slug FROM brands WHERE id = ?').get(b.id).slug;
    return ok(ctx, `/brands/${slug}`, `You're now Thokly Direct with ${b.name}.`);
  });

  route('GET', '/signup/retailer', ANY, (ctx) => {
    if (ctx.user) return redirect(ctx, homeFor(ctx.user.role));
    return page(ctx, 'Join as a shop', pub.signupRetailerPage(ctx, { referralBrand: referralBrandFor(ctx) }));
  });
  route('POST', '/signup/retailer', ANY, (ctx) => {
    if (tooFast(ctx)) return slowDown(ctx, 'Join as a shop', pub.signupRetailerPage(ctx, { values: ctx.form, error: 'Too many sign-ups from your network. Please wait a minute and try again.' }));
    try {
      const userId = signupRetailer(db, ctx.form, { referralCode: ctx.cookies[REF_COOKIE] });
      ctx.setCookies.push(cookieStr(REF_COOKIE, '', { maxAge: 0 }));
      const res = login(ctx, userId, '/shop');
      const shopId = db.prepare('SELECT id FROM retailers WHERE user_id = ?').get(userId)?.id;
      const lim = shopId ? creditSummary(db, shopId).limit : 0;
      if (!config.net60) setFlash(ctx, 'ok', 'Welcome to Thokly! Browse brands now; we verify your shop within a working day.');
      else setFlash(ctx, 'ok', `Welcome to Thokly! Browse brands now. Provisional Net 60 up to ${inr(lim)}: those orders are held until you're verified (usually within 1 working day).`);
      return res;
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      const { password, _csrf, ...values } = ctx.form;
      return page(ctx, 'Join as a shop', pub.signupRetailerPage(ctx, { values, error: e.message, referralBrand: referralBrandFor(ctx) }), 400);
    }
  });
  route('GET', '/signup/brand', ANY, (ctx) => {
    if (ctx.user) return redirect(ctx, homeFor(ctx.user.role));
    return page(ctx, 'Sell on Thokly', pub.signupBrandPage(ctx, {}));
  });
  route('POST', '/signup/brand', ANY, (ctx) => {
    if (tooFast(ctx)) return slowDown(ctx, 'Sell on Thokly', pub.signupBrandPage(ctx, { values: ctx.form, error: 'Too many sign-ups from your network. Please wait a minute and try again.' }));
    try {
      const userId = signupBrand(db, ctx.form);
      const res = login(ctx, userId, '/brand/products/new');
      setFlash(ctx, 'ok', 'Welcome! Add your first products while we verify your brand.');
      return res;
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      const { password, _csrf, ...values } = ctx.form;
      return page(ctx, 'Sell on Thokly', pub.signupBrandPage(ctx, { values, error: e.message }), 400);
    }
  });

  // ---------- retailer: discovery ----------
  route('GET', '/shop', R, (ctx) => {
    const r = retailerOf(ctx);
    const filters = parseFilters(ctx.req.query);
    const result = listProducts(db, filters, { retailer: r });
    const unfiltered = filters.page === 1 && !(filters.q || filters.category || filters.state || filters.maxMin || filters.minMargin || filters.direct || filters.instock || filters.mrp);
    return page(
      ctx,
      'Discover',
      rv.discoverPage(ctx, {
        hasDirect: Boolean(db.prepare('SELECT 1 FROM brand_retailer_links WHERE retailer_id = ?').get(r.id)),
        picks: filters.page === 1 && !ctx.req.query.toString().includes('=') ? cached(db, 'picks', 60_000, () => listPicks(db)) : [],
        filters,
        result,
        counts: cached(db, 'category-counts', 60_000, () => categoryCounts(db)),
        states: cached(db, 'live-states', 5 * 60_000, () => liveStates(db)),
        credit: creditSummary(db, r.id),
        // Only computed when shown (page 1, no filters); trending is cached per city.
        trending: unfiltered ? cached(db, `trending:${String(r.city).toLowerCase()}`, 10 * 60_000, () => trendingInCity(db, r.city)) : [],
        again: unfiltered ? buyAgain(db, r.id) : [],
        query: ctx.req.query.toString(),
      }),
    );
  });
  route('GET', '/picks/:slug', LOGGED, (ctx, { slug }) => {
    const k = getPick(db, slug);
    const ids = pickProductIds(db, k.id);
    const res = listProducts(db, { ...parseFilters(new URLSearchParams()), sort: 'popular' }, { productIds: ids, perPage: 100, retailer: ctx.user.retailer || null });
    const order = new Map(ids.map((id, i) => [id, i]));
    res.rows.sort((a, b) => order.get(a.id) - order.get(b.id));
    return page(ctx, k.title, rv.pickPage(ctx, { pick: k, products: res.rows }));
  });
  route('GET', '/brands', LOGGED, (ctx) => {
    const raw = String(ctx.req.query.get('cat') || '');
    const cat = isCategory(raw) ? raw : '';
    // Counted and listed from a short-lived cache: the stockist counts scan orders.
    const per = 48;
    const total = cached(db, `brands-count:${cat}`, 60_000, () => countBrands(db, { category: cat }));
    const pages = Math.max(1, Math.ceil(total / per));
    const pg = Math.min(pages, Math.max(1, Number.parseInt(ctx.req.query.get('page'), 10) || 1));
    const brands = cached(db, `brands:${cat}:${pg}`, 60_000, () => listBrands(db, { category: cat, limit: per, offset: (pg - 1) * per }));
    return page(ctx, 'Brands', rv.brandsPage(ctx, { brands, category: cat, pager: { page: pg, pages, total } }));
  });
  const firstOrderWith = (ctx, brandId) =>
    ctx.user?.role === 'retailer' &&
    !db.prepare(`SELECT 1 FROM orders WHERE retailer_id = ? AND brand_id = ? AND status NOT IN ('declined','cancelled')`).get(retailerOf(ctx).id, brandId);
  route('GET', '/brands/:slug', ANY, (ctx, { slug }) => {
    const brand = getBrandBySlug(db, slug);
    if (!ctx.user) {
      // Public brand page: story, photos and MRP; wholesale prices only after sign-up.
      const pf = { ...parseFilters(ctx.req.query), sort: 'popular' };
      const result = listProducts(db, pf, { brandId: brand.id, perPage: 48 });
      const invite = brandByInvite(db, ctx.req.query.get('invite'));
      return page(ctx, brand.name, rv.brandPublicPage(ctx, { brand, products: result.rows, pager: { page: pf.page, pages: result.pages, total: result.total }, invited: Boolean(invite && invite.id === brand.id) }));
    }
    const bf = { ...parseFilters(ctx.req.query), sort: 'popular' };
    const result = listProducts(db, bf, { brandId: brand.id, perPage: 48 });
    const products = result.rows;
    return page(
      ctx,
      brand.name,
      rv.brandPage(ctx, {
        brand,
        products,
        pager: { page: bf.page, pages: result.pages, total: result.total },
        isFirstOrder: firstOrderWith(ctx, brand.id),
        isDirect: ctx.user.role === 'retailer' && isDirect(db, retailerOf(ctx).id, brand.id),
        invite: (() => {
          if (ctx.user?.role !== 'retailer') return null;
          const inv = brandByInvite(db, ctx.req.query.get('invite'));
          return inv && inv.id === brand.id && !isDirect(db, retailerOf(ctx).id, brand.id) ? { code: String(ctx.req.query.get('invite')).toUpperCase(), eligible: firstOrderWith(ctx, brand.id) } : null;
        })(),
      }),
    );
  });
  route('GET', '/products/:id', ANY, (ctx, { id }) => {
    const p = getProductForRetail(db, id);
    if (!ctx.user) return page(ctx, p.name, rv.productPublicPage(ctx, { p }));
    const r = ctx.user.role === 'retailer' ? retailerOf(ctx) : null;
    const inCart = ctx.cart?.get(p.id) || 0;
    const more = listProducts(db, { ...parseFilters(new URLSearchParams()), sort: 'popular' }, { brandId: p.brand_id, perPage: 5 }).rows.filter((x) => x.id !== p.id).slice(0, 4);
    return page(
      ctx,
      p.name,
      rv.productPage(ctx, { p, inCart, isFirstOrder: firstOrderWith(ctx, p.brand_id), isDirect: Boolean(r && isDirect(db, r.id, p.brand_id)), interState: r ? r.state_code !== p.brand_state : true, more }),
    );
  });

  // ---------- retailer: cart & checkout ----------
  route('POST', '/cart/add', R, (ctx) => {
    const { product, qty } = addToCart(db, retailerOf(ctx).id, ctx.form.product_id, ctx.form.qty);
    // Quick add on a product card goes back to that card, not the top of a long page.
    const card = /^[a-z]+-\d+$/.test(ctx.form.at || '') ? `#${ctx.form.at}` : '';
    return redirect(ctx, back(ctx, '/cart') + card, ['ok', `Added to cart: ${product.name} (${qty} units total).`]);
  });
  route('POST', '/cart/update', R, (ctx) => {
    setCartQty(db, retailerOf(ctx).id, ctx.form.product_id, ctx.form.qty);
    return redirect(ctx, '/cart', ['ok', 'Cart updated.']);
  });
  route('POST', '/cart/remove', R, (ctx) => {
    removeFromCart(db, retailerOf(ctx).id, ctx.form.product_id);
    return redirect(ctx, '/cart', ['ok', 'Removed from cart.']);
  });
  route('GET', '/cart', R, (ctx) => {
    const r = retailerOf(ctx);
    return page(ctx, 'Cart', rv.cartPage(ctx, { cart: getCart(db, r), credit: creditSummary(db, r.id), retailer: r }));
  });
  route('POST', '/checkout', R, (ctx) => {
    const r0 = retailerOf(ctx);
    if (!ctx.cartCount) {
      const recent = db.prepare('SELECT id FROM orders WHERE retailer_id = ? AND placed_at >= ? ORDER BY id DESC LIMIT 1').get(r0.id, new Date(clock.now().getTime() - 120_000).toISOString());
      if (recent) return redirect(ctx, '/orders', ['info', 'Your order was placed. Here are your orders.']);
    }
    const res = checkout(db, retailerOf(ctx).id, { terms: ctx.form.terms, note: ctx.form.note, expectedTotal: ctx.form.expected_total ?? null });
    const n = res.orderIds.length;
    // Pay-now orders reach the brand only once the payment is confirmed (instantly in demo mode).
    const unpaid = ctx.form.terms === 'upfront' && !config.simulatePayments;
    const next = unpaid
      ? ` Pay ${inr(res.total)} to Thokly by UPI or bank transfer${n === 1 ? '' : ' in one payment for all of them'} (details on ${n === 1 ? 'the order' : 'each order'}); the brand${n === 1 ? ' gets' : 's get'} the order once we confirm it.`
      : res.held
        ? ` ${n === 1 ? 'It is' : 'They are'} on hold until we verify your shop (usually within a working day), then go to the brand${n === 1 ? '' : 's'}.`
        : ' Brands have been notified.';
    const msg = `${n} order${n === 1 ? '' : 's'} placed (${inr(res.total)}).${next}${res.leftInCart ? ` ${res.leftInCart} brand${res.leftInCart === 1 ? ' is' : 's are'} still in your cart below the minimum.` : ''}`;
    return ok(ctx, n === 1 ? `/orders/${res.orderIds[0]}` : '/orders', msg);
  });

  // ---------- retailer: orders & account ----------
  route('GET', '/orders', R, (ctx) => {
    const r = retailerOf(ctx);
    const pg = Math.max(1, Math.min(1000, Number.parseInt(ctx.req.query.get('page'), 10) || 1));
    const orders = listRetailerOrders(db, r.id, { limit: 51, offset: (pg - 1) * 50 });
    return page(ctx, 'Orders', rv.ordersPage(ctx, { orders: orders.slice(0, 50), credit: creditSummary(db, r.id), page: pg, hasNext: orders.length > 50 }));
  });
  // Only real months (01–12); anything else is ignored rather than crashing the page.
  const monthParam = (ctx) => (monthRange(ctx.req.query.get('month') || '') ? ctx.req.query.get('month') : '');
  route('GET', '/orders.csv', R, (ctx) => {
    const m = monthParam(ctx);
    return csvResponse(`thokly-purchases${m ? `-${m}` : ''}.csv`, purchaseRegisterCsv(db, retailerOf(ctx).id, m));
  });
  route('GET', '/orders/:id', R, (ctx, { id }) => {
    const o = getRetailerOrder(db, retailerOf(ctx).id, id);
    o.claim = claimFor(db, retailerOf(ctx).id, o.id);
    o.siblings = o.status === 'placed' && o.payment_status === 'unpaid' ? checkoutSiblings(db, o) : [];
    o.latePay = latePayable(o);
    return page(ctx, `Order #${o.id}`, rv.orderDetailPage(ctx, { o, returnEl: returnEligibility(o), issueOpts: issueOptions(o) }));
  });
  route('POST', '/orders/:id/cancel', R, (ctx, { id }) => {
    cancelOrder(db, retailerOf(ctx), ctx.user.id, id);
    return ok(ctx, `/orders/${Number(id)}`, 'Order cancelled.');
  });
  route('POST', '/orders/:id/delivered', R, (ctx, { id }) => {
    markDelivered(db, { by: 'retailer', ownerId: retailerOf(ctx).id, userId: ctx.user.id }, id);
    if (ctx.form.problem === '1') return ok(ctx, `/orders/${Number(id)}#problem`, `Delivery confirmed. Tell us what's wrong below (within ${RULES.issueWindowHours} hours); the brand's payout is held while we check.`);
    return ok(ctx, `/orders/${Number(id)}`, 'Thanks for confirming delivery.');
  });
  route('POST', '/orders/:id/pay', R, (ctx, { id }) => {
    if (!config.simulatePayments) throw new AppError('Please pay by UPI or bank transfer using the details on the order page. We confirm payments within a few working hours.');
    const already = db.prepare("SELECT paid_at FROM orders WHERE id = ? AND retailer_id = ? AND payment_status = 'paid'").get(Number(id) || 0, retailerOf(ctx).id);
    if (already) return redirect(ctx, back(ctx, `/orders/${Number(id)}`), ['info', `Already paid on ${fmtDate(already.paid_at)}. Thank you!`]);
    const res = recordPayment(db, id, { retailerId: retailerOf(ctx).id, userId: ctx.user.id, method: 'upi' });
    return ok(ctx, back(ctx, `/orders/${Number(id)}`), `Paid ${inr(res.amount)}.${res.newLimit ? ` On time! Your Net 60 limit is now ${inr(res.newLimit)}.` : ''}`);
  });
  route('POST', '/orders/:id/payment-claim', R, (ctx, { id }) => {
    const res = createClaim(db, retailerOf(ctx), ctx.user.id, id, ctx.form);
    const what = res.orders.length > 1 ? ` for orders #${res.orders.join(', #')}` : res.late ? ' (it will be refunded once we find it)' : '';
    return ok(ctx, `/orders/${Number(id)}`, `Thanks. We'll match your ${inr(res.amount)} payment${what} with our bank and confirm within a few working hours.`);
  });
  route('POST', '/account/profile', R, (ctx) => {
    updateShopProfile(db, retailerOf(ctx), ctx.user.id, ctx.form);
    return ok(ctx, '/account', 'Details saved. New orders use the new address.');
  });
  route('POST', '/account/refund-account', R, (ctx) => {
    updateRefundAccount(db, retailerOf(ctx), ctx.user.id, ctx.form);
    return ok(ctx, '/account', 'Refund details saved.');
  });
  route('POST', '/account/payment-claim', R, (ctx) => {
    const res = createClaim(db, retailerOf(ctx), ctx.user.id, null, ctx.form);
    return ok(ctx, '/account', `Thanks. We'll match your ${inr(res.amount)} payment with our bank and confirm within a few working hours.`);
  });
  route('POST', '/orders/:id/return', R, (ctx, { id }) => {
    const res = requestReturn(db, retailerOf(ctx), ctx.user.id, id, ctx.form);
    return ok(ctx, `/orders/${Number(id)}`, `Return requested for ${inr(res.amount)}. We'll arrange a pickup and confirm within 2 working days.`);
  });
  route('POST', '/orders/:id/problem', R, (ctx, { id }) => {
    let res;
    try {
      res = reportIssue(db, retailerOf(ctx), ctx.user.id, id, ctx.form, ctx.files);
    } catch (e) {
      // Back to the open form with the reason, rather than a closed panel.
      if (e instanceof AppError) return redirect(ctx, `/orders/${Number(id)}#problem`, ['error', e.message, keptForm(ctx)]);
      throw e;
    }
    return ok(ctx, `/orders/${Number(id)}`, `Thanks for telling us. Problem reported (${inr(res.amount)}); we'll get back to you within 1 working day.`);
  });
  route('POST', '/orders/:id/reorder', R, (ctx, { id }) => {
    const res = reorder(db, retailerOf(ctx), id);
    const text = res.added.length
      ? `Added ${res.added.length} item${res.added.length === 1 ? '' : 's'} to your cart.${res.skipped.length ? ` Skipped: ${res.skipped.join(', ')}.` : ''}`
      : `Nothing could be added. ${res.skipped.join(', ')}.`;
    return redirect(ctx, '/cart', [res.added.length ? 'ok' : 'error', text]);
  });
  route('GET', '/account/statement', R, (ctx) => {
    const r = retailerOf(ctx);
    const from = String(ctx.req.query.get('from') || '');
    const to = String(ctx.req.query.get('to') || '');
    const st = statementRange(statement(db, r.id), from, to);
    const pn = statementRange(statement(db, r.id, { payNow: true }), from, to);
    if (ctx.req.query.get('format') === 'csv') {
      const payNow = ctx.req.query.get('part') === 'paynow';
      const s = payNow ? pn : st;
      return csvResponse(`thokly-${payNow ? 'paynow-' : ''}statement${s.from ? `-${s.from}` : ''}${s.to ? `-to-${s.to}` : ''}.csv`, statementCsv(s));
    }
    return page(ctx, 'Statement of account', rv.statementPage(ctx, { st, pn, retailer: r }));
  });
  route('POST', '/account/pay-all', R, (ctx) => {
    if (!config.simulatePayments) throw new AppError('Please pay by UPI or bank transfer using the details on your account page. We confirm payments within a few working hours.');
    const r = retailerOf(ctx);
    const owed = payableOrders(db, r.id).reduce((s, o) => s + o.due, 0);
    const expected = Number(ctx.form.amount);
    if (!owed) return redirect(ctx, '/account', ['info', 'Nothing is due right now.']);
    if (expected !== owed) throw new AppError(`The amount due changed to ${inr(owed)}. Please check and pay again.`);
    const res = recordShopPayment(db, { retailerId: r.id, amount: owed, method: 'upi', reference: `UPI-${Date.now()}`, userId: ctx.user.id });
    return ok(ctx, '/account', `Paid ${inr(owed)}.${res.newLimit ? ` Your Net 60 limit is now ${inr(res.newLimit)}.` : ''}`);
  });
  route('GET', '/account', R, (ctx) => {
    const r = retailerOf(ctx);
    return page(ctx, 'Credit & account', rv.accountPage(ctx, { retailer: r, credit: creditSummary(db, r.id), user: ctx.user }));
  });

  // Problem-report photos: only the shop that sent them, the brand on the order, and ops.
  route('GET', '/issue-photos/:id/:n', LOGGED, (ctx, { id, n }) => {
    const is = db.prepare('SELECT i.photos_json, i.retailer_id, o.brand_id FROM order_issues i JOIN orders o ON o.id = i.order_id WHERE i.id = ?').get(Number(id) || 0);
    const allowed = is && (ctx.user.role === 'admin' || (ctx.user.role === 'retailer' && retailerOf(ctx).id === is.retailer_id) || (ctx.user.role === 'brand' && brandOf(ctx).id === is.brand_id));
    const name = allowed ? JSON.parse(is.photos_json || '[]')[Number(n)] : null;
    const file = name ? privateImagePath(name) : null;
    if (!file || !existsSync(file)) throw notFound('Photo');
    const type = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[name.split('.').pop()];
    return { status: 200, headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600', 'Content-Security-Policy': "default-src 'none'" }, file };
  });
  route('GET', '/invoices/print', LOGGED, (ctx) => {
    const month = monthParam(ctx) || istDateInput(clock.now()).slice(0, 7);
    const range = monthRange(month);
    const scope = ctx.user.role === 'retailer' ? ['retailer_id', retailerOf(ctx).id, '/orders'] : ctx.user.role === 'brand' ? ['brand_id', brandOf(ctx).id, '/brand/payouts'] : null;
    if (!scope) throw new AppError('Open a shop or brand account to print its invoices.', 403);
    // Same month rule as the GST registers: dated in the month, or dated earlier and dispatched in it.
    const where = `${scope[0]} = ? AND invoice_no IS NOT NULL AND ((COALESCE(invoiced_at, shipped_at) >= ? AND COALESCE(invoiced_at, shipped_at) < ?) OR (COALESCE(invoiced_at, shipped_at) < ? AND shipped_at >= ? AND shipped_at < ?))`;
    const args = [scope[1], range[0], range[1], range[0], range[0], range[1]];
    const total = db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE ${where}`).get(...args).n;
    const per = 100;
    const pg = Math.max(1, Math.min(Math.ceil(total / per) || 1, Number.parseInt(ctx.req.query.get('page'), 10) || 1));
    const ids = db.prepare(`SELECT id FROM orders WHERE ${where} ORDER BY COALESCE(invoiced_at, shipped_at), id LIMIT ? OFFSET ?`).all(...args, per, (pg - 1) * per).map((x) => x.id);
    const orders = ids.map((id) => (ctx.user.role === 'retailer' ? getRetailerOrder(db, scope[1], id) : getBrandOrder(db, scope[1], id)));
    return page(ctx, `Invoices ${monthLabel(month)}`, mv.invoiceBundlePage(ctx, { orders, month, monthName: monthLabel(month), backHref: scope[2], total, page: pg, per, copy: ctx.user.role === 'brand' ? 'triplicate' : 'original' }));
  });
  route('GET', '/credit-notes/:ref', LOGGED, (ctx, { ref }) => {
    if (ctx.user.role === 'brand') throw new AppError('Credit notes are issued to shops.', 403);
    const cn = creditNote(db, ref, ctx.user.role === 'retailer' ? retailerOf(ctx).id : null);
    return page(ctx, `Credit note ${cn.ref}`, mv.creditNotePage(ctx, { cn, backHref: ctx.user.role === 'retailer' ? `/orders/${cn.order_id}` : `/admin/orders/${cn.order_id}` }));
  });
  route('GET', '/invoices/:id', LOGGED, (ctx, { id }) => {
    let o;
    let backHref;
    if (ctx.user.role === 'retailer') {
      o = getRetailerOrder(db, retailerOf(ctx).id, id);
      backHref = `/orders/${o.id}`;
    } else if (ctx.user.role === 'brand') {
      o = getBrandOrder(db, brandOf(ctx).id, id);
      backHref = `/brand/orders/${o.id}`;
    } else {
      o = getOrderAny(db, id);
      backHref = `/admin/orders/${o.id}`;
    }
    if (!o.invoice_no) throw new AppError('The invoice is issued when the brand ships the order.', 404);
    return page(ctx, `Invoice ${o.invoice_no}`, mv.invoicePage(ctx, { o, backHref, copy: String(ctx.req.query.get('copy') || 'original') }));
  });

  // ---------- brand ----------
  route('GET', '/brand', B, (ctx) => {
    const b = brandOf(ctx);
    return page(ctx, 'Dashboard', bv.brandDashboard(ctx, { brand: b, stats: brandStats(db, b.id), recent: listBrandOrders(db, b.id, '', { limit: 8 }), origin: origin(ctx) }));
  });
  route('GET', '/brand/products.csv', B, (ctx) => csvResponse('thokly-products.csv', productsCsv(db, brandOf(ctx).id)));
  route('GET', '/brand/shops', B, (ctx) => page(ctx, 'Your shops', bv.brandShopsPage(ctx, { brand: brandOf(ctx), shops: brandShops(db, brandOf(ctx).id), origin: origin(ctx) })));
  route('GET', '/brand/products', B, (ctx) => {
    const b = brandOf(ctx);
    return page(ctx, 'Products', bv.brandProductsPage(ctx, { brand: b, products: listBrandProducts(db, b.id) }));
  });
  route('GET', '/brand/products/new', B, (ctx) => page(ctx, 'Add product', bv.productFormPage(ctx, {})));
  route('GET', '/brand/products/template.csv', B, () =>
    csvResponse(
      'thokly-products-template.csv',
      toCsv(
        [{ name: 'Block-print cushion cover 16x16', sku: 'CUS-16-IND', category: 'textiles', hsn: '6304', gst_rate: 5, wholesale: 350, mrp: 799, case_pack: 4, stock: 120, uqc: 'NOS', net_qty: '1 piece', shelf_life: '', description: '100% cotton, hidden zip', active: 'yes' }],
        IMPORT_COLUMNS.map((k) => ({ label: k, key: k })),
      ),
    ),
  );
  route('GET', '/brand/products/import', B, (ctx) => page(ctx, 'Import products', bv.importPage(ctx, {})));
  route('POST', '/brand/products/import', B, (ctx) => {
    const file = ctx.files.find((f) => f.field === 'file');
    if (!file) return page(ctx, 'Import products', bv.importPage(ctx, { error: 'Choose a CSV file to upload.' }), 400);
    if (file.data.length > 1024 * 1024) return page(ctx, 'Import products', bv.importPage(ctx, { error: 'The file is larger than 1 MB. Split it into smaller files.' }), 400);
    let parsed;
    try {
      parsed = csvObjects(file.data.toString('utf8'), { maxRows: 500 });
    } catch (e) {
      return page(ctx, 'Import products', bv.importPage(ctx, { error: `Could not read the CSV: ${e.message}` }), 400);
    }
    const missing = ['name', 'sku', 'category', 'hsn', 'gst_rate', 'wholesale', 'mrp'].filter((c) => !parsed.header.includes(c));
    if (missing.length) return page(ctx, 'Import products', bv.importPage(ctx, { error: `Missing columns: ${missing.join(', ')}. Download the template to see the format.` }), 400);
    if (!parsed.records.length) return page(ctx, 'Import products', bv.importPage(ctx, { error: 'The file has no product rows.' }), 400);
    const res = importProducts(db, brandOf(ctx), ctx.user.id, parsed.records, { overwriteStock: ctx.form.overwrite_stock === '1' });
    if (!res.ok) return page(ctx, 'Import products', bv.importPage(ctx, { errors: res.errors, total: parsed.records.length }), 400);
    return ok(ctx, '/brand/products', `Imported ${res.created} new and updated ${res.updated} existing product${res.created + res.updated === 1 ? '' : 's'}.`);
  });
  const photo = (ctx) => ctx.files.find((f) => f.field === 'image') || null;
  route('POST', '/brand/products', B, (ctx) => {
    try {
      saveProduct(db, brandOf(ctx), ctx.user.id, ctx.form, null, { image: photo(ctx) });
      return ok(ctx, '/brand/products', brandOf(ctx).status === 'approved' ? 'Product added and live for shops.' : 'Product added. It goes live when your brand is approved.');
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return page(ctx, 'Add product', bv.productFormPage(ctx, { values: ctx.form, error: e.message }), 400);
    }
  });
  route('GET', '/brand/products/:id/edit', B, (ctx, { id }) => {
    const product = getOwnProduct(db, brandOf(ctx).id, id);
    return page(ctx, 'Edit product', bv.productFormPage(ctx, { product }));
  });
  route('POST', '/brand/products/:id', B, (ctx, { id }) => {
    const product = getOwnProduct(db, brandOf(ctx).id, id);
    try {
      const res = saveProduct(db, brandOf(ctx), ctx.user.id, ctx.form, product.id, { image: photo(ctx) });
      return ok(ctx, '/brand/products', `Product saved.${res.note}`);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return page(ctx, 'Edit product', bv.productFormPage(ctx, { product, values: ctx.form, error: e.message }), 400);
    }
  });
  route('GET', '/brand/orders', B, (ctx) => {
    const status = String(ctx.req.query.get('status') || '');
    const pg = Math.max(1, Math.min(1000, Number.parseInt(ctx.req.query.get('page'), 10) || 1));
    const orders = listBrandOrders(db, brandOf(ctx).id, status, { limit: 51, offset: (pg - 1) * 50 });
    return page(ctx, 'Orders', bv.brandOrdersPage(ctx, { orders: orders.slice(0, 50), status, page: pg, hasNext: orders.length > 50, counts: brandOrderCounts(db, brandOf(ctx).id) }));
  });
  route('GET', '/brand/orders/:id', B, (ctx, { id }) => {
    const o = getBrandOrder(db, brandOf(ctx).id, id);
    return page(ctx, `Order #${o.id}`, bv.brandOrderDetailPage(ctx, { o, brand: brandOf(ctx) }));
  });
  route('GET', '/brand/orders/:id/slip', B, (ctx, { id }) => {
    const o = getBrandOrder(db, brandOf(ctx).id, id);
    return page(ctx, `Packing slip #${o.id}`, mv.packingSlipPage(ctx, { o }));
  });
  route('POST', '/brand/orders/:id/accept', B, (ctx, { id }) => {
    acceptOrder(db, brandOf(ctx), ctx.user.id, id);
    return ok(ctx, `/brand/orders/${Number(id)}`, 'Order accepted. The shop has been notified.');
  });
  route('POST', '/brand/orders/:id/decline', B, (ctx, { id }) => {
    declineOrder(db, brandOf(ctx), ctx.user.id, id, ctx.form.reason);
    return ok(ctx, `/brand/orders/${Number(id)}`, 'Order declined. Stock restored.');
  });
  route('POST', '/brand/orders/:id/prepare-invoice', B, (ctx, { id }) => {
    const res = prepareInvoice(db, brandOf(ctx), ctx.user.id, id);
    return ok(ctx, `/brand/orders/${Number(id)}`, `Invoice number ${res.invoiceNo} reserved. Generate the IRN for it on the IRP, then dispatch.`);
  });
  route('POST', '/brand/orders/:id/adjust', B, (ctx, { id }) => {
    const res = adjustOrder(db, brandOf(ctx), ctx.user.id, id, ctx.form);
    const stillNew = db.prepare("SELECT status FROM orders WHERE id = ?").get(Number(id))?.status === 'placed';
    return ok(ctx, `/brand/orders/${Number(id)}`, `Order updated: new total ${inr(res.total)}. The shop has been told.${stillNew ? ' Now accept the order.' : ''}`);
  });
  route('POST', '/brand/orders/:id/reship', B, (ctx, { id }) => {
    recordReship(db, brandOf(ctx), ctx.user.id, id, { courier: ctx.form.courier, tracking: ctx.form.tracking });
    return ok(ctx, `/brand/orders/${Number(id)}`, 'Replacement recorded. The shop has the tracking number and your payout is released.');
  });
  route('POST', '/brand/orders/:id/ship', B, (ctx, { id }) => {
    const res = shipOrder(db, brandOf(ctx), ctx.user.id, id, { courier: ctx.form.courier, tracking: ctx.form.tracking, ewaybill: ctx.form.ewaybill, irn: ctx.form.irn, irnAckNo: ctx.form.irn_ack_no, irnAckDate: ctx.form.irn_ack_date, irnQr: ctx.form.irn_qr });
    return ok(ctx, `/brand/orders/${Number(id)}`, `Marked shipped. GST invoice ${res.invoiceNo} issued.`);
  });
  route('GET', '/brand/sales.csv', B, (ctx) => {
    const m = monthParam(ctx);
    return csvResponse(`thokly-sales${m ? `-${m}` : ''}.csv`, salesRegisterCsv(db, brandOf(ctx).id, m));
  });
  route('GET', '/brand/hsn.csv', B, (ctx) => {
    const m = monthParam(ctx);
    return csvResponse(`thokly-hsn-summary${m ? `-${m}` : ''}.csv`, hsnSummaryCsv(db, brandOf(ctx).id, m));
  });
  route('GET', '/brand/gstr1.csv', B, (ctx) => {
    const m = monthParam(ctx);
    return csvResponse(`thokly-gstr1-b2c-nil${m ? `-${m}` : ''}.csv`, gstr1SummaryCsv(db, brandOf(ctx).id, m));
  });
  route('GET', '/brand/commission-invoices', B, (ctx) => page(ctx, 'Commission invoices', bv.commissionInvoicesPage(ctx, { invoices: listCommissionInvoices(db, brandOf(ctx).id) })));
  route('GET', '/brand/commission-invoices/:id', B, (ctx, { id }) => {
    const inv = getCommissionInvoice(db, brandOf(ctx).id, id);
    if (!inv) throw notFound('Invoice');
    return page(ctx, `Invoice ${inv.invoice_no}`, mv.commissionInvoicePage(ctx, { inv, brand: brandOf(ctx) }));
  });
  route('GET', '/brand/payouts', B, (ctx) => {
    const pg = Math.max(1, Math.min(1000, Number.parseInt(ctx.req.query.get('page'), 10) || 1));
    const ledger = brandPayoutLedger(db, brandOf(ctx).id, { limit: 101, offset: (pg - 1) * 100 });
    return page(ctx, 'Payouts', bv.brandPayoutsPage(ctx, { ledger: ledger.slice(0, 100), totals: brandPayoutTotals(db, brandOf(ctx).id), page: pg, hasNext: ledger.length > 100 }));
  });
  route('GET', '/brand/settings', B, (ctx) => page(ctx, 'Settings', bv.brandSettingsPage(ctx, { brand: brandOf(ctx) })));
  route('POST', '/brand/settings', B, (ctx) => {
    try {
      updateBrandProfile(db, brandOf(ctx).id, ctx.user.id, ctx.form, { requirePassword: true });
      return ok(ctx, '/brand/settings', 'Settings saved.');
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return page(ctx, 'Settings', bv.brandSettingsPage(ctx, { brand: brandOf(ctx), values: ctx.form, error: e.message }), 400);
    }
  });

  route('POST', '/brand/bank', B, (ctx) => {
    try {
      updateBankDetails(db, brandOf(ctx), ctx.user.id, ctx.form, { requirePassword: true });
      return ok(ctx, '/brand/settings', 'Bank details saved. Thokly verifies them with a ₹1 transfer before your next payout.');
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return page(ctx, 'Settings', bv.brandSettingsPage(ctx, { brand: brandOf(ctx), bankError: e.message, bankValues: ctx.form }), 400);
    }
  });
  route('POST', '/brand/pickup', B, (ctx) => {
    updatePickupAddress(db, brandOf(ctx), ctx.user.id, ctx.form);
    return ok(ctx, '/brand/settings', 'Pickup address saved.');
  });

  // ---------- admin ----------
  route('GET', '/admin/picks', A, (ctx) => page(ctx, 'Seasonal picks', av.adminPicks(ctx, { picks: listPicks(db, { activeOnly: false }) })));
  route('POST', '/admin/picks', A, (ctx) => {
    try {
      savePick(db, ctx.user.id, ctx.form, ctx.form.id || null);
      return ok(ctx, '/admin/picks', 'Pick saved.');
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return page(ctx, 'Seasonal picks', av.adminPicks(ctx, { picks: listPicks(db, { activeOnly: false }), values: ctx.form, error: e.message }), 400);
    }
  });
  route('GET', '/admin/users', A, (ctx) => {
    const email = String(ctx.req.query.get('email') || '').slice(0, 254);
    return page(ctx, 'Users', av.adminUsers(ctx, { email, user: email ? findUserByEmail(db, email) : null }));
  });
  route('POST', '/admin/users/:id/reset-link', A, (ctx, { id }) => {
    const r = issueResetLink(db, ctx.user.id, id);
    const link = `${origin(ctx)}/reset/${r.token}`;
    return page(ctx, 'Users', av.adminUsers(ctx, { email: r.email, user: findUserByEmail(db, r.email), resetLink: link, minutes: r.minutes }));
  });
  route('POST', '/admin/brands/:id/verify-bank', A, (ctx, { id }) => {
    // The form carries the bank_updated_at the admin checked; a change since then is refused.
    verifyBank(db, ctx.user.id, id, { expectedUpdatedAt: String(ctx.form.bank_updated_at ?? '') });
    return ok(ctx, ctx.form.back === '/admin/brands' ? '/admin/brands' : '/admin/payouts', 'Bank account marked verified.');
  });
  route('POST', '/admin/brands/:id/suspend', A, (ctx, { id }) => {
    suspendBrand(db, ctx.user.id, id, ctx.form.reason);
    return ok(ctx, '/admin/brands', 'Brand suspended: signed out, hidden from shops, payouts on hold. Open orders are listed on its row.');
  });
  route('POST', '/admin/brands/:id/reinstate', A, (ctx, { id }) => {
    reinstateBrand(db, ctx.user.id, id);
    return ok(ctx, '/admin/brands', 'Brand reinstated: live again and payouts released.');
  });
  route('POST', '/admin/retailers/:id/suspend', A, (ctx, { id }) => {
    suspendRetailer(db, ctx.user.id, id, ctx.form.reason);
    return ok(ctx, `/admin/retailers/${Number(id)}`, 'Shop suspended.');
  });
  route('POST', '/admin/retailers/:id/reinstate', A, (ctx, { id }) => {
    const r = reinstateRetailer(db, ctx.user.id, id);
    return ok(ctx, `/admin/retailers/${Number(id)}`, `Shop reinstated with its previous limit (${inr(r.limit)}) and KYC checks.`);
  });
  route('GET', '/admin/brands', A, (ctx) => {
    // Suspension state, legal name (with a recent change flagged) and open orders, for the suspend and penny-drop checks.
    const since = new Date(clock.now().getTime() - 30 * 86400_000).toISOString();
    const extra = db.prepare(
      `SELECT legal_name, suspended_at,
              (SELECT COUNT(*) FROM orders o WHERE o.brand_id = brands.id AND o.status IN ('placed','accepted','shipped')) AS open_orders,
              (SELECT MAX(a.created_at) FROM audit_log a WHERE a.entity = 'brand' AND a.entity_id = brands.id AND a.action = 'update_profile' AND a.detail LIKE '%"legalTo"%' AND a.created_at >= ?) AS legal_changed_at
       FROM brands WHERE id = ?`,
    );
    const brands = adminBrandList(db).map((b) => ({ ...b, ...extra.get(since, b.id) }));
    return page(ctx, 'Brands', av.adminBrands(ctx, { brands }));
  });
  route('GET', '/admin/orders', A, (ctx) => {
    const q = String(ctx.req.query.get('q') || '').slice(0, 80);
    const status = String(ctx.req.query.get('status') || '');
    return page(ctx, 'Orders', av.adminOrders(ctx, { orders: searchOrders(db, { q, status }), q, status }));
  });
  route('GET', '/admin/orders/:id', A, (ctx, { id }) => {
    const o = getOrderAny(db, id);
    return page(ctx, `Order #${o.id}`, av.adminOrderDetail(ctx, { o }));
  });
  route('POST', '/admin/orders/:id/cancel', A, (ctx, { id }) => {
    adminCancelOrder(db, ctx.user.id, id, ctx.form.reason);
    return ok(ctx, `/admin/orders/${Number(id)}`, 'Order cancelled; the shop and brand were notified.');
  });
  route('POST', '/admin/orders/:id/deliver', A, (ctx, { id }) => {
    if (String(ctx.form.proof || '').trim().length < 5) throw new AppError('Note how delivery was confirmed (e.g. courier POD, call with the shop).');
    markDelivered(db, { by: 'admin', userId: ctx.user.id }, id);
    return ok(ctx, `/admin/orders/${Number(id)}`, 'Marked delivered; payout scheduled.');
  });
  route('GET', '/admin', A, (ctx) => page(ctx, 'Admin', av.adminOverview(ctx, { m: platformMetrics(db), audit: recentAudit(db) })));
  route('POST', '/admin/jobs', A, (ctx) => {
    const r = runDailyJobs(db);
    const parts = [
      [r.reminders, 'payment reminders'], [r.overdue, 'overdue notices'], [r.dunning, 'follow-ups'], [r.nudges, 'deadline nudges'], [r.autoDelivered, 'auto-delivered'],
      [r.unpaidCancelled, 'unpaid Pay-now orders cancelled'], [r.unacceptedCancelled, 'unaccepted orders cancelled'], [r.holdsCancelled, 'held orders cancelled'], [r.commissionInvoices, 'commission invoices issued'],
    ].filter(([n]) => n).map(([n, what]) => `${n} ${what}`);
    return ok(ctx, '/admin', `Daily jobs done: ${parts.length ? parts.join(', ') : 'nothing was due'}.`);
  });
  route('GET', '/admin/kyc', A, (ctx) => page(ctx, 'KYC', av.adminKyc(ctx, pendingKyc(db))));
  route('POST', '/admin/retailers/:id/approve', A, (ctx, { id }) => {
    const checks = Object.fromEntries(KYC_CHECKS.map(([k]) => [k, ctx.form[`check_${k}`] === '1']));
    decideRetailer(db, ctx.user.id, id, { approve: true, limit: ctx.form.limit, checks });
    const capped = !Object.values(checks).every(Boolean);
    if (!config.net60) return ok(ctx, '/admin/kyc', 'Shop approved.');
    return ok(ctx, '/admin/kyc', capped ? `Shop approved with Net 60 capped at ${inr(RULES.creditUnverifiedMaxPaise)} until all checks are done.` : 'Shop approved and Net 60 unlocked.');
  });
  route('POST', '/admin/retailers/:id/reject', A, (ctx, { id }) => {
    decideRetailer(db, ctx.user.id, id, { approve: false, reason: ctx.form.reason ?? '' });
    return ok(ctx, '/admin/kyc', 'Shop rejected.');
  });
  route('POST', '/admin/retailers/:id/limit', A, (ctx, { id }) => {
    setCreditLimit(db, ctx.user.id, id, ctx.form.limit, { checksDone: ctx.form.checks_done === '1' });
    return ok(ctx, '/admin/retailers', 'Credit limit updated.');
  });
  route('GET', '/admin/retailers', A, (ctx) => {
    const pg = Math.max(1, Math.min(1000, Number.parseInt(ctx.req.query.get('page'), 10) || 1));
    const q = String(ctx.req.query.get('q') || '').slice(0, 60);
    const rows = listRetailers(db, { limit: 101, offset: (pg - 1) * 100, q });
    return page(ctx, 'Retailers', av.adminRetailers(ctx, { retailers: rows.slice(0, 100), page: pg, hasNext: rows.length > 100, q, total: countRetailers(db) }));
  });
  route('GET', '/admin/retailers/:id', A, (ctx, { id }) => {
    const d = shopDetail(db, id);
    return page(ctx, d.r.shop_name, av.adminShop(ctx, { ...d, credit: creditSummary(db, d.r.id), st: statement(db, d.r.id) }));
  });
  route('GET', '/admin/retailers/:id/statement.csv', A, (ctx, { id }) => {
    const d = shopDetail(db, id);
    return csvResponse(`thokly-statement-${d.r.shop_name}.csv`, statementCsv(statement(db, d.r.id)));
  });
  route('POST', '/admin/brands/:id/approve', A, (ctx, { id }) => {
    decideBrand(db, ctx.user.id, id, { approve: true });
    return ok(ctx, '/admin/kyc', 'Brand approved and live.');
  });
  route('POST', '/admin/brands/:id/reject', A, (ctx, { id }) => {
    decideBrand(db, ctx.user.id, id, { approve: false, reason: ctx.form.reason ?? '' });
    return ok(ctx, '/admin/kyc', 'Brand rejected.');
  });
  route('GET', '/admin/receivables', A, (ctx) => page(ctx, 'Receivables', av.adminReceivables(ctx, { rec: receivables(db), upfront: awaitingUpfront(db) })));
  route('POST', '/admin/orders/:id/paid', A, (ctx, { id }) => {
    const ref = String(ctx.form.reference || '').trim();
    if (ref.length < 4) throw new AppError('Enter the payment reference (UTR).');
    const res = recordPayment(db, id, { userId: ctx.user.id, method: 'neft', reference: ref, expectedAmount: ctx.form.amount ?? null, paidOn: ctx.form.paid_on || null });
    return ok(ctx, '/admin/receivables', `Recorded ${inr(res.amount)} for order #${Number(id)}.`);
  });
  // One bank transfer for all the Pay-now orders of one checkout (several brands).
  route('POST', '/admin/checkouts/:ref/paid', A, (ctx, { ref: checkoutRef }) => {
    const ref = String(ctx.form.reference || '').trim();
    if (ref.length < 4) throw new AppError('Enter the payment reference (UTR).');
    const open = db
      .prepare("SELECT retailer_id, SUM(total_paise - credited_paise - allocated_paise) AS due FROM orders WHERE checkout_ref = ? AND terms = 'upfront' AND status = 'placed' AND payment_status = 'unpaid' GROUP BY retailer_id")
      .get(String(checkoutRef));
    if (!open) throw new AppError('These orders are no longer waiting for payment.');
    if (Number(ctx.form.amount) !== open.due) throw new AppError(`The amount due on these orders is now ${inr(open.due)}. Check and record again.`);
    const res = recordCheckoutPayment(db, open.retailer_id, String(checkoutRef), { amount: open.due, userId: ctx.user.id, method: 'neft', reference: ref, paidOn: ctx.form.paid_on || null });
    return ok(ctx, '/admin/receivables', `Recorded ${inr(res.amount)} for orders #${res.paid.join(', #')}.`);
  });
  route('GET', '/admin/receivables.csv', A, () => csvResponse('thokly-receivables.csv', receivablesCsv(db)));
  route('GET', '/admin/gstr8.csv', A, (ctx) => {
    const m = monthParam(ctx);
    return csvResponse(`thokly-gstr8${m ? `-${m}` : ''}.csv`, gstr8Csv(db, m));
  });
  route('GET', '/admin/commission-invoices', A, (ctx) => page(ctx, 'Commission invoices', av.adminCommissionInvoices(ctx, { invoices: listAllCommissionInvoices(db), lastMonth: previousMonth() })));
  route('GET', '/admin/commission-invoices/:id', A, (ctx, { id }) => {
    const inv = db.prepare('SELECT * FROM commission_invoices WHERE id = ?').get(Number(id) || 0);
    if (!inv) throw notFound('Invoice');
    const brand = db.prepare('SELECT * FROM brands WHERE id = ?').get(inv.brand_id);
    return page(ctx, `Invoice ${inv.invoice_no}`, mv.commissionInvoicePage(ctx, { inv, brand }));
  });
  route('POST', '/admin/commission-invoices', A, (ctx) => {
    const month = /^\d{4}-\d{2}$/.test(ctx.form.month || '') ? ctx.form.month : previousMonth();
    const n = issueCommissionInvoices(db, month);
    return ok(ctx, '/admin/commission-invoices', n ? `Issued ${n} commission invoice${n === 1 ? '' : 's'} for ${monthLabel(month)}.` : `No new invoices for ${monthLabel(month)} (already issued, or no delivered orders).`);
  });
  route('GET', '/admin/payouts.csv', A, () => csvResponse('thokly-payouts-due.csv', payoutsCsv(db)));
  route('GET', '/admin/payouts-bank.csv', A, (ctx) => csvResponse(`thokly-payouts-bank-${istDateInput(clock.now())}.csv`, payoutsBankCsv(db, ctx.req.query.get('batch'))));
  route('GET', '/admin/collections', A, (ctx) => {
    const pg = Math.max(1, Math.min(1000, Number.parseInt(ctx.req.query.get('page'), 10) || 1));
    return page(ctx, 'Collections', av.adminCollections(ctx, { rows: collectionsList(db), page: pg }));
  });
  route('POST', '/admin/collections/:id/payment', A, (ctx, { id }) => {
    const res = recordShopPayment(db, { retailerId: id, amount: ctx.form.amount, method: ctx.form.method, reference: ctx.form.reference, receivedOn: ctx.form.received_on || null, note: ctx.form.note, userId: ctx.user.id });
    return ok(ctx, '/admin/collections', `Payment recorded.${res.settled.length ? ` Settled order${res.settled.length === 1 ? '' : 's'} #${res.settled.join(', #')}.` : ''} Still due: ${inr(res.remaining)}.`);
  });
  route('POST', '/admin/collections/:id/promise', A, (ctx, { id }) => {
    setPromise(db, ctx.user.id, id, { date: ctx.form.date, note: ctx.form.note });
    return ok(ctx, '/admin/collections', 'Promise to pay saved.');
  });
  route('GET', '/admin/payouts', A, (ctx) => page(ctx, 'Payouts', av.adminPayouts(ctx, { groups: payoutsDue(db) })));
  route('GET', '/admin/payment-claims', A, (ctx) => {
    const status = ['pending', 'confirmed', 'rejected', 'all'].includes(ctx.req.query.get('status')) ? ctx.req.query.get('status') : 'pending';
    return page(ctx, 'Payments reported', av.adminPaymentClaims(ctx, { claims: listClaims(db, status) }));
  });
  route('POST', '/admin/payment-claims/:id/confirm', A, (ctx, { id }) => {
    const res = confirmClaim(db, ctx.user.id, id, { receivedOn: ctx.form.received_on });
    return ok(ctx, '/admin/payment-claims', `Payment of ${inr(res.amount)} recorded.`);
  });
  route('POST', '/admin/payment-claims/:id/reject', A, (ctx, { id }) => {
    rejectClaim(db, ctx.user.id, id, ctx.form.note);
    return ok(ctx, '/admin/payment-claims', 'Report rejected; the shop has been told why.');
  });
  route('GET', '/admin/refunds', A, (ctx) => {
    const s = String(ctx.req.query.get('status') || 'due');
    const status = ['due', 'sent', 'all'].includes(s) ? s : 'due';
    return page(ctx, 'Refunds', av.adminRefunds(ctx, { refunds: listRefunds(db, status), status }));
  });
  route('POST', '/admin/refunds/:id/sent', A, (ctx, { id }) => {
    const f = markRefundSent(db, ctx.user.id, id, ctx.form.reference);
    return ok(ctx, '/admin/refunds', `Refund of ${inr(f.amount_paise)} for order #${f.order_id} marked sent.`);
  });
  route('POST', '/admin/brands/:id/payout', A, (ctx, { id }) => {
    if (!ctx.form.orders || ctx.form.amount === undefined) throw new AppError('Reload the payouts page and try again.');
    const res = markPayoutSent(db, ctx.user.id, id, ctx.form.reference, { orderIds: ctx.form.orders, expectedAmount: ctx.form.amount });
    return ok(ctx, '/admin/payouts', `Payout of ${inr(res.amount)} recorded for ${res.count} order(s).`);
  });
  route('GET', '/admin/issues', A, (ctx) => {
    const s = String(ctx.req.query.get('status') || 'open');
    const status = ['open', 'credited', 'reshipped', 'rejected', 'all'].includes(s) ? s : 'open';
    return page(ctx, 'Problems', av.adminIssues(ctx, { issues: listIssues(db, status), status }));
  });
  route('POST', '/admin/issues/:id/resolve', A, (ctx, { id }) => {
    const amount = ctx.form.amount ? toPaise(ctx.form.amount) : undefined;
    if (ctx.form.amount && amount === null) throw new AppError('Enter the credit amount in rupees.');
    resolveIssue(db, ctx.user.id, id, { action: ctx.form.action, chargeTo: ctx.form.charge_to, note: ctx.form.note, amount });
    return ok(ctx, '/admin/issues', 'Problem resolved; both sides notified.');
  });
  route('GET', '/admin/returns', A, (ctx) => {
    const s = String(ctx.req.query.get('status') || 'requested');
    const status = ['requested', 'approved', 'rejected', 'all'].includes(s) ? s : 'requested';
    return page(ctx, 'Returns', av.adminReturns(ctx, { returns: listReturns(db, status), status }));
  });
  route('POST', '/admin/returns/:id/resolve', A, (ctx, { id }) => {
    const decision = ctx.form.decision;
    if (decision !== 'approve' && decision !== 'reject') throw new AppError('Choose approve or reject.');
    resolveReturn(db, ctx.user.id, id, { approve: decision === 'approve', note: ctx.form.note, amount: ctx.form.amount });
    return ok(ctx, '/admin/returns', decision === 'approve' ? 'Goods received; credit note issued.' : 'Return rejected.');
  });
  route('POST', '/admin/returns/:id/pickup', A, (ctx, { id }) => {
    arrangePickup(db, ctx.user.id, id, { courier: ctx.form.courier, awb: ctx.form.awb });
    return ok(ctx, '/admin/returns', 'Pickup booked; the shop and the brand have the AWB.');
  });

  // ---------- password reset (verified by Thokly support) ----------
  route('GET', '/forgot', ANY, (ctx) => page(ctx, 'Forgot password', mv.forgotPage(ctx, { emailOn: emailEnabled(), sent: ctx.req.query.get('sent') === '1' })));
  route('POST', '/forgot', ANY, (ctx) => {
    if (!emailEnabled()) return redirect(ctx, '/forgot');
    if (tooFast(ctx)) return slowDown(ctx, 'Forgot password', mv.forgotPage(ctx, { emailOn: true, error: 'Too many requests from your network. Please wait a minute and try again.' }));
    try {
      requestPasswordReset(db, ctx.form.email, origin(ctx));
    } catch (e) {
      if (e instanceof AppError) return page(ctx, 'Forgot password', mv.forgotPage(ctx, { emailOn: true, error: e.message }), 400);
      throw e;
    }
    // Same answer whether or not the email has an account.
    return redirect(ctx, '/forgot?sent=1');
  });
  route('GET', '/reset/:token', ANY, (ctx, { token }) => {
    const ok = Boolean(checkResetToken(db, token));
    return page(ctx, 'Set a new password', mv.resetPage(ctx, { token, valid: ok }), ok ? 200 : 410);
  });
  route('POST', '/reset/:token', ANY, (ctx, { token }) => {
    if (tooFast(ctx)) return slowDown(ctx, 'Set a new password', mv.resetPage(ctx, { token, valid: true, error: 'Too many attempts. Please wait a minute.' }));
    try {
      resetPassword(db, token, ctx.form);
      return redirect(ctx, '/login', ['ok', 'Password updated. Please log in with your new password.']);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return page(ctx, 'Set a new password', mv.resetPage(ctx, { token, valid: Boolean(checkResetToken(db, token)), error: e.message }), 400);
    }
  });

  // ---------- legal ----------
  route('GET', '/legal/:page', ANY, (ctx, { page: name }) => {
    const doc = mv.legalPage(ctx, name);
    if (!doc) throw notFound('Page');
    return page(ctx, doc.title, doc.body);
  });

  // ---------- notification preferences ----------
  route('POST', '/account/whatsapp', LOGGED, (ctx) => {
    const on = ctx.form.on === '1';
    setWhatsAppOptIn(db, ctx.user.id, on);
    return ok(ctx, back(ctx, '/notifications'), on ? 'WhatsApp updates turned on.' : 'WhatsApp updates turned off.');
  });

  // ---------- account security ----------
  route('GET', '/account/password', LOGGED, (ctx) => page(ctx, 'Change password', mv.passwordPage(ctx)));
  route('POST', '/account/password', LOGGED, (ctx) => {
    if (tooFast(ctx)) return slowDown(ctx, 'Change password', mv.passwordPage(ctx, { error: 'Too many attempts. Please wait a minute.' }));
    try {
      const r = changePassword(db, ctx.user.id, ctx.session.token_hash, ctx.form);
      return ok(ctx, homeFor(ctx.user.role), `Password updated.${r.signedOut ? ` Signed out ${r.signedOut} other device${r.signedOut === 1 ? '' : 's'}.` : ''}`);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return page(ctx, 'Change password', mv.passwordPage(ctx, { error: e.message }), 400);
    }
  });

  // ---------- notifications ----------
  route('GET', '/notifications', LOGGED, (ctx) => {
    return page(ctx, 'Notifications', mv.notificationsPage(ctx, { items: listNotifications(db, ctx.user.id) }));
  });
  route('POST', '/notifications/read', LOGGED, (ctx) => {
    markAllRead(db, ctx.user.id);
    return redirect(ctx, '/notifications');
  });

  // ---------- request handling ----------
  const handle = function handle(raw) {
    const rawMethod = String(raw.method || 'GET').toUpperCase();
    const method = rawMethod === 'HEAD' ? 'GET' : rawMethod; // HEAD is answered like GET (the server drops the body)
    let url;
    try {
      // Origin-form targets ("/x", "//x") are always paths on this site, never protocol-relative URLs.
      const target = String(raw.url || '/');
      url = target.startsWith('/') ? new URL(`http://local${target}`) : new URL(target, 'http://local');
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('bad scheme');
    } catch {
      return finalize({ setCookies: [] }, { status: 400, body: 'Bad request' });
    }
    const headers = raw.headers || {};
    const cookies = parseCookies(headers.cookie);
    const ctx = {
      req: { method, path: url.pathname, query: url.searchParams, headers, ip: raw.ip || '' },
      cookies,
      setCookies: [],
      form: {},
      files: [],
      user: null,
      session: null,
      flash: null,
      csrf: '',
    };

    try {
      // Product photos: no session work (and never consume a flash message) for image requests.
      if (method === 'GET' && url.pathname.startsWith('/uploads/')) {
        const m = matchRoute(routes, method, url.pathname);
        if (!m) throw new AppError('Image not found.', 404);
        return finalize(ctx, m.route.handler(ctx, m.params));
      }
      // Session
      const session = loadSession(db, cookies[SESSION_COOKIE]);
      if (session) {
        const user = loadActor(db, session.user_id);
        if (user) {
          ctx.session = session;
          ctx.user = user;
        }
      }
      // CSRF token: session-bound when logged in, double-submit cookie otherwise.
      if (ctx.session) {
        ctx.csrf = ctx.session.csrf;
      } else {
        const c = cookies[CSRF_COOKIE];
        ctx.csrf = c && /^[\w-]{20,64}$/.test(c) ? c : randomToken(24);
        if (c !== ctx.csrf) ctx.setCookies.push(cookieStr(CSRF_COOKIE, ctx.csrf, { maxAge: 7 * 86400 }));
      }
      // Flash (one-time message)
      if (ctx.session?.flash) {
        ctx.flash = safeJson(ctx.session.flash);
        db.prepare('UPDATE sessions SET flash = NULL WHERE token_hash = ?').run(ctx.session.token_hash);
      } else if (cookies[FLASH_COOKIE]) {
        ctx.flash = safeJson(cookies[FLASH_COOKIE]);
        ctx.setCookies.push(cookieStr(FLASH_COOKIE, '', { maxAge: 0 }));
      }

      const match = matchRoute(routes, method, url.pathname);
      if (!match) {
        const allowed = [...new Set(routes.filter((r) => r.re.test(url.pathname)).map((r) => r.method))];
        if (allowed.length) {
          const e = new AppError('Method not allowed.', 405);
          e.allow = allowed.includes('GET') ? [...allowed, 'HEAD'].join(', ') : allowed.join(', ');
          throw e;
        }
        throw new AppError('We could not find that page.', 404);
      }

      if (method === 'POST') {
        const ctype = String(headers['content-type'] || '').toLowerCase();
        if (ctype.startsWith('multipart/form-data') && MULTIPART_PATHS.test(url.pathname)) {
          try {
            const parsed = parseMultipart(raw.body, headers['content-type']);
            ctx.form = parsed.fields;
            ctx.files = parsed.files;
          } catch (e) {
            if (e instanceof MultipartError) throw new AppError(`Upload failed: ${e.message}`, 400);
            throw e;
          }
        } else if (ctype.startsWith('application/x-www-form-urlencoded')) {
          ctx.form = Object.fromEntries(new URLSearchParams(Buffer.isBuffer(raw.body) ? raw.body.toString('utf8') : String(raw.body || '')));
        } else {
          throw new AppError('Unsupported form encoding.', 415);
        }
        if (String(headers['sec-fetch-site'] || '') === 'cross-site') throw new AppError('Cross-site form submissions are not allowed.', 403);
        if (headers.origin && !sameOrigin(headers)) throw new AppError('Cross-site form submissions are not allowed.', 403);
        if (!safeEqual(ctx.form._csrf, ctx.csrf)) {
          // A stale session cookie (expired or logged out elsewhere): send them to log in instead of a dead end.
          if (cookies[SESSION_COOKIE] && !ctx.session) {
            if (url.pathname === '/logout') {
              ctx.setCookies.push(cookieStr(SESSION_COOKIE, '', { maxAge: 0 }));
              return finalize(ctx, redirect(ctx, '/'));
            }
            const next = back(ctx, '');
            return finalize(ctx, redirect(ctx, `/login${next ? `?next=${encodeURIComponent(next)}` : ''}`, ['info', 'Your session expired. Please log in again.']));
          }
          throw new AppError('Your form expired. Please go back, refresh the page and try again.', 403);
        }
      }

      if (match.route.roles) {
        if (!ctx.user) {
          if (method === 'GET') return finalize(ctx, redirect(ctx, `/login?next=${encodeURIComponent(url.pathname + url.search)}`));
          throw new AppError('Please log in again.', 401);
        }
        if (!match.route.roles.includes(ctx.user.role)) throw forbidden();
      }

      if (ctx.user) {
        ctx.unread = unreadCount(db, ctx.user.id);
        if (ctx.user.role === 'retailer') {
          ctx.cart = cartQtys(db, ctx.user.retailer.id);
          ctx.cartCount = ctx.cart.size;
        }
      }

      const res = match.route.handler(ctx, match.params);
      return finalize(ctx, res);
    } catch (err) {
      return finalize(ctx, handleError(ctx, err));
    }
  };

  function handleError(ctx, err) {
    if (err instanceof AppError) {
      // Business-rule errors on form posts go back to the page with a message.
      if (ctx.req.method === 'POST' && err.status === 400) {
        return redirect(ctx, back(ctx, ctx.user ? homeFor(ctx.user.role) : '/'), ['error', err.message, keptForm(ctx)]);
      }
      if (err.status === 401) return redirect(ctx, '/login', ['error', err.message]);
      const res = page(ctx, 'Error', pub.errorPage(ctx, { status: err.status, message: err.message }), err.status);
      if (err.allow) res.headers = { Allow: err.allow };
      return res;
    }
    if (/UNIQUE constraint failed/.test(String(err?.message))) {
      return redirect(ctx, back(ctx, '/'), ['error', 'That record already exists.']);
    }
    console.error('[thokly] unhandled error', err);
    return page(ctx, 'Error', pub.errorPage(ctx, { status: 500, message: 'Sorry, something broke on our side. Please try again.' }), 500);
  }

  function finalize(ctx, res) {
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...(res.headers || {}) };
    // A response may name a file on disk instead of a body; the HTTP server streams it.
    return { status: res.status || 200, headers, cookies: ctx.setCookies || [], body: res.body ?? '', ...(res.file ? { file: res.file } : {}) };
  }

  // Lets the HTTP server allow the large problem-photo limit only for a real, unexpired session (looked up in the DB
  // before the body is buffered), never for a forged or absent cookie.
  handle.hasActiveSession = (cookieHeader) => {
    try {
      return Boolean(loadSession(db, parseCookies(cookieHeader)[SESSION_COOKIE]));
    } catch {
      return false;
    }
  };
  return handle;
}

function statementCsv(st) {
  const rows = [
    ...(st.from ? [{ date: `${st.from}T00:00:00+05:30`, kind: 'opening', ref: '', text: 'Opening balance', debit: 0, credit: 0, balance: st.opening }] : []),
    ...st.rows,
    ...(st.to ? [{ date: `${st.to}T23:59:00+05:30`, kind: 'opening', ref: '', text: 'Closing balance', debit: 0, credit: 0, balance: st.closing }] : []),
  ];
  return toCsv(rows, [
    { label: 'Date', value: (r) => istDateInput(r.date) }, // IST calendar date, as on the statement page
    { label: 'Type', value: (r) => ({ invoice: 'Invoice', credit: 'Credit note', payment: 'Payment', refund: 'Refund', opening: '' })[r.kind] ?? r.kind },
    { label: 'Reference', key: 'ref' },
    { label: 'Details', key: 'text' },
    { label: 'Debit', value: (r) => rupees(r.debit) },
    { label: 'Credit', value: (r) => rupees(r.credit) },
    { label: 'Balance', value: (r) => rupees(r.balance) },
  ]);
}

function matchRoute(routes, method, path) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.re.exec(path);
    if (!m) continue;
    const params = {};
    r.keys.forEach((k, i) => {
      try {
        params[k] = decodeURIComponent(m[i + 1]);
      } catch {
        params[k] = m[i + 1];
      }
    });
    return { route: r, params };
  }
  return null;
}

function safeJson(s) {
  try {
    const v = JSON.parse(s);
    if (v && typeof v.text === 'string' && ['ok', 'error', 'info'].includes(v.type)) return v;
  } catch {
    /* ignore */
  }
  return null;
}

export { html, clock };
