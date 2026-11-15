import { html } from '../lib/html.js';
import { config } from '../config.js';
import { supportLink } from './components.js';
import { icon, logoMark } from './icons.js';

const NAV = {
  retailer: [
    ['/shop', 'Discover'],
    ['/brands', 'Brands'],
    ['/orders', 'Orders'],
    ['/account', 'Credit & account'],
  ],
  brand: [
    ['/brand', 'Dashboard'],
    ['/brand/orders', 'Orders'],
    ['/brand/products', 'Products'],
    ['/brand/shops', 'Shops'],
    ['/brand/payouts', 'Payouts'],
    ['/brand/settings', 'Settings'],
  ],
  // Groups keep the ops bar to one line: [label, [[href, label], ...]].
  admin: [
    ['/admin', 'Overview'],
    ['/admin/orders', 'Orders'],
    ['/admin/kyc', 'KYC'],
    ['/admin/retailers', 'Retailers'],
    ['Money', [['/admin/payment-claims', 'Payments reported'], ['/admin/collections', 'Collections'], ['/admin/receivables', 'Receivables'], ['/admin/payouts', 'Brand payouts'], ['/admin/refunds', 'Refunds to shops']]],
    ['Disputes', [['/admin/issues', 'Delivery problems'], ['/admin/returns', 'Returns']]],
    ['More', [['/admin/brands', 'Brands'], ['/admin/commission-invoices', 'Commission invoices'], ['/admin/picks', 'Discover picks'], ['/admin/users', 'Users & access']]],
  ],
};

/** The shop's account page: "Credit & account" while Net 60 is on, "Account" when Thokly sells Pay now only. */
export const accountLabel = () => (config.net60 ? 'Credit & account' : 'Account');

const flatNav = (nav) => nav.flatMap((item) => (Array.isArray(item[1]) ? item[1] : [item]));

function isCurrent(path, href) {
  if (href === '/brand' || href === '/admin') return path === href;
  return path === href || path.startsWith(`${href}/`);
}

function initials(s) {
  return (
    String(s || '')
      .split(/\s+/)
      .filter((w) => /^[\p{L}\p{N}]/u.test(w))
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join('') || '?'
  );
}

function accountMenu(ctx) {
  const u = ctx.user;
  const label = u.role === 'retailer' ? u.retailer?.shop_name : u.role === 'brand' ? u.brand?.name : 'Admin';
  const role = u.role === 'retailer' ? 'Shop' : u.role === 'brand' ? 'Brand' : 'Thokly ops';
  return html`<details class="menu">
    <summary class="account-btn"><span class="avatar" aria-hidden="true">${initials(label)}</span><span class="lbl" aria-hidden="true">${label}</span>${icon('chevron-down', { size: 15, cls: 'chev' })}<span class="sr-only">Account menu for ${label}</span></summary>
    <div class="menu-panel">
      <div class="who"><strong>${u.name}</strong>${u.email}<span class="role">${role}</span></div>
      ${u.role === 'retailer' ? html`<a href="/account">${icon('wallet', { size: 16 })} ${accountLabel()}</a><a href="/account/statement">${icon('file-text', { size: 16 })} Statement of account</a>` : ''}
      ${u.role === 'brand' ? html`<a href="/brand/settings">${icon('settings', { size: 16 })} Brand settings</a><a href="/brand/commission-invoices">${icon('receipt', { size: 16 })} Commission invoices</a>` : ''}
      <a href="/notifications">${icon('bell', { size: 16 })} Notifications</a>
      <a href="/account/password">${icon('lock', { size: 16 })} Change password</a>
      <form method="post" action="/logout">
        <input type="hidden" name="_csrf" value="${ctx.csrf}">
        <button type="submit">${icon('logout', { size: 16 })} Log out</button>
      </form>
    </div>
  </details>`;
}

export function layout(ctx, { title, body, wide = false }) {
  const u = ctx.user;
  const nav = u ? (u.role === 'retailer' ? NAV.retailer.map(([href, label]) => [href, href === '/account' ? accountLabel() : label]) : NAV[u.role]) : [];
  const path = ctx.req.path;
  const flash = ctx.flash ? html`<div class="flash flash-${ctx.flash.type}" role="status">${ctx.flash.text}</div>` : '';
  const navLinks = nav.map(([a, b]) => {
    if (!Array.isArray(b)) return html`<a href="${a}" ${isCurrent(path, a) ? html`aria-current="page"` : ''}>${b}</a>`;
    const active = b.some(([href]) => isCurrent(path, href));
    return html`<details class="menu navgroup"><summary class="${active ? 'active' : ''}">${a}${icon('chevron-down', { size: 14 })}</summary><div class="menu-panel">${b.map(([href, label]) => html`<a href="${href}" ${isCurrent(path, href) ? html`aria-current="page"` : ''}>${label}</a>`)}</div></details>`;
  });

  return html`<!doctype html>
<html lang="en-IN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title ? `${title} · Thokly` : 'Thokly: wholesale for independent Indian shops'}</title>
<meta name="description" content="Thokly helps independent shops buy from small Indian brands with low minimums${config.net60 ? ', 60-day payment terms' : ''} and free returns on first orders.">
<meta name="theme-color" content="#ffffff">
<meta property="og:site_name" content="Thokly">
<meta property="og:title" content="${title ? `${title} · Thokly` : 'Thokly: wholesale for independent Indian shops'}">
<meta property="og:description" content="Wholesale marketplace for India's independent shops: low minimums${config.net60 ? ', Net 60 terms' : ''} and free first-order returns.">
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/static/styles.css">
<script src="/static/app.js" defer></script>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header class="topbar">
  <div class="wrap topbar-inner">
    <a class="logo" href="${u ? homeFor(u.role) : '/'}" aria-label="Thokly home">${logoMark(28)}<span class="wordmark">thokly</span>${u?.role === 'brand' ? html`<span class="logo-tag">for brands</span>` : u?.role === 'admin' ? html`<span class="logo-tag">ops</span>` : ''}</a>
    ${u ? html`<nav class="mainnav" aria-label="Main">${navLinks}</nav>` : html`<nav class="mainnav" aria-label="Main"><a href="/#how">How it works</a><a href="/#brands">For brands</a></nav>`}
    <div class="top-actions">
      ${
        u
          ? html`
        ${u.role === 'retailer' ? html`<a class="iconlink" href="/cart" aria-label="${ctx.cartCount ? `Cart, ${ctx.cartCount} item${ctx.cartCount === 1 ? '' : 's'}` : 'Cart'}">${icon('cart', { size: 20 })}<span class="lbl">Cart</span>${ctx.cartCount ? html`<span class="count pill" aria-hidden="true">${ctx.cartCount}</span>` : ''}</a>` : ''}
        <a class="iconlink" href="/notifications" aria-label="${ctx.unread ? `Notifications, ${ctx.unread} unread` : 'Notifications'}"><span class="ic">${icon('bell', { size: 20 })}${ctx.unread ? html`<span class="count" aria-hidden="true">${ctx.unread > 99 ? '99+' : ctx.unread}</span>` : ''}</span></a>
        ${accountMenu(ctx)}
        <details class="menu mobile-nav"><summary class="iconlink">${icon('menu', { size: 20 })}<span class="sr-only">Menu</span></summary><nav class="menu-panel" aria-label="Mobile">${flatNav(nav).map(([href, label]) => html`<a href="${href}" ${isCurrent(path, href) ? html`aria-current="page"` : ''}>${label}</a>`)}</nav></details>`
          : html`<a class="btn btn-ghost btn-sm" href="/login">Log in</a><a class="btn btn-primary btn-sm" href="/signup/retailer">Join free</a>`
      }
    </div>
  </div>
</header>
<main class="wrap${wide ? ' wide' : ''}" id="main">
${flash}
${body}
</main>
<footer class="site">
  <div class="wrap footer-grid">
    <div class="footer-brand">
      <a class="logo" href="/" aria-label="Thokly home">${logoMark(26)}<span class="wordmark">thokly</span></a>
      <p>The wholesale marketplace for India's independent shops and the brands they love.</p>
      <p class="footer-legal">${config.company.legalName}<br>${config.company.city}, India</p>
    </div>
    <nav aria-label="For shops"><h2>For shops</h2><a href="/signup/retailer">Join as a shop</a><a href="/#how">${config.net60 ? 'How Net 60 works' : 'How it works'}</a><a href="/legal/credit-returns">${config.net60 ? 'Credit & returns' : 'Returns'}</a></nav>
    <nav aria-label="For brands"><h2>For brands</h2><a href="/signup/brand">Sell on Thokly</a><a href="/#brands">Commission &amp; payouts</a><a href="/login">Brand login</a></nav>
    <nav aria-label="Support"><h2>Support</h2><a href="${supportLink('Hi Thokly, I need help.')}" target="_blank" rel="noopener noreferrer">${icon('message', { size: 15 })} WhatsApp support</a><a href="mailto:${config.supportEmail}">${config.supportEmail}</a><a href="/legal/grievance">Grievance officer</a><span class="muted">Mon–Sat, 9am–8pm IST</span></nav>
  </div>
  <div class="wrap footer-bar"><span>© ${new Date().getFullYear()} ${config.company.legalName}. All rights reserved.</span><span><a href="/legal/terms">Terms</a><a href="/legal/privacy">Privacy</a><a href="/legal/credit-returns">${config.net60 ? 'Credit & returns' : 'Returns'}</a></span></div>
</footer>
</body>
</html>`;
}

export function homeFor(role) {
  return role === 'retailer' ? '/shop' : role === 'brand' ? '/brand' : role === 'admin' ? '/admin' : '/';
}
