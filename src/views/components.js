import { html, raw } from '../lib/html.js';
import { inr, pct, paiseToInput } from '../lib/money.js';
import { fmtDate, istDateInput, clock } from '../lib/dates.js';
import { stateName, sgstLabel } from '../lib/gstin.js';
import { CATEGORY_BY_SLUG, config } from '../config.js';
import { icon, iconPaths, CATEGORY_ICON, productIconName } from './icons.js';
import { qrSvg } from '../lib/qr.js';
import { posted, pv } from './posted.js';

export { icon };

export const csrf = (ctx) => html`<input type="hidden" name="_csrf" value="${ctx.csrf}">`;

let svgSeq = 0;
function hash(s) {
  let h = 2166136261;
  for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return h >>> 0;
}

// Deep, muted brand colours for monograms (white initials stay readable on all of them).
const PALETTES = [
  ['#2f3aa5', '#2f3aa5'],
  ['#9a3412', '#9a3412'],
  ['#115e59', '#115e59'],
  ['#831843', '#831843'],
  ['#3f6212', '#3f6212'],
  ['#1e3a8a', '#1e3a8a'],
  ['#854d0e', '#854d0e'],
  ['#5b21b6', '#5b21b6'],
];

export function brandColor(name) {
  return PALETTES[hash(name) % PALETTES.length];
}

export function monogram(name, extraClass = '') {
  const [a] = brandColor(name);
  const initials = String(name)
    .split(/\s+/)
    .filter((w) => /^[\p{L}\p{N}]/u.test(w))
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
  return html`<span class="monogram ${extraClass}" aria-hidden="true">${raw(
    `<svg viewBox="0 0 48 48" width="100%" height="100%" role="presentation"><rect width="48" height="48" rx="12" fill="${a}"/><text x="24" y="30.5" text-anchor="middle" font-family="'Iowan Old Style', Georgia, serif" font-weight="700" font-size="18" letter-spacing=".5" fill="#fff">${escapeXml(initials)}</text></svg>`,
  )}</span>`;
}

function escapeXml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// Quiet per-category tints for products without a photo: [background, pattern, icon].
const TINTS = {
  'home-decor': ['#f3ebe3', '#e7d9ca', '#8a5a35'],
  kitchen: ['#e8efe9', '#d4e1d7', '#3c6b4f'],
  textiles: ['#ebeaf4', '#d9d7ea', '#4a4790'],
  food: ['#f4eedf', '#e7dcc0', '#86621c'],
  beauty: ['#f3e8ec', '#e6d3db', '#8a3f5c'],
  stationery: ['#e8eef3', '#d3dfe8', '#355a77'],
  kids: ['#f2efdf', '#e3dec0', '#6f6420'],
  jewellery: ['#eee8f2', '#ddd2e6', '#64407e'],
};

/** Placeholder artwork for products without a photo: category tint, fine dot texture, category line icon. */
export function productArt(p, { size = 'card' } = {}) {
  const [bg, dot, ink] = TINTS[p.category] || ['#efede8', '#e0ddd5', '#5c5a54'];
  const id = `d${p.id}${size}${++svgSeq}`; // unique per render: several cards of one product can share a page
  return raw(
    `<svg viewBox="0 0 400 300" preserveAspectRatio="xMidYMid slice" role="img" aria-label="${escapeXml(p.name)}"><defs><pattern id="${id}" width="14" height="14" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.3" fill="${dot}"/></pattern></defs><rect width="400" height="300" fill="${bg}"/><rect width="400" height="300" fill="url(#${id})"/><circle cx="200" cy="${size === 'pdp' ? 140 : 150}" r="54" fill="#fff" opacity=".82"/><g transform="translate(176 ${size === 'pdp' ? 116 : 126}) scale(2)" fill="none" stroke="${ink}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${iconPaths(productIconName(p, CATEGORY_ICON[p.category] || 'bag'))}</g>${size === 'pdp' ? `<text x="200" y="232" text-anchor="middle" font-family="system-ui, sans-serif" font-size="12" font-weight="600" letter-spacing="1.2" fill="${ink}" opacity=".7">PHOTO COMING SOON</text>` : ''}</svg>`,
  );
}

/** Real product photo when the brand uploaded one, generated artwork otherwise. */
export function productVisual(p, opts = {}) {
  if (p.image_path) return html`<img src="/uploads/${p.image_path}" alt="${p.name}" loading="lazy" decoding="async">`;
  return productArt(p, opts);
}

const STATUS = {
  placed: ['New', 'b-amber'],
  accepted: ['Accepted', 'b-blue'],
  shipped: ['Shipped', 'b-blue'],
  delivered: ['Delivered', 'b-green'],
  declined: ['Declined', 'b-red'],
  cancelled: ['Cancelled', 'b-gray'],
};
export const statusBadge = (s) => {
  const [label, cls] = STATUS[s] || [s, 'b-gray'];
  return html`<span class="badge ${cls}">${label}</span>`;
};

/** Order status as shown to people ("placed" reads "New"). */
export const statusLabel = (s) => STATUS[s]?.[0] ?? s;

const WORDS = { eligible: 'Scheduled', not_received: 'Not received', thokly: 'Thokly' };
/** Payment, payout, return and problem-report states in plain words: "unpaid" -> "Unpaid". */
export function humanStatus(s) {
  if (!s) return '';
  if (WORDS[s]) return WORDS[s];
  const t = String(s).replace(/_/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function paymentBadge(o, now = new Date().toISOString()) {
  if (o.payment_status === 'paid') return html`<span class="badge b-green">Paid</span>`;
  if (o.payment_status === 'refunded') return o.refund_due ? html`<span class="badge b-amber">Refund on its way</span>` : html`<span class="badge b-gray">Refunded</span>`;
  if (o.payment_status === 'void') return html`<span class="badge b-gray">—</span>`;
  if (o.due_at && o.due_at < now) return html`<span class="badge b-red">Overdue</span>`;
  if (o.due_at) return html`<span class="badge b-amber">Due ${fmtDate(o.due_at)}</span>`;
  return html`<span class="badge b-gray">Net 60</span>`;
}

export const kycBadge = (s) =>
  s === 'approved' ? html`<span class="badge b-green">Verified</span>` : s === 'rejected' ? html`<span class="badge b-red">Rejected</span>` : html`<span class="badge b-amber">Verification pending</span>`;

export function marginBadge(bp) {
  const cls = bp >= 4000 ? 'b-green' : bp >= 2500 ? 'b-blue' : 'b-amber';
  return html`<span class="badge ${cls}" title="Retailer margin at MRP">${pct(Math.round(bp / 100) * 100)} margin</span>`;
}

/** Quantity in whole case packs, up to the stock (public/app.js wires up − and +). */
export function packStepper(p, units = p.case_pack, label = 'Quantity (units)') {
  const max = Math.floor(p.stock / p.case_pack) * p.case_pack;
  const value = Math.min(max, Math.max(p.case_pack, Math.round(units / p.case_pack) * p.case_pack));
  return html`<div class="qty" data-step="${p.case_pack}" data-max="${max}">
    <button type="button" data-delta="-1" aria-label="Fewer">−</button>
    <input type="number" name="qty" value="${value}" min="${p.case_pack}" step="${p.case_pack}" max="${max}" aria-label="${label}">
    <button type="button" data-delta="1" aria-label="More">+</button>
  </div>`;
}

/**
 * Product tile. With a shop's ctx it also adds to the cart in one tap and shows what is already there; the add
 * comes back to `#${at}-${p.id}`, so give each section on a page its own `at`.
 */
export function productCard(p, { ctx = null, showBrand = true, publicView = false, at = 'p' } = {}) {
  const out = p.stock < p.case_pack;
  if (publicView) {
    return html`<article class="pcard">
    <a class="art" href="/products/${p.id}" tabindex="-1" aria-hidden="true">${productVisual(p)}</a>
    <div class="body">
      ${showBrand ? html`<a class="brandname" href="/brands/${p.brand_slug}">${p.brand_name}</a>` : ''}
      <a class="name" href="/products/${p.id}">${p.name}</a>
      <div class="price"><span class="mrp">MRP ${inr(p.mrp_paise)}</span></div>
      <div class="meta"><span class="badge b-blue">Wholesale price after sign-up</span>${p.case_pack > 1 ? html`<span class="badge b-gray">Pack of ${p.case_pack}</span>` : ''}</div>
    </div>
  </article>`;
  }
  const shop = ctx?.user?.retailer;
  const buyable = shop && !out && shop.kyc_status !== 'rejected' && !(p.brand_scheme === 'composition' && p.brand_state !== shop.state_code);
  const inCart = ctx?.cart?.get(p.id);
  return html`<article class="pcard" id="${at}-${p.id}">
    <a class="art" href="/products/${p.id}" tabindex="-1" aria-hidden="true">${productVisual(p)}</a>
    <div class="body">
      ${showBrand ? html`<a class="brandname" href="/brands/${p.brand_slug}">${p.brand_name}</a>` : ''}
      <a class="name" href="/products/${p.id}">${p.name}</a>
      <div class="price"><span class="ws">${inr(p.wholesale_paise)}</span><span class="mrp">MRP ${inr(p.mrp_paise)}</span></div>
      <div class="meta">
        ${marginBadge(p.margin_bp)}
        ${p.case_pack > 1 ? html`<span class="badge b-gray">Pack of ${p.case_pack}</span>` : ''}
        ${out ? html`<span class="badge b-red">Out of stock</span>` : ''}
      </div>
      ${p.last_qty ? html`<small class="muted">Last order: ${p.last_qty} units</small>` : ''}
      ${
        buyable
          ? html`<form method="post" action="/cart/add" class="quickadd">
        ${csrf(ctx)}<input type="hidden" name="product_id" value="${p.id}"><input type="hidden" name="at" value="${at}-${p.id}">
        ${packStepper(p, p.last_qty, `Quantity of ${p.name} (units)`)}
        <button class="btn btn-primary btn-sm" type="submit" aria-label="Add ${p.name} to cart">Add</button>
      </form>`
          : ''
      }
      ${inCart ? html`<a class="incart" href="/cart">${icon('check', { size: 13 })} ${inCart} in cart</a>` : ''}
    </div>
  </article>`;
}

export function brandCard(b) {
  return html`<a class="bcard" href="/brands/${b.slug}">
    ${monogram(b.name)}
    <div>
      <h2 class="h3">${b.name}</h2>
      <p>${b.tagline || CATEGORY_BY_SLUG[b.category]?.label}</p>
      <p>${b.city}, ${stateName(b.state_code)} · Min ${inr(b.min_order_paise)}${b.stockists ? ` · ${b.stockists} shop${b.stockists === 1 ? '' : 's'}` : ''}</p>
    </div>
  </a>`;
}

export function timeline(o) {
  if (o.status === 'declined' || o.status === 'cancelled') {
    return html`<div class="notice bad">This order was ${o.status}${o.decline_reason ? html`: “${o.decline_reason}”` : ''}.</div>`;
  }
  const steps = [
    ['Placed', o.placed_at],
    ['Accepted', o.accepted_at],
    ['Shipped', o.shipped_at],
    ['Delivered', o.delivered_at],
  ];
  const lastDone = steps.reduce((acc, s, i) => (s[1] ? i : acc), 0);
  return html`<ol class="timeline">${steps.map(
    ([label, when], i) => html`<li class="${when ? 'done' : ''} ${i === lastDone ? 'current' : ''}">${label}<span class="when">${when ? fmtDate(when) : ''}</span></li>`,
  )}</ol>`;
}

export function creditMeter(c) {
  return html`<div class="credit">
    <div class="nums"><span>Available Net 60 credit</span><span>Limit ${inr(c.limit)}</span></div>
    <div class="avail">${inr(c.available)}</div>
    <meter min="0" max="10000" low="7000" high="9000" optimum="0" value="${c.usedBp}" aria-label="Credit used">${pct(c.usedBp)}</meter>
    <div class="nums"><span>Used ${inr(c.outstanding)}</span>${c.overdue.length ? html`<span class="badge b-red">${inr(c.overdueAmount)} overdue</span>` : ''}</div>
  </div>`;
}

// Older call sites pass an emoji; each maps to a line icon.
const EMPTY_ICONS = { '📭': 'inbox', '📦': 'package', '🔍': 'search', '💸': 'wallet', '🧾': 'receipt', '🎉': 'check-circle', '🙈': 'eye-off', '🎁': 'gift', '🏪': 'store', '🕊️': 'clock', '🕊': 'clock', '✅': 'check-circle', '🛒': 'cart', '🏷️': 'tag', '🏷': 'tag', '📒': 'book', '📍': 'map-pin', '🔔': 'bell' };

export function emptyState(iconName, title, text, action = '') {
  return html`<div class="empty"><div class="empty-icon">${icon(EMPTY_ICONS[iconName] || iconName, { size: 26 })}</div><h2 class="h3">${title}</h2><p>${text}</p>${action}</div>`;
}

export function pagination(basePath, query, page, pages) {
  if (pages <= 1) return '';
  const link = (p) => {
    const q = new URLSearchParams(query);
    q.set('page', String(p));
    return `${basePath}?${q.toString()}`;
  };
  return html`<nav class="pagination" aria-label="Pages">
    ${page > 1 ? html`<a class="btn btn-ghost btn-sm" href="${link(page - 1)}">${icon('arrow-left', { size: 15 })} Previous</a>` : ''}
    <span class="btn btn-sm muted">Page ${page} of ${pages}</span>
    ${page < pages ? html`<a class="btn btn-ghost btn-sm" href="${link(page + 1)}">Next ${icon('arrow-right', { size: 15 })}</a>` : ''}
  </nav>`;
}

/** "Free shipping" / "Shipping ₹150 per order · free above ₹5,000". */
export function shippingPolicy(feePaise, freeAbovePaise) {
  if (!feePaise) return 'Free shipping';
  return `Shipping ${inr(feePaise)} per order${freeAbovePaise ? ` · free above ${inr(freeAbovePaise)}` : ''}`;
}

export function moneyRow(label, paise, cls = '') {
  return html`<div class="row ${cls}"><span>${label}</span><span>${inr(paise)}</span></div>`;
}

/** Goods value + freight rows for an order or a cart group. */
export function valueRows(o) {
  const goods = o.subtotal_paise ?? o.subtotal;
  const ship = o.shipping_paise ?? o.shipping ?? 0;
  return [moneyRow('Goods (taxable)', goods), ship ? moneyRow('Freight & packing (taxable)', ship) : ''];
}

export function taxRows(o) {
  return o.inter_state || o.interState
    ? moneyRow('IGST', o.igst_paise ?? o.igst)
    : [moneyRow('CGST', o.cgst_paise ?? o.cgst), moneyRow(sgstLabel(o.ship_state_code ?? o.shipState), o.sgst_paise ?? o.sgst)];
}

/** Most UPI apps cap a single payment at ₹1,00,000; above that the QR leaves the amount to the payer. */
export const UPI_MAX_PAISE = 1_00_000_00;

/** UPI payment link (NPCI deep-link format) for Thokly's collection account, with our reference in the note. */
export function upiLink(amountPaise, ref) {
  const q = [`pa=${config.payTo.upi}`, `pn=${encodeURIComponent(config.payTo.accountName)}`];
  if (amountPaise > 0 && amountPaise <= UPI_MAX_PAISE) q.push(`am=${(amountPaise / 100).toFixed(2)}`);
  q.push('cu=INR', `tn=${encodeURIComponent(`Thokly ${ref}`)}`);
  return `upi://pay?${q.join('&')}`;
}

/** Where and how to pay Thokly (production mode, until a payment gateway is integrated). */
export function payInstructions(o, amount) {
  const ref = `TK${o.id}`;
  const link = upiLink(amount, ref);
  const big = amount > UPI_MAX_PAISE;
  return html`<div class="payto">
    <strong>Pay ${inr(amount)} to Thokly</strong>
    <div class="payto-body">
      <figure class="upi-qr">${raw(qrSvg(link, { ecc: 'M', label: `UPI QR code: pay Thokly${big ? '' : ` ${inr(amount)}`}, reference ${ref}`, px: 148 }))}
        <figcaption>${big ? 'Scan with any UPI app and enter the amount' : 'Scan with any UPI app'}</figcaption></figure>
      <dl class="dl">
        <dt>UPI</dt><dd class="mono">${config.payTo.upi}</dd>
        <dt>Bank</dt><dd>${config.payTo.accountName}<br><span class="mono">A/c ${config.payTo.accountNo} · IFSC ${config.payTo.ifsc}</span></dd>
        <dt>Reference</dt><dd class="mono">${ref}</dd>
      </dl>
    </div>
    <a class="btn btn-accent btn-sm upi-open" href="${link}">Pay ${big ? '' : `${inr(amount)} `}in a UPI app</a>
    <small class="muted">${big ? `UPI apps usually allow up to ${inr(UPI_MAX_PAISE)} per payment: pay in parts or by bank transfer (NEFT/RTGS). ` : ''}Use the reference ${ref} so we can match your payment. We confirm within a few working hours and notify you.</small>
  </div>`;
}

/**
 * "Already paid?" for a shop: report the UTR so ops can confirm it, or, once reported, show that it is being checked.
 * While a report is pending the invoice is not chased as overdue and a Pay-now order is not auto-cancelled.
 */
export function paymentClaimBlock(ctx, { action, amount, claim }) {
  if (claim) {
    return html`<div class="notice info mt-10" role="status">${icon('clock', { size: 16 })}<strong>Payment reported:</strong> ${inr(claim.amount_paise)} by ${claim.method.toUpperCase()} on ${fmtDate(`${claim.paid_on}T12:00:00+05:30`)}, ref <span class="mono">${claim.reference}</span>. We are matching it with our bank statement and will confirm within a few working hours.</div>`;
  }
  const today = istDateInput(clock.now());
  // After an error (e.g. a date in the future), show the report again as it was typed.
  const p = posted(ctx, action);
  const method = pv(p, 'method', 'upi');
  return html`<details class="claim mt-10" ${p ? html`open` : ''}><summary class="btn btn-ghost btn-sm">Already paid? Send us the UTR</summary>
    <form method="post" action="${action}" class="grid-2 mt-10">${csrf(ctx)}
      <div class="field"><label for="claim_amount">Amount paid (₹)</label><input id="claim_amount" name="amount" inputmode="decimal" required value="${pv(p, 'amount', paiseToInput(amount))}"></div>
      <div class="field"><label for="claim_method">Paid by</label><select id="claim_method" name="method">${[['upi', 'UPI'], ['neft', 'NEFT / RTGS'], ['imps', 'IMPS'], ['cheque', 'Cheque'], ['other', 'Other']].map(([v, label]) => html`<option value="${v}" ${v === method ? html`selected` : ''}>${label}</option>`)}</select></div>
      <div class="field"><label for="claim_ref">UTR / UPI reference no.</label><input id="claim_ref" name="reference" required minlength="4" maxlength="60" autocomplete="off" class="mono" value="${pv(p, 'reference')}"></div>
      <div class="field"><label for="claim_date">Date paid</label><input id="claim_date" name="paid_on" type="date" required value="${pv(p, 'paid_on', today)}" max="${today}"></div>
      <div class="field field-wide m0"><button class="btn btn-primary" type="submit">Send payment details</button><div class="hint">We confirm within a few working hours. Until we do (up to 3 days), this is not marked overdue or cancelled.</div></div>
    </form></details>`;
}

/** wa.me deep link to Thokly support with a prefilled message. */
export function supportLink(text) {
  return `https://wa.me/${config.supportWhatsApp}?text=${encodeURIComponent(text)}`;
}

/** wa.me share link (no number: the user picks a chat). */
export function shareLink(text) {
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

export function helpCard(text, label = 'Need help? WhatsApp Thokly support') {
  return html`<div class="card help"><a class="btn btn-ghost btn-block" href="${supportLink(text)}" target="_blank" rel="noopener noreferrer">${icon('message')} ${label}</a><small class="muted">Mon–Sat, 9am–8pm · ${config.supportEmail}</small></div>`;
}
