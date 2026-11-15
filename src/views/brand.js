import { html } from '../lib/html.js';
import { inr, inrShort, pct, paiseToInput } from '../lib/money.js';
import { fmtDate, fmtDateTime, relDays, clock, endOfIstDay } from '../lib/dates.js';
import { dispatchBy } from '../services/orders.js';
import { stateName } from '../lib/gstin.js';
import { CATEGORIES, CATEGORY_BY_SLUG, RULES, PAYOUT_PROMISE, config } from '../config.js';
import { icon } from './icons.js';
import { issuePhotos } from './retailer.js';
import { monthLabel } from '../services/commission.js';
import { csrf, statusBadge, timeline, emptyState, marginBadge, productVisual, moneyRow, taxRows, shareLink, helpCard, valueRows } from './components.js';
import { posted, pv } from './posted.js';

const sel = (a, b) => (String(a) === String(b) ? html`selected` : '');

function pendingNotice(brand) {
  if (brand.status === 'pending') return html`<div class="notice info">Your brand is under review. Add your products now. They go live as soon as you're approved (usually within 1 working day).</div>`;
  if (brand.status === 'rejected') return html`<div class="notice bad">We couldn't approve your brand yet${brand.kyc_note ? html`: <strong>${brand.kyc_note}</strong>` : ''}. Please message Thokly support on WhatsApp (link at the bottom of every page).</div>`;
  return '';
}

function onboarding(brand, stats) {
  const steps = [
    ['Add at least 5 products', stats.activeProducts >= 5, '/brand/products/new'],
    ['Add photos to your products', stats.activeProducts > 0 && stats.withPhotos >= Math.min(stats.activeProducts, 5), '/brand/products'],
    ['Add your payout bank account', Boolean(brand.bank_account_no), '/brand/settings'],
    ['Add your pickup address', Boolean(brand.pickup_address), '/brand/settings'],
    ['Invite shops that already stock you', stats.directShops > 0, brand.status === 'approved' ? '#reflink' : null],
  ];
  const left = steps.filter((s) => !s[1]).length;
  if (!left || stats.totalOrders >= 10) return '';
  return html`<div class="card mb-18"><div class="card-head"><h2>Get ready to sell</h2><small>${steps.length - left} of ${steps.length} done</small></div>
    <div class="progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${steps.length}" aria-valuenow="${steps.length - left}" aria-label="Setup progress"><span class="w-pct-${Math.round(((steps.length - left) / steps.length) * 10) * 10}"></span></div>
    <ul class="checklist">${steps.map(([label, done, href]) => html`<li class="${done ? 'is-done' : ''}">${done ? html`<span class="tick done">${icon('check', { size: 13 })}</span><span>${label}</span><span class="sr-only">(done)</span>` : html`<span class="tick" aria-hidden="true"></span>${href ? html`<a href="${href}">${label}</a>` : html`<span>${label} <small class="muted">(once your brand is approved)</small></span>`}`}</li>`)}</ul></div>`;
}

export function brandDashboard(ctx, { brand, stats, recent, origin }) {
  const link = `${origin}/r/${brand.referral_code}`;
  return html`
  ${pendingNotice(brand)}
  ${onboarding(brand, stats)}
  <div class="page-head"><div><h1>${brand.name}</h1><p>${brand.tagline || 'Your wholesale dashboard'}</p></div>
    <div class="btn-row"><a class="btn btn-ghost" href="/brand/products/new">${icon('plus', { size: 16 })} Add product</a>${brand.status === 'approved' ? html`<a class="btn btn-ghost" href="/brands/${brand.slug}">View public page</a>` : ''}</div></div>
  <div class="kpis">
    <a class="kpi ${stats.toAct ? 'alert' : ''}" href="/brand/orders?status=${stats.toAccept ? 'placed' : 'accepted'}"><div class="label">To act on</div><div class="value">${stats.toAct}</div><div class="sub">orders to accept or ship</div></a>
    <div class="kpi"><div class="label">Sales · 30 days</div><div class="value">${inrShort(stats.gmv30)}</div><div class="sub">${stats.orders30} order${stats.orders30 === 1 ? '' : 's'}</div></div>
    <div class="kpi good"><div class="label">Payout scheduled</div><div class="value">${inrShort(stats.payoutPending)}</div><div class="sub">delivered · paid ${PAYOUT_PROMISE}</div></div>
    <div class="kpi"><div class="label">In progress</div><div class="value">${inrShort(stats.payoutInTransit)}</div><div class="sub">payout due after delivery</div></div>
    <div class="kpi"><div class="label">Shops stocking you</div><div class="value">${stats.stockists}</div><div class="sub">${stats.directShops} joined via your link</div></div>
  </div>
  <div class="layout-2">
    <div class="stack">
      <div class="card table-wrap">
        <div class="card-head"><h2 class="h3">Latest orders</h2><a href="/brand/orders">All orders ${icon('arrow-right', { size: 14 })}</a></div>
        ${
          recent.length
            ? html`<table><thead><tr><th>Order</th><th>Shop</th><th>Status</th><th class="num">Your payout</th></tr></thead><tbody>
          ${recent.map((o) => html`<tr><td><a href="/brand/orders/${o.id}"><strong>#${o.id}</strong></a><br><small>${fmtDate(o.placed_at)}</small></td><td>${o.shop_name}<br><small>${o.city}</small></td><td>${statusBadge(o.status)}${o.is_direct ? html` <span class="badge b-blue">Direct</span>` : ''}</td><td class="num">${o.payout_status === 'void' ? '—' : inr(o.payout_paise)}</td></tr>`)}
          </tbody></table>`
            : emptyState('📭', 'No orders yet', `Share your Direct link with shops that already stock you: ${pct(RULES.directCommissionBp)} commission on their Pay-now orders${config.net60 ? `, ${pct(RULES.directNet60CommissionBp)} on Net 60` : ''}.`)
        }
      </div>
      <div class="split">
        <div class="card"><h2 class="h3">Top products</h2>${stats.topProducts.length ? html`<table><thead class="sr-only"><tr><th>Product</th><th>Units</th></tr></thead><tbody>${stats.topProducts.map((p) => html`<tr><td>${p.name}</td><td class="num">${p.units} units</td></tr>`)}</tbody></table>` : html`<p class="muted">Appears after your first orders.</p>`}</div>
        <div class="card"><h2 class="h3">Top cities</h2>${stats.topCities.length ? html`<table><thead class="sr-only"><tr><th>City</th><th>Shops</th><th>Value</th></tr></thead><tbody>${stats.topCities.map((c) => html`<tr><td>${c.city}</td><td class="num">${c.shops} shop${c.shops === 1 ? '' : 's'}</td><td class="num">${inr(c.value)}</td></tr>`)}</tbody></table>` : html`<p class="muted">Appears after your first orders.</p>`}</div>
      </div>
    </div>
    <aside class="stack">
      <div class="card">
        <h2 class="h3">Your Thokly Direct link</h2>
        <p class="muted">Shops that sign up through this link are yours for good: <strong>${pct(RULES.directCommissionBp)} on Pay-now orders${config.net60 ? `, ${pct(RULES.directNet60CommissionBp)} on Net 60` : ''}</strong> commission (instead of ${pct(RULES.commissionBp)}).</p>
        ${brand.status !== 'approved' ? html`<div class="notice m0">Your invite link activates as soon as your brand is approved.</div>` : html`<input id="reflink" type="text" readonly value="${link}" aria-label="Referral link">`}
        <div class="btn-row mt-8 ${brand.status !== 'approved' ? 'js-hide-all' : ''}"><button class="btn btn-ghost btn-sm js-only" type="button" data-copy="#reflink">Copy link</button>
          <a class="btn btn-accent btn-sm" target="_blank" rel="noopener noreferrer" href="${shareLink(`Namaste! You can now order ${brand.name} on Thokly: low minimums${config.net60 ? ' and up to 60 days to pay once your shop is verified' : ', free returns on your first order'}. Join here: ${link}`)}">Share on WhatsApp</a></div>
      </div>
      ${
        stats.lowStock.length
          ? html`<div class="card"><h2 class="h3">Low stock</h2><table><tbody>${stats.lowStock.map((p) => html`<tr><td><a href="/brand/products/${p.id}/edit">${p.name}</a></td><td class="num"><span class="badge ${p.stock < p.case_pack ? 'b-red' : 'b-amber'}">${p.stock} left</span></td></tr>`)}</tbody></table></div>`
          : ''
      }
      <div class="card"><h2 class="h3">Your terms</h2><dl class="dl"><dt>Minimum order</dt><dd>${inr(brand.min_order_paise)}</dd><dt>Dispatch in</dt><dd>${brand.lead_time_days} days</dd><dt>Commission</dt><dd>${pct(RULES.commissionBp)}</dd><dt>Direct shops</dt><dd>${pct(RULES.directCommissionBp)} on Pay-now orders${config.net60 ? `, ${pct(RULES.directNet60CommissionBp)} on Net 60` : ''}</dd></dl><p class="mt-8"><a href="/brand/settings">Edit terms ${icon('arrow-right', { size: 14 })}</a></p></div>
    </aside>
  </div>`;
}

export function brandProductsPage(ctx, { brand, products }) {
  return html`
  ${pendingNotice(brand)}
  <div class="page-head"><div><h1>Products</h1><p>${products.filter((p) => p.active).length} live · ${products.length} total</p></div><div class="btn-row"><a class="btn btn-ghost" href="/brand/products.csv">${icon('download', { size: 16 })} Export CSV</a><a class="btn btn-ghost" href="/brand/products/import">Import CSV</a><a class="btn btn-primary" href="/brand/products/new">${icon('plus', { size: 16 })} Add product</a></div></div>
  ${
    products.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th><span class="sr-only">Photo</span></th><th>Product</th><th class="num">Wholesale</th><th class="num">MRP</th><th>Margin</th><th class="num">Stock</th><th class="num">Sold</th><th>Status</th><th><span class="sr-only">Edit</span></th></tr></thead>
    <tbody>${products.map(
      (p) => html`<tr>
      <td class="hide-sm"><div class="cartline-thumb">${productVisual(p)}</div></td>
      <td><span><strong>${p.name}</strong><br><small class="mono">${p.sku}<span class="hide-sm"> · HSN ${p.hsn} · GST ${pct(p.gst_rate_bp)}${p.case_pack > 1 ? ` · pack ${p.case_pack}` : ''}</span></small></span></td>
      <td class="num" data-label="Wholesale">${inr(p.wholesale_paise)}</td><td class="num hide-sm" data-label="MRP">${inr(p.mrp_paise)}</td>
      <td data-label="Margin">${marginBadge(p.margin_bp)}</td>
      <td class="num" data-label="Stock">${p.stock < p.case_pack ? html`<span class="badge b-red">${p.stock}</span>` : p.stock}</td>
      <td class="num hide-sm" data-label="Sold">${p.sold}</td>
      <td data-label="Status">${p.active ? html`<span class="badge b-green">Live</span>` : html`<span class="badge b-gray">Hidden</span>`}</td>
      <td class="right"><a class="btn btn-ghost btn-sm" href="/brand/products/${p.id}/edit">Edit<span class="sr-only"> ${p.name}</span></a></td>
    </tr>`,
    )}</tbody></table></div>`
      : html`<div class="card">${emptyState('📦', 'Add your first product', 'Shops see wholesale price, MRP and their margin. Products with 40%+ margin sell best.', html`<a class="btn btn-primary" href="/brand/products/new">Add product</a>`)}</div>`
  }`;
}

export function productFormPage(ctx, { product, values, error }) {
  const p = values || (product ? { ...product, wholesale: paiseToInput(product.wholesale_paise), mrp: paiseToInput(product.mrp_paise), gst_rate: product.gst_rate_bp / 100 } : { case_pack: 1, stock: 0, gst_rate: '', active: 1 });
  const val = (k) => (p[k] === undefined || p[k] === null ? '' : p[k]);
  const action = product ? `/brand/products/${product.id}` : '/brand/products';
  return html`
  <a class="backlink" href="/brand/products">${icon('arrow-left', { size: 15 })} Products</a>
  <div class="auth wide">
    <div class="card">
      <h1>${product ? 'Edit product' : 'Add a product'}</h1>
      ${error ? html`<div class="flash flash-error">${error}</div>` : ''}
      <form method="post" action="${action}" enctype="multipart/form-data" data-margin-preview>
        ${csrf(ctx)}
        <div class="field"><label for="name">Product name</label><input id="name" name="name" required maxlength="120" value="${val('name')}"></div>
        <div class="field photo-field">
          <label for="image">Product photo</label>
          ${product && product.image_path ? html`<div class="photo-current"><img src="/uploads/${product.image_path}" alt="Current photo of ${product.name}"><label class="check"><input type="checkbox" name="remove_image" value="1"> Remove this photo</label></div>` : ''}
          <input id="image" name="image" type="file" accept="image/jpeg,image/png,image/webp" data-shrink-photos>
          <div class="hint">JPG, PNG or WebP, up to 2 MB. A square photo on a plain background sells best.${values && error ? ' Please choose the photo again if you had picked one.' : ''}</div>
        </div>
        <div class="field"><label for="description">Description</label><textarea id="description" name="description" maxlength="1000" placeholder="Material, size, care, what makes it special">${val('description')}</textarea></div>
        <div class="grid-3">
          <div class="field"><label for="category">Category</label><select id="category" name="category" required><option value="">Select</option>${CATEGORIES.map((c) => html`<option value="${c.slug}" ${sel(c.slug, val('category'))}>${c.label}</option>`)}</select></div>
          <div class="field"><label for="sku">SKU</label><input id="sku" name="sku" required maxlength="40" value="${val('sku')}"></div>
          <div class="field"><label for="hsn">HSN code</label><input id="hsn" name="hsn" required inputmode="numeric" maxlength="8" value="${val('hsn')}"><div class="hint">4, 6 or 8 digits</div></div>
        </div>
        <div class="grid-3">
          <div class="field"><label for="wholesale">Wholesale price (₹, before GST)</label><input id="wholesale" name="wholesale" required inputmode="decimal" value="${val('wholesale')}"></div>
          <div class="field"><label for="gst_rate">GST rate</label><select id="gst_rate" name="gst_rate" required><option value="">Select</option>${RULES.gstRatesBp.map((bp) => html`<option value="${bp / 100}" ${sel(bp / 100, val('gst_rate'))}>${pct(bp)}</option>`)}</select><div class="hint">Check your HSN's rate. Textiles/apparel above ₹2,500 per piece are 18%.</div></div>
          <div class="field"><label for="mrp">MRP (₹, incl. all taxes)</label><input id="mrp" name="mrp" required inputmode="decimal" value="${val('mrp')}"></div>
        </div>
        <p class="hint" data-margin-out aria-live="polite"></p>
        <div class="grid-2">
          <div class="field"><label for="case_pack">Case pack (units)</label><input id="case_pack" name="case_pack" type="number" min="1" max="500" required value="${val('case_pack')}"><div class="hint">Shops order in multiples of this.</div></div>
          <div class="field"><label for="uqc">Unit (UQC)</label><select id="uqc" name="uqc">${RULES.uqcs.map((u) => html`<option ${sel(u, val('uqc') || 'NOS')}>${u}</option>`)}</select></div>
          <div class="field"><label for="net_qty">Net quantity <span class="muted">(e.g. 100 g, 1 piece)</span></label><input id="net_qty" name="net_qty" maxlength="30" value="${val('net_qty')}"></div>
          <div class="field"><label for="shelf_life">Best before / shelf life <span class="muted">(food, cosmetics)</span></label><input id="shelf_life" name="shelf_life" maxlength="40" value="${val('shelf_life')}" placeholder="12 months from packing"></div>
          <div class="field"><label for="maker">Manufacturer / packer <span class="muted">(name and address, if not your brand)</span></label><input id="maker" name="maker" maxlength="200" value="${val('maker')}"></div>
          <div class="field"><label for="origin_country">Country of origin</label><input id="origin_country" name="origin_country" maxlength="40" value="${val('origin_country') || 'India'}"></div>
        </div>
        <div class="field"><label class="check"><input type="checkbox" name="gst_override" value="1" ${String(val('gst_override')) === '1' ? html`checked` : ''}> GST rate confirmed with my CA (skip the textile ₹2,500 check)</label></div>
        <div class="grid-2">
          <div class="field"><label for="stock">Units available to sell</label><input id="stock" name="stock" type="number" min="0" required value="${val('stock')}">${product ? html`<input type="hidden" name="stock_seen" value="${values?.stock_seen ?? product.stock}">` : ''}<div class="hint">Excludes units already in open orders.</div></div>
          <div class="field"><label class="check check-top"><input type="checkbox" name="active" value="1" ${String(val('active')) === '1' || val('active') === 'on' ? html`checked` : ''}> Visible to shops</label><div class="hint">Untick to hide it without deleting it.</div></div>
        </div>
        <div class="btn-row"><button class="btn btn-primary" type="submit">${product ? 'Save changes' : 'Add product'}</button><a class="btn btn-ghost" href="/brand/products">Cancel</a></div>
      </form>
    </div>
  </div>`;
}

export function brandOrdersPage(ctx, { orders, status, page = 1, hasNext = false, counts = {} }) {
  const tabs = [
    ['', 'All'],
    ['placed', 'New'],
    ['accepted', 'To ship'],
    ['shipped', 'Shipped'],
    ['delivered', 'Delivered'],
    ['declined', 'Declined'],
    ['cancelled', 'Cancelled'],
  ];
  return html`
  <div class="page-head"><div><h1>Orders</h1><p>Accept new orders quickly. Shops reorder from brands that ship fast.</p></div></div>
  <nav class="tabs" aria-label="Order status">${tabs.map(([s, label]) => html`<a href="/brand/orders${s ? `?status=${s}` : ''}" aria-current="${String(status === s)}">${label}${counts[s] ? html` <span class="tab-count">${counts[s]}</span>` : ''}</a>`)}</nav>
  ${
    orders.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Order</th><th>Shop</th><th>Placed</th><th>Status</th><th class="num">Order value</th><th class="num">Your payout</th></tr></thead>
    <tbody>${orders.map(
      (o) => html`<tr class="rowlink">
      <td><span><a href="/brand/orders/${o.id}"><strong>Order #${o.id}</strong></a>${o.is_first_order ? html` <span class="badge b-accent">First</span>` : ''}</span></td>
      <td data-label="Shop"><span>${o.shop_name} <small class="muted">· ${o.city}</small></span></td>
      <td class="nowrap" data-label="Placed">${fmtDate(o.placed_at)}</td>
      <td data-label="Status"><span>${o.terms === 'upfront' && o.payment_status === 'unpaid' && o.status === 'placed' ? html`<span class="badge b-gray">Awaiting payment</span>` : statusBadge(o.status)}${o.is_direct ? html` <span class="badge b-blue">Direct</span>` : ''}</span></td>
      <td class="num" data-label="Order value">${inr(o.total_paise)}</td>
      <td class="num" data-label="Your payout">${o.status === 'declined' || o.status === 'cancelled' ? '—' : inr(o.payout_paise)}</td>
    </tr>`,
    )}</tbody></table></div>`
      : html`<div class="card">${emptyState('📭', 'No orders here', 'New orders show up here and on your dashboard.')}</div>`
  }
  ${page > 1 || hasNext ? html`<nav class="pagination" aria-label="Pages">${page > 1 ? html`<a class="btn btn-ghost btn-sm" href="/brand/orders?${status ? `status=${status}&` : ''}page=${page - 1}">${icon('arrow-left', { size: 15 })} Newer</a>` : ''}<span class="btn btn-sm muted">Page ${page}</span>${hasNext ? html`<a class="btn btn-ghost btn-sm" href="/brand/orders?${status ? `status=${status}&` : ''}page=${page + 1}">Older ${icon('arrow-right', { size: 15 })}</a>` : ''}</nav>` : ''}`;
}

export function brandOrderDetailPage(ctx, { o, brand }) {
  const r = o.retailer;
  return html`
  <a class="backlink" href="/brand/orders">${icon('arrow-left', { size: 15 })} Orders</a>
  <div class="page-head"><div><h1>Order #${o.id}</h1><p>${r.shop_name}, ${r.city} · placed ${fmtDateTime(o.placed_at)}</p></div>
    <div class="btn-row">${statusBadge(o.status)}${o.is_first_order ? html`<span class="badge b-accent">First order from this shop</span>` : ''}${o.is_direct ? html`<span class="badge b-blue">Thokly Direct · ${pct(o.commission_bp)} commission</span>` : ''}</div></div>
  <div class="layout-2">
    <div class="stack">
      <div class="card">${timeline(o)}</div>
      ${actionsCard(ctx, o, brand)}
      <div class="card table-wrap">
        <div class="card-head"><h2 class="h3">Pick list</h2>${o.invoice_no ? html`<a class="btn btn-ghost btn-sm" href="/invoices/${o.id}">GST invoice ${o.invoice_no}</a>` : ''}</div>
        <table><thead><tr><th>Product</th><th class="num">Qty</th><th class="num">Rate</th><th class="num hide-sm">GST</th><th class="num">Taxable</th></tr></thead>
        <tbody>${o.items.map((i) => html`<tr><td>${i.name}<br><small class="mono">${i.sku} · HSN ${i.hsn}</small></td><td class="num">${i.qty}</td><td class="num">${inr(i.unit_paise)}</td><td class="num hide-sm">${pct(i.gst_rate_bp)}</td><td class="num">${inr(i.taxable_paise)}</td></tr>`)}</tbody></table>
      </div>
      ${o.note ? html`<div class="card"><strong>Note from the shop:</strong> ${o.note}</div>` : ''}
      ${o.issue ? issueCard(ctx, o) : ''}
    </div>
    <aside class="stack sticky">
      <div class="card summary">
        <h2 class="h3">Your payout</h2>
        ${valueRows(o)}
        ${taxRows(o)}
        ${moneyRow('Invoice total', o.total_paise, 'total')}
        ${moneyRow(`Commission ${pct(o.commission_bp)}`, -o.commission_paise)}
        ${moneyRow('GST on commission (18%)', -o.commission_gst_paise)}
        ${moneyRow('TCS (GST s.52) 0.5%', -o.tcs_paise)}
        ${moneyRow('TDS on e-commerce sales 0.1%', -o.tds_paise)}
        ${o.chargeback ? moneyRow(`Credit note charged to you (CN-P${o.issue.id})`, -o.chargeback) : ''}
        ${moneyRow('You receive', o.payout_status === 'void' ? 0 : o.payout_paise, 'total')}
        <small>${payoutLine(o)}</small>
      </div>
      <div class="card"><h2 class="h3">Ship to</h2><p class="m0">${r.shop_name}<br>Attn: ${r.owner} · <a href="tel:+91${r.phone}">+91 ${r.phone}</a><br>${r.address}<br>${r.city} ${r.pincode}, ${stateName(o.ship_state_code)}<br>${r.gstin ? html`GSTIN <span class="mono">${r.gstin}</span>` : html`Unregistered (Udyam <span class="mono">${r.udyam}</span>)`}</p></div>
      ${helpCard(`Hi Thokly, I need help with order #${o.id} (${brand.name}).`)}
    </aside>
  </div>`;
}

const ISSUE_KINDS = { damaged: 'Damaged items', short: 'Items missing', wrong: 'Wrong items', not_received: 'Parcel not received' };

/** The shop's problem report, as the brand sees it: open (payout on hold) or how it was resolved. */
function issueCard(ctx, o) {
  const is = o.issue;
  const items = JSON.parse(is.items_json).map((i) => `${i.qty} × ${i.name}`).join(', ');
  const outcome = {
    open: html`Thokly support will contact you; the payout for this order is on hold until it's resolved.`,
    credited:
      is.charged_to === 'brand'
        ? html`Resolved: <strong>${inr(is.credited_paise ?? is.amount_paise)}</strong> credited to the shop and deducted from your payout.`
        : html`Resolved: ${inr(is.credited_paise ?? is.amount_paise)} credited to the shop, covered by Thokly. Your payout is unchanged.`,
    reshipped: is.reship_tracking
      ? html`Replacement sent: ${is.reship_courier}, tracking <span class="mono">${is.reship_tracking}</span>. Your payout is released.`
      : html`Resolved: please reship the affected items, then enter the tracking number. The payout stays on hold until you do.
        <form method="post" action="/brand/orders/${o.id}/reship" class="grid-3 mt-10">${csrf(ctx)}
          <div class="field"><label for="reship_courier">Courier</label><input id="reship_courier" name="courier" required maxlength="60"></div>
          <div class="field"><label for="reship_tracking">Tracking / AWB no.</label><input id="reship_tracking" name="tracking" required maxlength="40"></div>
          <div class="field"><span class="spacer" aria-hidden="true"></span><button class="btn btn-primary btn-block" type="submit">Replacement sent</button></div></form>`,
    rejected: html`Resolved: the report was not accepted. Your payout is released.`,
  }[is.status];
  const badge = { open: ['b-amber', 'Under review'], credited: ['b-gray', 'Credited'], reshipped: ['b-blue', 'Reship'], rejected: ['b-green', 'Not accepted'] }[is.status];
  return html`<div class="card"><div class="card-head"><h2 class="h3">Problem reported by the shop</h2><span class="badge ${badge[0]}">${badge[1]}</span></div>
    <p class="m0">${ISSUE_KINDS[is.kind]}: ${items} (${inr(is.amount_paise)} claimed)</p>
    <p class="muted m0">“${is.note}”</p>${issuePhotos(is)}
    <p class="m0 mt-8">${outcome}${is.admin_note ? html`<br><small>Thokly: ${is.admin_note}</small>` : ''}</p></div>`;
}

function payoutLine(o) {
  if (o.payout_hold) return o.issue?.status === 'reshipped' ? 'On hold until you enter the tracking number of the replacement.' : 'On hold while Thokly reviews the problem the shop reported.';
  if (o.payout_status === 'paid') return `Paid to your bank on ${fmtDate(o.payout_paid_at)}.`;
  if (o.payout_status === 'eligible') return `Delivered. Paid to you ${PAYOUT_PROMISE}, whether or not the shop has paid.`;
  if (o.payout_status === 'void') return 'No payout: the order was not fulfilled.';
  return `Paid to you ${PAYOUT_PROMISE}${config.net60 ? ', even if the shop is on Net 60' : ''}.`;
}

function actionsCard(ctx, o, brand) {
  if (o.terms === 'upfront' && o.payment_status === 'unpaid' && o.status === 'placed') {
    return html`<div class="card"><div class="notice m0">${icon('clock', { size: 16 })}<strong>Awaiting the shop's payment.</strong> Don't pack or ship yet. We'll notify you as soon as it's paid; unpaid orders are cancelled after 48 hours.</div></div>`;
  }
  const shipBy = dispatchBy(o, brand.lead_time_days);
  const late = clock.now().toISOString() > shipBy;
  if (o.status === 'placed') {
    return html`<div class="card stack">
      <div class="card-head"><h2 class="h3">New order: accept or decline</h2><small>Accept by <strong>${fmtDateTime(new Date(new Date(o.released_at || o.placed_at).getTime() + RULES.acceptWithinHours * 3600_000).toISOString())}</strong>, or it is cancelled automatically</small></div>
      <p class="m0">After accepting, dispatch by <strong>${fmtDate(endOfIstDay(clock.now(), brand.lead_time_days))}</strong> (your promise: ${brand.lead_time_days} days).</p>
      <div class="btn-row">
        <form method="post" action="/brand/orders/${o.id}/accept">${csrf(ctx)}<button class="btn btn-primary" type="submit">Accept order</button></form>
        <a class="btn btn-ghost" href="/brand/orders/${o.id}/slip">${icon('printer', { size: 16 })} Packing slip</a>
      </div>
      ${declineForm(ctx, o)}
    </div>`;
  }
  if (o.status === 'accepted') {
    const sp = posted(ctx, `/brand/orders/${o.id}/ship`);
    return html`<div class="card stack">
      <div class="card-head"><h2 class="h3">Ready to ship?</h2><span class="${late ? 'late' : 'muted'}">${late ? 'Late: ' : ''}Ship by ${fmtDate(shipBy)}</span></div>
      ${o.needsEwayBill ? html`<div class="notice">Consignment value is ${inr(o.consignmentValue)} (taxable goods), above ₹50,000: an <strong>e-way bill</strong> is required before dispatch.</div>` : ''}
      ${
        o.needsIrn
          ? o.prepared_invoice_no
            ? html`<div class="notice info">E-invoice: generate the IRN on the IRP for invoice <strong class="mono">${o.prepared_invoice_no}</strong> dated <strong>${fmtDate(o.invoiced_at)}</strong>, then paste the IRP's response below.</div>`
            : html`<div class="notice info stack">E-invoicing applies to this order. First reserve the invoice number, then generate the IRN for that number on the IRP.
          <form method="post" action="/brand/orders/${o.id}/prepare-invoice">${csrf(ctx)}<button class="btn btn-ghost btn-sm" type="submit">Get invoice number</button></form></div>`
          : ''
      }
      <p class="m0"><a class="btn btn-ghost btn-sm" href="/brand/orders/${o.id}/slip">${icon('printer', { size: 16 })} Packing slip</a> <small class="muted">Pack, book the courier, then mark shipped to issue the GST invoice that travels with the parcel.</small></p>
      ${
        o.needsIrn && !o.prepared_invoice_no
          ? ''
          : html`<form method="post" action="/brand/orders/${o.id}/ship" class="grid-3">
        ${csrf(ctx)}
        <div class="field"><label for="courier">Courier</label><input id="courier" name="courier" required maxlength="60" placeholder="Delhivery" value="${pv(sp, 'courier')}"></div>
        <div class="field"><label for="tracking">Tracking / AWB / LR no.</label><input id="tracking" name="tracking" required maxlength="40" value="${pv(sp, 'tracking')}"></div>
        ${o.needsEwayBill ? html`<div class="field"><label for="ewaybill">E-way bill no.</label><input id="ewaybill" name="ewaybill" required inputmode="numeric" maxlength="14" pattern="[0-9]{4} ?[0-9]{4} ?[0-9]{4}" title="The 12-digit e-way bill number" value="${pv(sp, 'ewaybill')}"></div>` : ''}
        ${
          o.needsIrn && o.prepared_invoice_no
            ? html`<div class="field field-wide"><label for="irn_qr">IRP response or signed QR code</label><textarea id="irn_qr" name="irn_qr" required rows="3" maxlength="40000" class="mono" spellcheck="false" autocomplete="off" aria-describedby="irn_qr_hint">${pv(sp, 'irn_qr')}</textarea>
            <div class="hint" id="irn_qr_hint">Paste the JSON the IRP returned for invoice ${o.prepared_invoice_no}: we read the IRN, ack no., ack date and signed QR code from it and print the QR on the invoice. Or paste just the SignedQRCode text (starts with “eyJ”) and fill in the three fields below.</div></div>
          <div class="field"><label for="irn">IRN</label><input id="irn" name="irn" maxlength="64" class="mono" autocomplete="off" value="${pv(sp, 'irn')}"></div>
          <div class="field"><label for="irn_ack_no">IRP ack no.</label><input id="irn_ack_no" name="irn_ack_no" inputmode="numeric" maxlength="20" autocomplete="off" value="${pv(sp, 'irn_ack_no')}"></div>
          <div class="field"><label for="irn_ack_date">IRP ack date</label><input id="irn_ack_date" name="irn_ack_date" type="date" value="${pv(sp, 'irn_ack_date')}"></div>`
            : ''
        }
        <div class="field"><span class="spacer" aria-hidden="true"></span><button class="btn btn-accent btn-block" type="submit">Mark shipped &amp; issue invoice</button></div>
      </form>`
      }
      ${declineForm(ctx, o)}
    </div>`;
  }
  if (o.status === 'shipped') {
    return html`<div class="card"><div class="card-head"><h2 class="h3">In transit</h2><small>Shipped ${relDays(o.shipped_at)}</small></div>
      <p class="m0">${o.courier} · <span class="mono">${o.tracking}</span>. The shop confirms delivery in the app, or it is confirmed automatically ${RULES.autoDeliverDays} days after dispatch. Your payout is scheduled at that point.</p></div>`;
  }
  return '';
}

function declineForm(ctx, o) {
  return html`${o.prepared_invoice_no || !o.items?.length ? '' : html`<details><summary class="muted">Can't send everything? Send less instead of declining</summary>
    <form method="post" action="/brand/orders/${o.id}/adjust" class="mt-8" data-confirm="Change the quantities? The shop is told the new total.">
      ${csrf(ctx)}
      <table><thead><tr><th>Item</th><th class="num">Ordered</th><th class="num">You can send</th></tr></thead>
        <tbody>${o.items.map((i) => html`<tr><td>${i.name}<br><small class="mono">${i.sku}</small></td><td class="num">${i.qty}</td><td class="num"><input type="number" name="qty_${i.id}" min="0" max="${i.qty}" value="${i.qty}" class="w-90" aria-label="Quantity you can send of ${i.name}"></td></tr>`)}</tbody></table>
      <div class="field mt-10"><label for="adjust-${o.id}">Note to the shop</label><input id="adjust-${o.id}" name="reason" required maxlength="300" placeholder="e.g. Only 6 left in stock; restocking next month"></div>
      ${o.status === 'placed' ? html`<p class="hint">The order stays New: accept it after saving the new quantities.</p>` : ''}
      <button class="btn btn-ghost" type="submit">Save new quantities</button>
    </form>
  </details>`}
  <details><summary class="muted">Can't fulfil this order?</summary>
    <form method="post" action="/brand/orders/${o.id}/decline" class="mt-8" data-confirm="Decline this order? The shop will be notified.">
      ${csrf(ctx)}
      <div class="field"><label for="reason-${o.id}">Reason (shared with the shop)</label><input id="reason-${o.id}" name="reason" required maxlength="300" placeholder="e.g. Out of stock on two items until next month"></div>
      <button class="btn btn-danger" type="submit">Decline order</button>
    </form>
  </details>`;
}

export function brandPayoutsPage(ctx, { ledger, totals = null, page = 1, hasNext = false }) {
  const sum = (f) => ledger.filter(f).reduce((s, o) => s + o.payout_paise, 0);
  const t = totals || { paid: sum((o) => o.payout_status === 'paid'), eligible: sum((o) => o.payout_status === 'eligible'), pending: sum((o) => o.payout_status === 'pending') };
  return html`
  <div class="page-head"><div><h1>Payouts</h1><p>Thokly pays you ${PAYOUT_PROMISE}, whether or not the shop has paid. Deductions shown per order.</p></div>
    <details class="export-menu"><summary class="btn btn-ghost btn-sm">${icon('download', { size: 16 })} GST reports (CSV)</summary>
      <form class="export-panel stack" method="get" action="/brand/sales.csv"><div class="field m0"><label for="month">Month</label><input id="month" type="month" name="month"><div class="hint">Leave empty for all months. One row per invoice and GST rate.</div></div>
        <button class="btn btn-primary btn-sm" type="submit">Sales register</button>
        <button class="btn btn-ghost btn-sm" type="submit" formaction="/brand/hsn.csv">HSN summary</button>
        <button class="btn btn-ghost btn-sm" type="submit" formaction="/brand/gstr1.csv">GSTR-1 B2C &amp; nil-rated summary</button>
        <button class="btn btn-ghost btn-sm" type="submit" formaction="/invoices/print">Print all invoices of the month</button></form></details></div>
  <div class="kpis">
    <div class="kpi good"><div class="label">Paid to you</div><div class="value">${inr(t.paid)}</div></div>
    <div class="kpi"><div class="label">Scheduled</div><div class="value">${inr(t.eligible)}</div><div class="sub">delivered orders</div></div>
    <div class="kpi"><div class="label">In progress</div><div class="value">${inr(t.pending)}</div><div class="sub">payout due after delivery</div></div>
  </div>
  ${
    ledger.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Order</th><th>Shop</th><th class="num">Invoice total</th><th class="num">Commission + GST</th><th class="num">TCS + TDS</th><th class="num">Credit notes charged</th><th class="num">Payout</th><th>Status</th></tr></thead>
    <tbody>${ledger.map(
      (o) => html`<tr><td data-label="Order"><a href="/brand/orders/${o.id}">#${o.id}</a>${o.invoice_no ? html`<br><small class="mono">${o.invoice_no}</small>` : ''}</td><td data-label="Shop">${o.shop_name}</td>
      <td data-label="Invoice total" class="num">${inr(o.total_paise)}</td><td data-label="Commission + GST" class="num">${inr(o.commission_paise + o.commission_gst_paise)}</td><td data-label="TCS + TDS" class="num">${inr(o.tcs_paise + o.tds_paise)}</td>
      <td data-label="Credit notes charged" class="num">${o.chargeback_paise ? inr(-o.chargeback_paise) : '—'}</td>
      <td data-label="Payout" class="num"><strong>${o.payout_status === 'void' ? '—' : inr(o.payout_paise)}</strong></td>
      <td data-label="Status">${
        o.payout_status === 'paid'
          ? html`<span class="badge b-green">Paid ${fmtDate(o.payout_paid_at)}</span>${o.payout_utr ? html`<br><small class="mono">UTR ${o.payout_utr}</small>` : ''}`
          : o.payout_hold
            ? html`<span class="badge b-amber">On hold: problem reported</span>`
            : o.payout_status === 'eligible'
              ? html`<span class="badge b-blue">Scheduled</span>`
              : o.payout_status === 'void'
                ? html`<span class="badge b-gray">—</span>`
                : html`<span class="badge b-gray">After delivery</span>`
      }</td></tr>`,
    )}</tbody></table></div>
    <p class="muted mt-12">TCS is deposited against your GSTIN (GSTR-8) and TDS against your PAN; both show in your GST and income-tax returns. GST on commission is claimable as input tax credit using Thokly's monthly <a href="/brand/commission-invoices">commission invoice</a>.</p>`
      : html`<div class="card">${emptyState('💸', 'No payouts yet', 'Payouts appear here once your orders are delivered.')}</div>`
  }
  ${page > 1 || hasNext ? html`<nav class="pagination" aria-label="Pages">${page > 1 ? html`<a class="btn btn-ghost btn-sm" href="/brand/payouts?page=${page - 1}">${icon('arrow-left', { size: 15 })} Newer</a>` : ''}<span class="btn btn-sm muted">Page ${page}</span>${hasNext ? html`<a class="btn btn-ghost btn-sm" href="/brand/payouts?page=${page + 1}">Older ${icon('arrow-right', { size: 14 })}</a>` : ''}</nav>` : ''}`;
}

export function commissionInvoicesPage(ctx, { invoices }) {
  return html`
  <a class="backlink" href="/brand/payouts">${icon('arrow-left', { size: 15 })} Payouts</a>
  <div class="page-head"><div><h1>Commission invoices</h1><p>Thokly's monthly tax invoice for its commission. Use it to claim input tax credit on the GST on commission.</p></div></div>
  ${
    invoices.length
      ? html`<div class="card table-wrap"><table><thead><tr><th>Month</th><th>Invoice</th><th class="num">Commission</th><th class="num">GST</th><th class="num">Total</th></tr></thead><tbody>
    ${invoices.map((i) => html`<tr><td>${monthLabel(i.month)}</td><td><a href="/brand/commission-invoices/${i.id}" class="mono">${i.invoice_no}</a></td><td class="num">${inr(i.taxable_paise)}</td><td class="num">${inr(i.cgst_paise + i.sgst_paise + i.igst_paise)}</td><td class="num">${inr(i.total_paise)}</td></tr>`)}
    </tbody></table></div>`
      : html`<div class="card">${emptyState('🧾', 'No commission invoices yet', 'Invoices are issued at the start of each month for the previous month’s orders.')}</div>`
  }`;
}

export function brandSettingsPage(ctx, { brand, error, values, bankError = '', bankValues = null }) {
  const pk = posted(ctx, '/brand/pickup');
  const val = (k, d) => (values && values[k] !== undefined ? values[k] : d);
  const bv = (k, d = '') => (bankValues && bankValues[k] !== undefined ? bankValues[k] : d);
  return html`
  <div class="auth stack">
    <div class="page-head"><div><h1>Settings</h1><p>Payout account, pickup address, GST details and your brand profile.</p></div></div>
    <div class="card">
      <h2>Payout bank account</h2>
      ${
        brand.bank_account_no
          ? html`<p>Payouts go to <strong>${brand.bank_holder}</strong> · A/c <span class="mono">••••${brand.bank_account_no.slice(-4)}</span> · ${brand.bank_ifsc}
            ${brand.bank_verified_at ? html`<span class="badge b-green">Verified</span>` : html`<span class="badge b-amber">Verification pending (₹1 test transfer)</span>`}</p>`
          : html`<div class="notice">Add your bank account so Thokly can pay you. We verify it with a ₹1 test transfer.</div>`
      }
      ${bankError ? html`<div class="flash flash-error" role="alert">${bankError}</div>` : ''}
      <details ${brand.bank_account_no && !bankError ? '' : html`open`}><summary class="muted">${brand.bank_account_no ? 'Change bank account' : 'Add bank account'}</summary>
        <form method="post" action="/brand/bank" class="mt-12">
          ${csrf(ctx)}
          <div class="field"><label for="bank_holder">Account holder name</label><input id="bank_holder" name="bank_holder" required maxlength="100" value="${bv('bank_holder')}" autocomplete="off"></div>
          <div class="grid-2">
            <div class="field"><label for="bank_account_no">Account number</label><input id="bank_account_no" name="bank_account_no" required inputmode="numeric" maxlength="18" autocomplete="off"></div>
            <div class="field"><label for="bank_account_confirm">Re-enter account number</label><input id="bank_account_confirm" name="bank_account_confirm" required inputmode="numeric" maxlength="18" autocomplete="off"></div>
          </div>
          <div class="field"><label for="bank_ifsc">IFSC</label><input id="bank_ifsc" name="bank_ifsc" required maxlength="11" autocapitalize="characters" placeholder="HDFC0001234" value="${bv('bank_ifsc')}"></div>
          <div class="field"><label for="bank_current_password">Your current password</label><input id="bank_current_password" name="current_password" type="password" required autocomplete="current-password"><div class="hint">Needed to change where payouts go. We also tell you by notification (and email) whenever it changes.</div></div>
          <p class="hint">Changing the account pauses payouts until we re-verify it, to protect you from payout fraud.</p>
          <button class="btn btn-primary" type="submit">Save bank account</button>
        </form>
      </details>
    </div>
    <div class="card">
      <h2>Pickup address</h2>
      <form method="post" action="/brand/pickup">
        ${csrf(ctx)}
        <div class="field"><label for="pickup_address">Where couriers collect parcels</label><input id="pickup_address" name="pickup_address" required maxlength="300" value="${pv(pk, 'pickup_address', brand.pickup_address || '')}" autocomplete="street-address"></div>
        <div class="field"><label for="pickup_pincode">PIN code</label><input id="pickup_pincode" name="pickup_pincode" required inputmode="numeric" maxlength="7" value="${pv(pk, 'pickup_pincode', brand.pickup_pincode || '')}" autocomplete="postal-code" class="w-150"></div>
        <button class="btn btn-ghost" type="submit">Save pickup address</button>
      </form>
    </div>
    <div class="card">
      <h2>Brand profile &amp; terms</h2>
      ${error ? html`<div class="flash flash-error">${error}</div>` : ''}
      <form method="post" action="/brand/settings">
        ${csrf(ctx)}
        <div class="field"><label for="brand_name_ro">Brand name</label><input id="brand_name_ro" value="${brand.name}" readonly aria-readonly="true"><div class="hint">GSTIN ${brand.gstin} · ${stateName(brand.state_code)}. To change these, message Thokly support on WhatsApp.</div></div>
        <div class="field"><label for="legal_name">Legal name (as on your GST certificate)</label><input id="legal_name" name="legal_name" maxlength="120" value="${val('legal_name', brand.legal_name || brand.name)}"><div class="hint">Printed on your tax invoices. Changing it needs your password below and pauses payouts until we re-verify your bank account.</div></div>
        <div class="field"><label for="profile_current_password">Current password <span class="muted">(only to change the legal name)</span></label><input id="profile_current_password" name="current_password" type="password" autocomplete="current-password"></div>
        <div class="grid-2">
          <div class="field"><label for="gst_scheme">GST registration type</label><select id="gst_scheme" name="gst_scheme">
            <option value="regular" ${String(val('gst_scheme', brand.gst_scheme)) === 'regular' ? html`selected` : ''}>Regular</option>
            <option value="composition" ${String(val('gst_scheme', brand.gst_scheme)) === 'composition' ? html`selected` : ''}>Composition scheme</option></select>
            <div class="hint">Composition brands issue bills of supply (no GST) and can sell only within their own state.</div></div>
          <div class="field"><label for="fssai">FSSAI licence no. <span class="muted">(food brands)</span></label><input id="fssai" name="fssai" inputmode="numeric" maxlength="14" value="${val('fssai', brand.fssai || '')}"></div>
        </div>
        <div class="field"><label class="check"><input type="checkbox" name="einvoice" value="1" ${String(val('einvoice', brand.einvoice)) === '1' ? html`checked` : ''}> Our turnover exceeded ₹5 crore in a financial year since 2017-18 (e-invoicing applies)</label><div class="hint">You'll enter the IRN from the e-invoice portal when you ship to GST-registered shops.</div></div>
        <div class="field"><label for="tagline">One-line description</label><input id="tagline" name="tagline" maxlength="120" value="${val('tagline', brand.tagline)}"></div>
        <div class="grid-2">
          <div class="field"><label for="category">Main category</label><select id="category" name="category">${CATEGORIES.map((c) => html`<option value="${c.slug}" ${sel(c.slug, val('category', brand.category))}>${c.label}</option>`)}</select></div>
          <div class="field"><label for="city">Ships from (city)</label><input id="city" name="city" required maxlength="80" value="${val('city', brand.city)}"></div>
        </div>
        <div class="grid-2">
          <div class="field"><label for="min_order">Minimum order (₹, before GST)</label><input id="min_order" name="min_order" required inputmode="decimal" value="${val('min_order', paiseToInput(brand.min_order_paise))}"></div>
          <div class="field"><label for="lead_time_days">Dispatch within (days)</label><input id="lead_time_days" name="lead_time_days" type="number" min="1" max="30" required value="${val('lead_time_days', brand.lead_time_days)}"></div>
        </div>
        <div class="field"><label for="reorder_min">Reorder minimum (₹, optional)</label><input id="reorder_min" name="reorder_min" inputmode="decimal" value="${val('reorder_min', brand.reorder_min_paise ? paiseToInput(brand.reorder_min_paise) : '')}"><div class="hint">A lower minimum for shops that already ordered from you. Repeat orders are where you win.</div></div>
        <div class="grid-2">
          <div class="field"><label for="shipping_fee">Shipping fee per order (₹)</label><input id="shipping_fee" name="shipping_fee" inputmode="decimal" value="${val('shipping_fee', paiseToInput(brand.shipping_fee_paise || 0))}"><div class="hint">0 = free shipping. Charged to the shop, taxed with the goods.</div></div>
          <div class="field"><label for="free_shipping_above">Free shipping above (₹, goods value)</label><input id="free_shipping_above" name="free_shipping_above" inputmode="decimal" value="${val('free_shipping_above', paiseToInput(brand.free_shipping_above_paise || 0))}"><div class="hint">0 = no threshold. ₹5,000 is a popular choice.</div></div>
        </div>
        <div class="field"><label for="story">Brand story</label><textarea id="story" name="story" maxlength="1500">${val('story', brand.story)}</textarea></div>
        <button class="btn btn-primary" type="submit">Save</button>
      </form>
    </div>
  </div>`;
}

export { CATEGORY_BY_SLUG };

export function importPage(ctx, { error = '', errors = [], total = 0 } = {}) {
  return html`
  <a class="backlink" href="/brand/products">${icon('arrow-left', { size: 15 })} Products</a>
  <div class="auth">
    <div class="card">
      <h1>Import products from CSV</h1>
      <p>Add or update many products at once. Rows are matched by <strong>SKU</strong>: new SKUs are created, existing ones updated. If any row has a problem, nothing is imported and you'll see every error.</p>
      <p><a class="btn btn-ghost btn-sm" href="/brand/products/template.csv">${icon('download', { size: 16 })} Download template</a></p>
      <p class="hint">Columns: name, sku, category (${CATEGORIES.map((c) => c.slug).join(', ')}), hsn, gst_rate (0/3/5/18/40), wholesale, mrp, case_pack, stock, uqc, net_qty, shelf_life, description, active (yes/no). Up to 500 rows.</p>
      ${error ? html`<div class="flash flash-error" role="alert">${error}</div>` : ''}
      ${
        errors.length
          ? html`<div class="flash flash-error" role="alert">${errors.length} of ${total} row${total === 1 ? '' : 's'} need fixing. Nothing was imported.</div>
        <div class="table-wrap"><table><thead><tr><th>Line</th><th>SKU</th><th>Problem</th></tr></thead><tbody>
        ${errors.slice(0, 100).map((e) => html`<tr><td>${e.line}</td><td class="mono">${e.sku}</td><td>${e.message}</td></tr>`)}</tbody></table></div>
        ${errors.length > 100 ? html`<p class="muted">Showing the first 100 problems.</p>` : ''}`
          : ''
      }
      <form method="post" action="/brand/products/import" enctype="multipart/form-data" class="mt-12">
        ${csrf(ctx)}
        <div class="field"><label for="file">CSV file</label><input id="file" name="file" type="file" accept=".csv,text/csv" required></div>
        <div class="field"><label class="check"><input type="checkbox" name="overwrite_stock" value="1"> Also overwrite stock for existing products</label><div class="hint">Leave unticked to keep live stock (orders may have come in since your export).</div></div>
        <button class="btn btn-primary" type="submit">Import</button>
      </form>
    </div>
  </div>`;
}

/** The shops that stock this brand: who to thank, who to nudge for a reorder. */
export function brandShopsPage(ctx, { brand, shops, origin }) {
  const link = `${origin}/brands/${brand.slug}`;
  return html`
  <div class="page-head"><div><h1>Your shops</h1><p>${shops.length} shop${shops.length === 1 ? ' stocks' : 's stock'} ${brand.name}. Repeat orders are the best sign a product sells.</p></div></div>
  ${
    shops.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Shop</th><th class="num">Orders</th><th class="num">Bought</th><th>First order</th><th>Last order</th><th><span class="sr-only">Reorder nudge</span></th></tr></thead>
    <tbody>${shops.map(
      (s) => html`<tr>
      <td><span><strong>${s.shop_name}</strong> <small class="muted">· ${s.city}</small>${s.direct ? html` <span class="badge b-blue">Direct</span>` : ''}</span></td>
      <td class="num" data-label="Orders">${s.orders}</td>
      <td class="num" data-label="Bought">${inr(s.gmv)}</td>
      <td data-label="First order">${fmtDate(s.first_at)}</td>
      <td data-label="Last order"><span>${fmtDate(s.last_at)} ${s.daysSince >= 45 ? html`<span class="badge b-amber">${s.daysSince} days ago</span>` : ''}</span></td>
      <td class="right">${s.daysSince >= 30 ? html`<a class="btn btn-ghost btn-sm" href="${shareLink(`Hi ${s.shop_name}, time to restock ${brand.name}? Reorder in one tap on Thokly: ${link}`)}" target="_blank" rel="noopener noreferrer">Send reorder nudge</a>` : ''}</td>
    </tr>`,
    )}</tbody></table></div>`
      : html`<div class="card">${emptyState('store', 'No shops yet', 'Shops that order from you show up here. Share your invite link from the dashboard to bring your existing stockists on Thokly Direct.')}</div>`
  }`;
}
