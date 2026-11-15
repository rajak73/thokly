import { html, raw } from '../lib/html.js';
import { qrSvg } from '../lib/qr.js';
import { monthLabel } from '../services/commission.js';
import { inr, pct } from '../lib/money.js';
import { fmtDate, fmtDateTime } from '../lib/dates.js';
import { stateName, sgstLabel } from '../lib/gstin.js';
import { emptyState, csrf, supportLink } from './components.js';
import { icon } from './icons.js';
import { config, RULES, PAYOUT_PROMISE } from '../config.js';

/** HSN of the principal supply (largest line), used for the freight line of a composite supply. */
export function principalHsn(o) {
  if (o.shipping_hsn) return o.shipping_hsn;
  const p = o.items.reduce((best, it) => (!best || it.taxable_paise > best.taxable_paise ? it : best), null);
  return p ? p.hsn : '';
}

/** The IRP-signed QR code printed on an e-invoice (Rule 48(4)). Invoices dispatched before QR capture show none. */
function einvoiceQr(signedQr) {
  if (!signedQr) return '';
  try {
    return html`<figure class="einvoice-qr">${raw(qrSvg(signedQr, { ecc: 'L', label: 'E-invoice QR code signed by the IRP', px: 168 }))}<figcaption>Signed QR code (IRP)</figcaption></figure>`;
  } catch {
    return '';
  }
}

/** GST document issued by the brand (supplier) to the shop (recipient), rendered from the snapshot frozen at dispatch. */
export function invoicePage(ctx, { o, backHref, copy = 'original', bundled = false }) {
  const snap = o.snapshot || {
    docType: 'Tax invoice',
    supplier: { legalName: o.brand.name, tradeName: o.brand.name, gstin: o.brand.gstin, stateCode: o.brand.state_code, address: o.brand.pickup_address || o.brand.city, pincode: o.brand.pickup_pincode || '', scheme: 'regular' },
    recipient: { name: o.retailer.shop_name, gstin: o.retailer.gstin, udyam: o.retailer.udyam, address: o.retailer.address, city: o.retailer.city, pincode: o.retailer.pincode, stateCode: o.ship_state_code },
  };
  const sup = snap.supplier;
  const rec = snap.recipient;
  const inter = Boolean(o.inter_state);
  const sg = sgstLabel(rec.stateCode);
  const composition = sup.scheme === 'composition';
  const COPIES = { original: 'Original for recipient', duplicate: 'Duplicate for transporter', triplicate: 'Triplicate for supplier' };
  const copyLabel = COPIES[copy] || COPIES.original;
  const taxCols = composition ? '' : inter ? html`<th class="num">IGST</th>` : html`<th class="num">CGST</th><th class="num">${sg}</th>`;
  const taxCells = (rateBp, taxPaise) => {
    if (composition) return '';
    if (inter) return html`<td class="num">${rateBp ? html`${pct(rateBp)}<br>${inr(taxPaise)}` : html`<small>Nil/exempt</small>`}</td>`;
    const half = rateBp / 2;
    return rateBp ? html`<td class="num">${pct(half)}<br>${inr(taxPaise / 2)}</td><td class="num">${pct(half)}<br>${inr(taxPaise / 2)}</td>` : html`<td class="num" colspan="2"><small>Nil/exempt</small></td>`;
  };
  return html`
  <div class="print-actions"><a class="backlink" href="${backHref}">${icon('arrow-left', { size: 15 })} Back to order</a>
    <span class="btn-row"><small class="muted">Copy:</small>${Object.entries(COPIES).map(([k, label]) => html`<a class="btn btn-ghost btn-sm" href="/invoices/${o.id}?copy=${k}" aria-current="${String(k === copy)}">${label.split(' ')[0]}</a>`)}<button class="btn btn-ghost btn-sm js-only" type="button" data-print>Print / save PDF</button></span></div>
  <article class="invoice">
    <p class="copy-mark">${copyLabel}</p>
    <div class="card-head">${bundled ? html`<h2 class="doc-type">${snap.docType}</h2>` : html`<h1>${snap.docType}</h1>`}<div class="right"><strong class="mono">${o.invoice_no}</strong><br><small>Date ${fmtDate(o.invoiced_at || o.shipped_at)}</small></div></div>
    ${o.irn ? html`<div class="einvoice"><p class="mono small-print">IRN ${o.irn}<br>Ack no. ${o.irn_ack_no} · Ack date ${o.irn_ack_date}</p>${einvoiceQr(o.irn_qr)}</div>` : ''}
    <div class="parties">
      <div class="party"><small class="muted">Supplier</small><br><strong>${sup.legalName}</strong>${sup.tradeName && sup.tradeName !== sup.legalName ? html`<br><small>Trading as ${sup.tradeName}</small>` : ''}<br>${sup.address}${sup.pincode ? ` ${sup.pincode}` : ''}<br>${stateName(sup.stateCode)} (${sup.stateCode})<br>GSTIN <span class="mono">${sup.gstin}</span></div>
      <div class="party"><small class="muted">Recipient (bill to / ship to)</small><br><strong>${rec.name}</strong><br>${rec.address}, ${rec.city} ${rec.pincode}<br>${stateName(rec.stateCode)} (${rec.stateCode})<br>
        ${rec.gstin ? html`GSTIN <span class="mono">${rec.gstin}</span>` : html`Unregistered · Udyam <span class="mono">${rec.udyam}</span>`}</div>
    </div>
    <p><small class="muted">Place of supply: ${stateName(rec.stateCode)} (${rec.stateCode}) · ${composition ? 'Composition supplier: no tax charged' : inter ? 'Inter-state supply: IGST' : `Intra-state supply: CGST + ${sg}`} · Order #${o.id} via Thokly (e-commerce operator) · Tax payable on reverse charge: No</small></p>
    <div class="table-wrap"><table>
      <thead><tr><th>#</th><th>Description</th><th>HSN</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Taxable value</th>${taxCols}</tr></thead>
      <tbody>${o.items.map(
        (i, n) => html`<tr><td>${n + 1}</td><td>${i.name}<br><small class="mono">${i.sku}</small></td><td class="mono">${i.hsn}</td><td class="num">${i.qty} ${i.uqc || 'NOS'}</td><td class="num">${inr(i.unit_paise)}</td><td class="num">${inr(i.taxable_paise)}</td>${taxCells(i.gst_rate_bp, i.tax_paise)}</tr>`,
      )}
      ${o.shipping_paise ? html`<tr><td>${o.items.length + 1}</td><td>Freight &amp; packing<br><small class="muted">part of composite supply</small></td><td class="mono">${principalHsn(o)}</td><td class="num">1</td><td class="num">${inr(o.shipping_paise)}</td><td class="num">${inr(o.shipping_paise)}</td>${taxCells(o.shipping_rate_bp, o.shipping_tax_paise)}</tr>` : ''}</tbody>
    </table></div>
    <div class="totals">
      <div class="row"><span>Taxable value</span><span>${inr(o.subtotal_paise + (o.shipping_paise || 0))}</span></div>
      ${composition ? '' : inter ? html`<div class="row"><span>IGST</span><span>${inr(o.igst_paise)}</span></div>` : html`<div class="row"><span>CGST</span><span>${inr(o.cgst_paise)}</span></div><div class="row"><span>${sg}</span><span>${inr(o.sgst_paise)}</span></div>`}
      <div class="row grand"><span>Total</span><span>${inr(o.total_paise)}</span></div>
    </div>
    ${composition ? html`<p class="mt-12"><strong>Composition taxable person, not eligible to collect tax on supplies.</strong></p>` : ''}
    <p class="mt-12"><small class="muted">Settlement: the supplier is paid by ${config.company.legalName} (marketplace operator) on behalf of the buyer. Any amount the buyer owes is payable to Thokly, not to the supplier.
      Shipped via ${o.courier} (${o.tracking})${o.ewaybill_no ? ` · E-way bill ${o.ewaybill_no}` : ''}.</small></p>
    <div class="signatory"><span>For ${sup.legalName}</span><span class="sigline">Authorised signatory</span></div>
  </article>`;
}

export function notificationsPage(ctx, { items }) {
  const wa = Boolean(ctx.user.wa_opt_in);
  return html`
  <div class="page-head"><div><h1>Notifications</h1></div>
    ${items.some((n) => !n.read_at) ? html`<form method="post" action="/notifications/read">${csrf(ctx)}<button class="btn btn-ghost btn-sm" type="submit">Mark all as read</button></form>` : ''}</div>
  ${
    ctx.user.phone
      ? html`<div class="card mb-18"><div class="card-head"><h2 class="h3">WhatsApp updates</h2>
    <form method="post" action="/account/whatsapp">${csrf(ctx)}<input type="hidden" name="on" value="${wa ? '0' : '1'}"><button class="btn ${wa ? 'btn-ghost' : 'btn-primary'} btn-sm" type="submit">${wa ? 'Turn off' : 'Turn on'}</button></form></div>
    <p class="m0 muted">${wa ? `On: we also send these updates to +91 ${ctx.user.phone} on WhatsApp.` : 'Off: you only see updates here. Turn on to get orders, payment reminders and payouts on WhatsApp.'}</p></div>`
      : ''
  }
  <div class="card">${
    items.length
      ? items.map(
          (n) => html`<div class="notif ${n.read_at ? 'read' : 'unread'}"><span class="dot" aria-hidden="true"></span><div>${n.read_at ? '' : html`<span class="sr-only">Unread: </span>`}${n.link ? html`<a href="${n.link}">${n.body}</a>` : n.body}<br><small class="muted">${fmtDateTime(n.created_at)}</small></div></div>`,
        )
      : emptyState('🔔', 'All quiet', 'Order updates, payment reminders and payouts show up here.')
  }</div>`;
}

export function passwordPage(ctx, { error = '' } = {}) {
  return html`<div class="auth narrow"><div class="card">
    <h1>Change password</h1>
    <p class="muted">You will stay logged in here and be signed out on every other device.</p>
    ${error ? html`<div class="flash flash-error" role="alert">${error}</div>` : ''}
    <form method="post" action="/account/password">
      ${csrf(ctx)}
      <div class="field"><label for="current">Current password</label><input id="current" name="current" type="password" autocomplete="current-password" required></div>
      <div class="field"><label for="password">New password</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required data-toggle><div class="hint">At least 8 characters.</div></div>
      <div class="field"><label for="confirm">Repeat new password</label><input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" required></div>
      <button class="btn btn-primary btn-block" type="submit">Update password</button>
    </form>
  </div></div>`;
}

/** Printable packing slip for the brand: who to ship to, what to pack. */
export function packingSlipPage(ctx, { o }) {
  const r = o.retailer;
  const b = o.brand;
  return html`
  <div class="print-actions"><a class="backlink" href="/brand/orders/${o.id}">${icon('arrow-left', { size: 15 })} Back to order</a><button class="btn btn-ghost btn-sm js-only" type="button" data-print>Print</button></div>
  <article class="invoice">
    <div class="card-head"><h1>Packing slip</h1><div class="right"><strong>Order #${o.id}</strong><br><small>${fmtDate(o.placed_at)}</small></div></div>
    <div class="parties">
      <div class="party"><small class="muted">Ship to</small><br><strong>${r.shop_name}</strong><br>Attn: ${r.owner} · +91 ${r.phone}<br>${r.address}<br>${r.city} ${r.pincode}, ${stateName(o.ship_state_code)}</div>
      <div class="party"><small class="muted">From</small><br><strong>${b.name}</strong><br>${b.pickup_address || b.city}${b.pickup_pincode ? ` ${b.pickup_pincode}` : ''}<br>+91 ${b.phone}</div>
    </div>
    <table><thead><tr><th><span class="sr-only">Packed</span></th><th>Item</th><th>SKU</th><th class="num">Qty</th></tr></thead>
      <tbody>${o.items.map((i) => html`<tr><td><span class="box" aria-hidden="true"></span></td><td>${i.name}</td><td class="mono">${i.sku}</td><td class="num">${i.qty}</td></tr>`)}</tbody></table>
    ${o.note ? html`<p class="mt-12"><strong>Note from the shop:</strong> ${o.note}</p>` : ''}
    <p class="mt-12"><strong>Fragile? Pack with care.</strong> Put the GST tax invoice (issued when you mark the order shipped) inside the parcel.</p>
  </article>`;
}

export function forgotPage(ctx, { emailOn = false, sent = false, error = '' } = {}) {
  if (emailOn) {
    return html`<div class="auth narrow"><div class="card">
    <h1>Forgot your password?</h1>
    ${
      sent
        ? html`<div class="notice info" role="status">If an account uses that email, a reset link is on its way. It works once, for 30 minutes. Check your spam folder too.</div><p class="mb-0"><a href="/login">Back to log in</a></p>`
        : html`${error ? html`<div class="flash flash-error" role="alert">${error}</div>` : ''}<p>Enter the email you signed up with and we'll send you a link to set a new password.</p>
    <form method="post" action="/forgot">${csrf(ctx)}<div class="field"><label for="forgot-email">Email</label><input id="forgot-email" type="email" name="email" required autocomplete="email"></div><button class="btn btn-primary btn-block" type="submit">Email me a reset link</button></form>
    <p class="muted mt-12 mb-0">No access to that email? <a target="_blank" rel="noopener noreferrer" href="${supportLink('Hi Thokly, I forgot my password. My registered email is: ')}">Message us on WhatsApp</a> from your registered mobile. <a href="/login">Back to log in</a></p>`
    }
  </div></div>`;
  }
  return html`<div class="auth narrow"><div class="card">
    <h1>Forgot your password?</h1>
    <p>For your security, password resets are verified by our team. Message us on WhatsApp <strong>from your registered mobile number</strong> and we'll send you a one-time reset link (valid for 30 minutes).</p>
    <a class="btn btn-primary btn-block" target="_blank" rel="noopener noreferrer" href="${supportLink('Hi Thokly, I forgot my password. My registered email is: ')}">${icon('message')} Reset via WhatsApp</a>
    <p class="muted mt-12 mb-0">Or email ${config.supportEmail} from your registered email address. <a href="/login">Back to log in</a></p>
  </div></div>`;
}

export function resetPage(ctx, { token, valid, error = '' }) {
  if (!valid) {
    return html`<div class="auth narrow"><div class="card"><h1>Link expired</h1><p>This reset link has expired or was already used.</p><a class="btn btn-primary" href="/forgot">Get a new link</a></div></div>`;
  }
  return html`<div class="auth narrow"><div class="card">
    <h1>Set a new password</h1>
    ${error ? html`<div class="flash flash-error" role="alert">${error}</div>` : ''}
    <form method="post" action="/reset/${token}">
      ${csrf(ctx)}
      <div class="field"><label for="password">New password</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required data-toggle></div>
      <div class="field"><label for="confirm">Repeat new password</label><input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" required></div>
      <button class="btn btn-primary btn-block" type="submit">Save password</button>
    </form>
    <p class="muted mt-12 mb-0">You'll be signed out on all devices.</p>
  </div></div>`;
}

const LEGAL = {
  terms: {
    title: 'Terms of use',
    body: (c) => html`
      <h1>Terms of use</h1>
      <p class="muted">Operated by ${c.company.legalName}, ${c.company.address}. GSTIN ${c.company.gstin}.</p>
      <h2>1. What Thokly is</h2>
      <p>Thokly is an online wholesale marketplace (an e-commerce operator under GST law) where independent brands ("sellers") sell goods to registered businesses ("shops"). Each sale is between the brand and the shop; the brand issues the GST tax invoice. Thokly provides the platform, collects payments and credit, and pays brands.</p>
      <h2>2. Accounts</h2>
      <p>Only businesses may register. You must give true details (GSTIN or Udyam, shop address, contact). We may verify, suspend or close accounts that give false information or misuse the platform.</p>
      <h2>3. Orders and prices</h2>
      <p>Prices are wholesale, before GST. Brands set minimum orders, case packs, dispatch times and shipping fees. An order is confirmed when the brand accepts it; orders that the brand does not accept within ${RULES.acceptWithinHours} hours are cancelled automatically.</p>
      <h2>4. ${c.net60 ? 'Payment and Net 60 credit' : 'Payment'}</h2>
      <p>${c.net60 ? html`Shops pay at checkout or, if approved, on Net 60 terms within their credit limit, as described in the <a href="/legal/credit-returns">Credit &amp; returns terms</a>.` : html`Shops pay Thokly for each order at checkout, by UPI or bank transfer; the brand ships once the payment is confirmed. Returns and refunds follow the <a href="/legal/credit-returns">Returns terms</a>.`} Brands are paid by Thokly ${PAYOUT_PROMISE}, net of commission, GST on commission, TCS and TDS. A credit note charged to a brand for a delivery problem is deducted from its payout for that order, never more than that payout; Thokly bears any amount above it.</p>
      <h2>5. Brand obligations</h2>
      <p>Brands must hold the licences their products need (for example FSSAI for food), describe products truthfully, honour MRP rules, ship within their promised time with the GST invoice, and keep stock accurate.</p>
      <h2>6. Prohibited use</h2>
      <p>No counterfeit, illegal or unsafe goods; no bypassing the platform on orders introduced through it; no fraud, scraping or abuse of ${c.net60 ? 'credit or returns' : 'returns'}.</p>
      <h2>7. Liability</h2>
      <p>Brands are responsible for their products. To the extent the law allows, Thokly's liability is limited to the fees it earned on the order concerned.</p>
      <h2>8. Law and disputes</h2>
      <p>These terms are governed by Indian law. Courts at ${c.company.city} have jurisdiction. Contact our <a href="/legal/grievance">Grievance Officer</a> first; we acknowledge complaints within 24 hours and resolve them within 15 days.</p>`,
  },
  privacy: {
    title: 'Privacy notice',
    body: (c) => html`
      <h1>Privacy notice</h1>
      <p class="muted">Under the Digital Personal Data Protection Act, 2023. Data fiduciary: ${c.company.legalName}.</p>
      <h2>What we collect</h2>
      <p>Your name, mobile number, email, business name and address, GSTIN or Udyam number, order and payment history, and for brands, bank account details for payouts. We use only essential cookies (to keep you logged in and protect forms).</p>
      <h2>Why we use it</h2>
      <ul><li>To create and verify your business account (KYC).</li><li>To process orders, issue invoices, collect payments and pay brands.</li>${c.net60 ? html`<li>To decide and manage Net 60 credit limits.</li>` : ''}<li>To send order, payment and security messages (in the app and, with your consent, on WhatsApp).</li><li>To meet tax and legal obligations.</li></ul>
      <h2>Who we share it with</h2>
      <p>The other party to your order (shop or brand) receives the details needed to ship and invoice; payment and banking partners; tax authorities and regulators when the law requires. We never sell personal data.</p>
      <h2>How long we keep it</h2>
      <p>Tax records (invoices, payments) are kept for the period GST law requires (at least 72 months). Other personal data is deleted or anonymised when you close your account and no legal obligation remains.</p>
      <h2>Your rights</h2>
      <p>You may ask to access, correct or erase your personal data, withdraw consent for optional messages, and nominate someone to exercise your rights. Write to our <a href="/legal/grievance">Grievance Officer</a>. If you are not satisfied, you may complain to the Data Protection Board of India.</p>`,
  },
  'credit-returns': {
    title: 'Credit & returns terms',
    body: (c) => html`
      <h1>${c.net60 ? 'Credit & returns terms' : 'Returns terms'}</h1>
      ${c.net60 ? html`<h2>Net 60</h2>
      <p>Verified shops may pay ${RULES.netTermsDays} days after each order ships, within their credit limit. The due date is the end of that calendar day (IST). Credit is reserved when you place an order and released if it is cancelled or declined.</p>
      <p>Your limit can grow by ${pct(RULES.creditBumpBp)} after a qualifying on-time payment (at least ${inr(RULES.creditBumpMinPaise)} and ${pct(RULES.creditBumpMinShareBp)} of your limit, with nothing overdue after it, at most once every ${RULES.creditBumpCooldownDays} days), up to ${inr(RULES.creditMaxPaise)}.</p>
      <p>Payments are applied to your oldest issued invoice first. If a credit note leaves you having paid more than you owe on an invoice, the extra is first used for your other open invoices and the rest is refunded to your bank account within ${RULES.refundWithinDays} working days.</p>
      <p>If an invoice is overdue, Net 60 is paused until it is paid; you can still order with Pay now. We may suspend accounts with repeated delays.</p>` : html`<h2>Payment and refunds</h2>
      <p>You pay Thokly for each order at checkout, by UPI or bank transfer; the brand ships once we confirm the payment. If an order is cancelled or declined after you paid, or a credit note leaves you having paid more than you owe, the difference is refunded to your bank account within ${RULES.refundWithinDays} working days.</p>`}
      <h2>Free returns on first orders</h2>
      <p>Your first order with each brand (except Thokly Direct orders) can be returned free${c.net60 ? `: on Net 60 orders until the payment due date, on Pay-now orders within ${RULES.returnWindowDays} days of delivery` : ` within ${RULES.returnWindowDays} days of delivery`}. Items must be unopened and resaleable; food and cosmetics must be sealed. One return request per order, so include everything you want to send back. We arrange the pickup and issue a credit note or refund once approved. If you return the whole order (every item, or every item not already credited for a delivery problem), the credit also covers the freight and the GST on it; for a part return, freight is not credited. Free returns on Pay-now orders are available once your shop is verified, because the refund is paid to your bank account${c.net60 ? '; on Net 60 orders a free return reduces what you owe, whether or not verification is complete' : ''}.</p>
      <h2>Damaged or wrong items</h2>
      <p>Use <strong>Report a problem</strong> on the order page within ${RULES.issueWindowHours} hours of delivery for damaged, missing or wrong items, with up to 3 photos. If a parcel hasn't arrived ${RULES.notReceivedAfterDays} days after dispatch, report it as not received. Reports after these windows can't be accepted. The same items can't be both reported and returned.</p>`,
  },
  grievance: {
    title: 'Grievance officer',
    body: (c) => html`
      <h1>Grievance officer</h1>
      <p>For complaints about orders, payments, accounts or personal data:</p>
      <dl class="dl"><dt>Name</dt><dd>${c.grievance.name}</dd><dt>Email</dt><dd><a href="mailto:${c.grievance.email}">${c.grievance.email}</a></dd><dt>Phone</dt><dd>${c.grievance.phone}</dd><dt>Address</dt><dd>${c.company.legalName}, ${c.company.address}</dd></dl>
      <p>We acknowledge complaints within 24 hours and resolve them within 15 days (Information Technology (Intermediary Guidelines) Rules, 2021).</p>`,
  },
};

export function legalPage(ctx, name) {
  if (!Object.hasOwn(LEGAL, name)) return null;
  const doc = LEGAL[name];
  const title = name === 'credit-returns' && !config.net60 ? 'Returns terms' : doc.title;
  return { title, body: html`<article class="card legal">${doc.body(config)}</article>` };
}

/** Thokly's commission tax invoice to a brand. */
export function commissionInvoicePage(ctx, { inv, brand }) {
  const intra = inv.igst_paise === 0;
  const snap = inv.snapshot_json ? JSON.parse(inv.snapshot_json) : null;
  const sup = snap?.supplier || { legalName: config.company.legalName, address: config.company.address, gstin: config.company.gstin, sac: config.company.commissionSac };
  const rec = snap?.recipient || { legalName: brand.legal_name || brand.name, address: brand.pickup_address || brand.city, pincode: brand.pickup_pincode || '', gstin: brand.gstin, stateCode: brand.state_code };
  const half = pct((snap?.rateBp ?? RULES.commissionGstBp) / 2);
  const full = pct(snap?.rateBp ?? RULES.commissionGstBp);
  return html`
  <div class="print-actions"><a class="backlink" href="${ctx.user?.role === 'admin' ? '/admin/commission-invoices' : '/brand/commission-invoices'}">${icon('arrow-left', { size: 15 })} Commission invoices</a><button class="btn btn-ghost btn-sm js-only" type="button" data-print>Print / save PDF</button></div>
  <article class="invoice">
    <div class="card-head"><h1>Tax invoice</h1><div class="right"><strong class="mono">${inv.invoice_no}</strong><br><small>Date ${fmtDate(inv.created_at)} · for ${monthLabel(inv.month)}</small></div></div>
    <div class="parties">
      <div class="party"><small class="muted">Supplier of service</small><br><strong>${sup.legalName}</strong><br>${sup.address}<br>GSTIN <span class="mono">${sup.gstin}</span></div>
      <div class="party"><small class="muted">Recipient</small><br><strong>${rec.legalName}</strong><br>${rec.address}${rec.pincode ? ` ${rec.pincode}` : ''}<br>${stateName(rec.stateCode)} (${rec.stateCode})<br>GSTIN <span class="mono">${rec.gstin}</span></div>
    </div>
    <div class="table-wrap"><table><thead><tr><th>Description</th><th>SAC</th><th class="num">Taxable value</th>${intra ? html`<th class="num">CGST ${half}</th><th class="num">SGST ${half}</th>` : html`<th class="num">IGST ${full}</th>`}</tr></thead>
      <tbody><tr><td>Marketplace commission on orders invoiced in ${monthLabel(inv.month)} (${JSON.parse(inv.order_ids).length} orders)</td><td class="mono">${sup.sac}</td><td class="num">${inr(inv.taxable_paise)}</td>
        ${intra ? html`<td class="num">${inr(inv.cgst_paise)}</td><td class="num">${inr(inv.sgst_paise)}</td>` : html`<td class="num">${inr(inv.igst_paise)}</td>`}</tr></tbody></table></div>
    <div class="totals"><div class="row grand"><span>Total</span><span>${inr(inv.total_paise)}</span></div><div class="row"><small class="muted">Already deducted from your payouts.</small></div></div>
    <div class="signatory"><span>For ${sup.legalName}</span><span class="sigline">Authorised signatory</span></div>
  </article>`;
}

/** Thokly's credit note to a shop (a financial credit; its GST treatment is pending CA review, see PRODUCT §7a). */
export function creditNotePage(ctx, { cn, backHref }) {
  const c = config.company;
  return html`
  <div class="print-actions"><a class="backlink" href="${backHref}">${icon('arrow-left', { size: 15 })} Back</a><button class="btn btn-ghost btn-sm js-only" type="button" data-print>Print / save PDF</button></div>
  <article class="invoice">
    <div class="card-head"><h1>Credit note</h1><div class="right"><strong class="mono">${cn.ref}</strong><br><small>Date ${fmtDate(cn.resolved_at)}</small></div></div>
    <div class="parties">
      <div class="party"><small class="muted">Issued by</small><br><strong>${c.legalName}</strong><br>${c.address}<br>GSTIN <span class="mono">${c.gstin}</span></div>
      <div class="party"><small class="muted">To</small><br><strong>${cn.shop.shop_name}</strong><br>${cn.shop.address}, ${cn.shop.city} ${cn.shop.pincode}<br>${cn.shop.gstin ? html`GSTIN <span class="mono">${cn.shop.gstin}</span>` : html`Udyam <span class="mono">${cn.shop.udyam}</span>`}</div>
    </div>
    <p>Against invoice <strong class="mono">${cn.order.invoice_no || '—'}</strong> of ${cn.order.brand_name} (GSTIN <span class="mono">${cn.order.brand_gstin}</span>), order #${cn.order.id}.</p>
    <div class="table-wrap"><table><thead><tr><th>Reason</th><th>Items</th><th class="num">Credit</th></tr></thead>
      <tbody><tr><td>${cn.kind}${cn.reason ? html`<br><small class="muted">Shop: “${cn.reason}”</small>` : ''}${cn.admin_note ? html`<br><small class="muted">Thokly: ${cn.admin_note}</small>` : ''}</td><td>${cn.items.map((i) => `${i.qty} × ${i.name}`).join(', ')}</td><td class="num"><strong>${inr(cn.amount)}</strong>${cn.requested && cn.requested !== cn.amount ? html`<br><small class="muted">of ${inr(cn.requested)} requested</small>` : ''}</td></tr></tbody></table></div>
    <p class="small-print mt-12">This credit reduces what the shop owes Thokly on the order above (or is refunded if already paid). It is a commercial credit by Thokly as the marketplace operator; the supplier's tax invoice is unchanged.</p>
  </article>`;
}

/** Every invoice of a month on one printable page, one per sheet (for the shop's or brand's accountant). */
export function invoiceBundlePage(ctx, { orders, month, monthName, backHref, total = orders.length, page = 1, per = orders.length || 1, copy = 'original' }) {
  const from = (page - 1) * per + 1;
  const to = from + orders.length - 1;
  const pages = Math.max(1, Math.ceil(total / per));
  return html`
  <h1 class="sr-only">Invoices · ${monthName}</h1>
  <div class="print-actions"><a class="backlink" href="${backHref}">${icon('arrow-left', { size: 15 })} Back</a>
    <form class="btn-row" method="get" action="/invoices/print"><label class="sr-only" for="bundle-month">Month</label><input id="bundle-month" type="month" name="month" value="${month}"><button class="btn btn-ghost btn-sm" type="submit">Show</button>
      <small class="muted">${total ? `${total > orders.length ? `${from}–${to} of ` : ''}${total} invoice${total === 1 ? '' : 's'} · ${monthName}` : monthName}</small>
      ${pages > 1 && page > 1 ? html`<a class="btn btn-ghost btn-sm" href="/invoices/print?month=${month}&page=${page - 1}">Previous</a>` : ''}${pages > 1 && page < pages ? html`<a class="btn btn-ghost btn-sm" href="/invoices/print?month=${month}&page=${page + 1}">Next ${per}</a>` : ''}
      <button class="btn btn-ghost btn-sm js-only" type="button" data-print>Print / save PDF</button></form></div>
  ${orders.length ? html`<div class="bundle">${orders.map((o) => invoicePage(ctx, { o, backHref, copy, bundled: true }))}</div>` : html`<div class="card">${emptyState('receipt', 'No invoices this month', 'Invoices are issued when brands ship.')}</div>`}`;
}
