import { html } from '../lib/html.js';
import { inr, pct, landedUnitPaise } from '../lib/money.js';
import { fmtDate, fmtDateTime, relDays, clock, endOfIstDay } from '../lib/dates.js';
import { stateName, STATE_OPTIONS, sgstLabel } from '../lib/gstin.js';
import { CATEGORIES, CATEGORY_BY_SLUG, RULES, MRP_BANDS, PAYOUT_PROMISE } from '../config.js';
import { dispatchBy } from '../services/orders.js';
import { posted, pv } from './posted.js';
import {
  csrf,
  productCard,
  brandCard,

  productVisual,
  monogram,
  statusBadge,
  paymentBadge,
  kycBadge,
  marginBadge,
  timeline,
  creditMeter,
  emptyState,
  pagination,
  moneyRow,
  taxRows,
  helpCard,
  payInstructions,
  supportLink,
  shippingPolicy,
  valueRows,
  paymentClaimBlock,
} from './components.js';
import { config } from '../config.js';
import { icon, CATEGORY_ICON } from './icons.js';

const sel = (a, b) => (String(a) === String(b) ? html`selected` : '');

export function discoverPage(ctx, { filters: f, result, counts, credit, trending, query, hasDirect = false, states = [], picks = [] }) {
  const r = ctx.user.retailer;
  const active = Boolean(f.q || f.category || f.state || f.maxMin || f.minMargin || f.direct || f.instock || f.mrp);
  const qs = (patch) => {
    const q = new URLSearchParams(query);
    for (const [k, val] of Object.entries(patch)) (val ? q.set(k, val) : q.delete(k));
    q.delete('page');
    const s = q.toString();
    return s ? `/shop?${s}` : '/shop';
  };
  return html`
  ${
    r.kyc_status === 'pending'
      ? config.net60
        ? html`<div class="notice info">Your shop is being verified (usually within 1 working day). Meanwhile: <strong>provisional Net 60 up to ${inr(credit.limit)}</strong>. Those orders are held and go to the brands once you're verified.</div>`
        : html`<div class="notice info">Your shop is being verified (usually within 1 working day). You can already order and pay by UPI; the brand ships once we confirm your payment.</div>`
      : r.kyc_status === 'rejected'
        ? html`<div class="notice bad">We couldn't verify your shop${r.kyc_note ? html`: <strong>${r.kyc_note}</strong>` : ''}. Message <a href="${supportLink(`Hi Thokly, please help me update my shop details (${r.shop_name}).`)}" target="_blank" rel="noopener noreferrer">Thokly support on WhatsApp</a> to fix your details.</div>`
        : ''
  }
  <section class="hero-shop">
    <div>
      <h1>Namaste, ${String(ctx.user.name || '').split(/\s+/)[0] || r.shop_name}</h1>
      <p>Stock brands your customers will love for ${r.shop_name}. Free returns on your first order with each brand.</p>
    </div>
    ${
      !config.net60
        ? credit.overdue.length
          ? html`<div class="stats"><a class="stat warn" href="/account"><small>${icon('alert', { size: 13 })} Overdue</small><strong>${inr(credit.overdueAmount)}</strong></a></div>`
          : ''
        : r.kyc_status === 'approved'
        ? html`<div class="stats">
        <a class="stat" href="/account"><small>Net 60 available</small><strong>${inr(credit.available)}</strong></a>
        ${
          credit.overdue.length
            ? html`<a class="stat warn" href="/account"><small>${icon('alert', { size: 13 })} Overdue</small><strong>${inr(credit.overdueAmount)}</strong></a>`
            : html`<a class="stat" href="/account"><small>Outstanding</small><strong>${inr(credit.outstanding)}</strong></a>`
        }
      </div>`
        : r.kyc_status === 'pending'
          ? html`<div class="stats"><a class="stat" href="/account"><small>Provisional Net 60</small><strong>up to ${inr(credit.limit)}</strong></a></div>`
          : ''
    }
  </section>

  <form class="searchbar searchbar-top" method="get" action="/shop" role="search">
    ${f.category ? html`<input type="hidden" name="cat" value="${f.category}">` : ''}
    <input type="search" name="q" value="${f.q}" placeholder="Search products, brands, SKUs…" aria-label="Search products, brands and SKUs">
    <button class="btn btn-primary" type="submit">${icon('search', { size: 16 })} Search</button>
  </form>

  <nav class="cats" aria-label="Categories">
    <a class="cat" href="${qs({ cat: '' })}" aria-current="${String(!f.category)}">All</a>
    ${CATEGORIES.filter((c) => counts[c.slug] || f.category === c.slug).map((c) => html`<a class="cat" href="${qs({ cat: c.slug })}" aria-current="${String(f.category === c.slug)}">${icon(CATEGORY_ICON[c.slug], { size: 16 })}${c.label}<small>${counts[c.slug] || 0}</small></a>`)}
  </nav>

  ${
    picks.length
      ? html`<div class="picks mb-18">${picks.map(
          (k) => html`<a class="pick" href="/picks/${k.slug}"><span class="pick-icon">${icon(k.arrive_by ? 'calendar' : 'sparkles', { size: 20 })}</span><strong>${k.title}</strong><small>${k.product_count} product${k.product_count === 1 ? '' : 's'}${k.arrive_by ? ` · in store by ${fmtDate(k.arrive_by)}` : ''}</small></a>`,
        )}</div>`
      : ''
  }
  ${
    trending.length && !active && f.page === 1
      ? html`<div class="card mb-18"><div class="card-head"><h2>Trending with shops in ${r.city}</h2></div><div class="products">${trending.map((p) => productCard(p))}</div></div>`
      : ''
  }

  <div class="layout-side">
    <details class="filters-panel card" open data-active="${active ? '1' : '0'}">
      <summary class="btn btn-ghost btn-block">Filters${active ? ' (on)' : ''}</summary>
      <form class="filters filters-body" method="get" action="/shop">
        ${f.category ? html`<input type="hidden" name="cat" value="${f.category}">` : ''}
        ${f.q ? html`<input type="hidden" name="q" value="${f.q}">` : ''}
        <h2 class="h3">Refine</h2>
        <p class="hint js-only-block">Results update as soon as you change a filter.</p>
        <div class="field"><label for="min_margin">Your margin at least</label>
          <select id="min_margin" name="min_margin" data-autosubmit>
            <option value="">Any margin</option>
            ${[25, 35, 45, 55].map((m) => html`<option value="${m}" ${sel(m, f.minMargin)}>${m}%+</option>`)}
          </select></div>
        <div class="field"><label for="max_min">Brand minimum up to</label>
          <select id="max_min" name="max_min" data-autosubmit>
            <option value="">Any minimum</option>
            ${[2000, 3000, 5000, 10000].map((m) => html`<option value="${m}" ${sel(m * 100, f.maxMin)}>${inr(m * 100)}</option>`)}
          </select></div>
        <div class="field"><label for="state">Made in</label>
          <select id="state" name="state" data-autosubmit>
            <option value="">All of India</option>
            ${STATE_OPTIONS.filter((s) => states.includes(s.code) || s.code === f.state).map((s) => html`<option value="${s.code}" ${sel(s.code, f.state)}>${s.name}</option>`)}
          </select></div>
        <div class="field"><label for="mrp">MRP (your shelf price)</label>
          <select id="mrp" name="mrp" data-autosubmit>
            <option value="">Any price</option>
            ${MRP_BANDS.map((b) => html`<option value="${b.key}" ${sel(b.key, f.mrp)}>${b.label}</option>`)}
          </select></div>
        <div class="field"><label class="check"><input type="checkbox" name="instock" value="1" ${f.instock ? html`checked` : ''} data-autosubmit> In stock only</label></div>
        ${hasDirect ? html`<div class="field"><label class="check"><input type="checkbox" name="direct" value="1" ${f.direct ? html`checked` : ''} data-autosubmit> My Thokly Direct brands</label></div>` : ''}
        <input type="hidden" name="sort" value="${f.sort}">
        <div class="btn-row"><button class="btn btn-primary btn-sm js-hide" type="submit">Apply</button>${active ? html`<a class="btn btn-ghost btn-sm" href="/shop">Clear all</a>` : ''}</div>
      </form>
    </details>

    <section>
      <div class="results-meta">
        <span class="muted">${result.total} product${result.total === 1 ? '' : 's'}${f.category ? ` in ${CATEGORY_BY_SLUG[f.category].label}` : ''}${f.q ? ` for “${f.q}”` : ''}</span>
        <form method="get" action="/shop">
          ${[...new URLSearchParams(query)].filter(([k]) => k !== 'sort' && k !== 'page').map(([k, val]) => html`<input type="hidden" name="${k}" value="${val}">`)}
          <label class="sr-only" for="sort">Sort</label>
          <select id="sort" name="sort" data-autosubmit>
            <option value="popular" ${sel('popular', f.sort)}>Most ordered</option>
            <option value="new" ${sel('new', f.sort)}>Newest</option>
            <option value="margin" ${sel('margin', f.sort)}>Highest margin</option>
            <option value="price_asc" ${sel('price_asc', f.sort)}>Price: low to high</option>
            <option value="price_desc" ${sel('price_desc', f.sort)}>Price: high to low</option>
          </select>
          <noscript><button class="btn btn-ghost btn-sm" type="submit">Sort</button></noscript>
        </form>
      </div>
      ${
        result.rows.length
          ? html`<div class="products">${result.rows.map((p) => productCard(p))}</div>`
          : html`<div class="card">${emptyState(
              '🔍',
              'No products match',
              'Try removing a filter or searching for something broader.',
              html`<div class="btn-row"><a class="btn btn-ghost" href="/shop">Clear filters</a><a class="btn btn-ghost" target="_blank" rel="noopener noreferrer" href="${supportLink(`Hi Thokly, I'm looking for "${f.q || 'a product'}" for my shop. Can you find a brand for it?`)}">Can't find it? Tell us</a></div>`,
            )}</div>`
      }
      ${pagination('/shop', query, f.page, result.pages)}
    </section>
  </div>`;
}

export function brandsPage(ctx, { brands, category, pager = { page: 1, pages: 1, total: brands.length } }) {
  return html`
  <div class="page-head"><div><h1>Brands</h1><p>${pager.total ? `${pager.total} curated Indian brand${pager.total === 1 ? '' : 's'}. ` : 'New brands are being added. '}Every first order comes with free returns (Thokly Direct orders excepted).</p></div></div>
  <nav class="cats">
    <a class="cat" href="/brands" aria-current="${String(!category)}">All</a>
    ${CATEGORIES.map((c) => html`<a class="cat" href="/brands?cat=${c.slug}" aria-current="${String(category === c.slug)}">${icon(CATEGORY_ICON[c.slug], { size: 16 })}${c.label}</a>`)}
  </nav>
  ${brands.length ? html`<div class="brandgrid">${brands.map(brandCard)}</div>` : html`<div class="card">${emptyState('🏷️', 'No brands here yet', 'New brands join every week.')}</div>`}
  ${pagination('/brands', category ? `cat=${category}` : '', pager.page, pager.pages)}`;
}

export function brandPage(ctx, { brand: b, products, isFirstOrder, isDirect, invite = null, pager = { page: 1, pages: 1, total: 0 } }) {
  return html`
  ${
    invite
      ? invite.eligible
        ? html`<div class="notice info"><strong>${b.name} invited you to Thokly Direct.</strong> Accept to order from them as a known stockist.
            <form method="post" action="/invites/accept" class="mt-8">${csrf(ctx)}<input type="hidden" name="code" value="${invite.code}"><button class="btn btn-primary btn-sm" type="submit">Accept invite</button></form></div>`
        : html`<div class="notice">You already order ${b.name} through Thokly, so their invite doesn't change anything.</div>`
      : ''
  }
  <section class="brand-hero">
    ${monogram(b.name)}
    <div>
      <h1>${b.name}</h1>
      <p class="muted m0 mb-6">${b.tagline}</p>
      <div class="facts">
        <span>${icon('map-pin', { size: 16 })}<strong>${b.city}, ${stateName(b.state_code)}</strong></span>
        <span>Minimum <strong>${inr(b.min_order_paise)}</strong>${b.reorder_min_paise ? html` (<strong>${inr(b.reorder_min_paise)}</strong> for reorders)` : ''}</span>
        <span>Dispatch in <strong>${b.lead_time_days} day${b.lead_time_days === 1 ? '' : 's'}</strong></span>
        <span>${icon('truck', { size: 16 })}<strong>${shippingPolicy(b.shipping_fee_paise, b.free_shipping_above_paise)}</strong></span>
        ${b.stockists ? html`<span>Stocked by <strong>${b.stockists} shop${b.stockists === 1 ? '' : 's'}</strong></span>` : ''}
      </div>
    </div>
  </section>
  ${
    b.gst_scheme === 'composition' && ctx.user?.retailer && ctx.user.retailer.state_code !== b.state_code
      ? html`<div class="notice bad">${b.name} is under the GST composition scheme and can only sell to shops in ${stateName(b.state_code)}.</div>`
      : ''
  }
  <div class="btn-row mb-16">
    ${isFirstOrder && !isDirect ? html`<span class="badge b-green">${icon('returns', { size: 13 })} Free returns on your first order</span>` : ''}
    ${isDirect ? html`<span class="badge b-blue">Thokly Direct</span>` : ''}
    <span class="badge b-gray">${CATEGORY_BY_SLUG[b.category]?.label}</span>
  </div>
  ${b.story ? html`<div class="card mb-18"><h2 class="h3">Our story</h2><p class="prewrap m0">${b.story}</p></div>` : ''}
  <h2>${pager.total || products.length} product${(pager.total || products.length) === 1 ? '' : 's'}</h2>
  ${products.length ? html`<div class="products">${products.map((p) => productCard(p, { showBrand: false }))}</div>` : emptyState('📦', 'No products yet', 'This brand is adding its catalogue.')}
  ${pagination(`/brands/${b.slug}`, '', pager.page, pager.pages)}`;
}

export function productPage(ctx, { p, inCart, isFirstOrder, isDirect = false, interState, more }) {
  // Composition suppliers can't sell across state lines.
  const blocked = p.brand_scheme === 'composition' && interState;
  const landed = landedUnitPaise(p.wholesale_paise, p.gst_rate_bp);
  const out = p.stock < p.case_pack;
  const maxQty = Math.floor(p.stock / p.case_pack) * p.case_pack;
  return html`
  <a class="backlink" href="/brands/${p.brand_slug}">${icon('arrow-left', { size: 15 })} ${p.brand_name}</a>
  <div class="pdp">
    <div class="art">${productVisual(p, { size: 'pdp' })}</div>
    <div>
      <a class="muted" href="/brands/${p.brand_slug}">${p.brand_name}</a>
      <h1>${p.name}</h1>
      <div class="btn-row">${marginBadge(p.margin_bp)}${p.case_pack > 1 ? html`<span class="badge b-gray">Sold in packs of ${p.case_pack}</span>` : ''}${p.sold ? html`<span class="badge b-accent">${p.sold} units ordered by shops</span>` : ''}</div>
      <div class="pricebox">
        <div class="row"><span>Wholesale (per unit, before GST)</span><span class="big">${inr(p.wholesale_paise)}</span></div>
        <div class="row"><span>GST ${pct(p.gst_rate_bp)} (${interState ? 'IGST' : `CGST + ${sgstLabel(p.brand_state)}`})</span><span>${inr(landed - p.wholesale_paise)}</span></div>
        <div class="row"><span>Your landed cost</span><strong>${inr(landed)}</strong></div>
        <div class="row"><span>MRP (sell at up to)</span><strong>${inr(p.mrp_paise)}</strong></div>
        <div class="row"><span>Shipping (per order)</span><span>${shippingPolicy(p.shipping_fee_paise, p.free_shipping_above_paise)}</span></div>
        ${(() => {
          // GST-registered shops claim input tax credit, so their per-unit profit is computed ex-GST.
          const gstShop = Boolean(ctx.user.retailer?.gstin);
          const perUnit = gstShop ? Math.round((p.mrp_paise * 10000) / (10000 + p.gst_rate_bp)) - p.wholesale_paise : p.mrp_paise - landed;
          return html`<div class="row"><span>Your margin${gstShop ? ' (after GST credit)' : ''}</span><span class="margin-big">${pct(Math.round(p.margin_bp / 10) * 10)} · ${inr(perUnit)}/unit</span></div>`;
        })()}
      </div>
      ${
        ctx.user.role !== 'retailer'
          ? html`<div class="notice info">Preview: shops see quantity and <strong>Add to cart</strong> here. ${p.stock} units in stock.</div>`
          : blocked
          ? html`<div class="notice bad">${p.brand_name} is under the GST composition scheme and can only sell to shops in ${stateName(p.brand_state)}.</div>`
          : ctx.user.retailer?.kyc_status === 'rejected'
          ? html`<div class="notice bad">Ordering is disabled because we couldn't verify your shop. <a href="${supportLink(`Hi Thokly, please help me update my shop details.`)}" target="_blank" rel="noopener noreferrer">Message support</a>.</div>`
          : out
          ? html`<div class="notice bad">Out of stock right now.</div>`
          : html`<div class="buybox"><form method="post" action="/cart/add" class="btn-row">
          ${csrf(ctx)}
          <input type="hidden" name="product_id" value="${p.id}">
          <div class="qty" data-step="${p.case_pack}" data-max="${maxQty}">
            <button type="button" data-delta="-1" aria-label="Fewer">−</button>
            <input type="number" name="qty" value="${p.case_pack}" min="${p.case_pack}" step="${p.case_pack}" max="${maxQty}" aria-label="Quantity (units)">
            <button type="button" data-delta="1" aria-label="More">+</button>
          </div>
          <button class="btn btn-primary" type="submit">Add to cart</button>
        </form></div>
        <p class="muted mt-8">${p.stock} units in stock · brand minimum ${inr(p.min_order_paise)} · dispatch in ${p.lead_time_days} days</p>`
      }
      ${inCart ? html`<div class="notice info">${inCart} units already in your <a href="/cart">cart</a>.</div>` : ''}
      ${isFirstOrder && !isDirect && !blocked ? html`<p class="good-line">${icon('returns', { size: 17 })} <span><strong>Free returns</strong>: this would be your first order with ${p.brand_name}. ${config.net60 ? `Return unsold items until your payment due date on Net 60, or ${RULES.returnWindowDays} days after delivery on Pay now.` : `Return unsold items up to ${RULES.returnWindowDays} days after delivery.`}</span></p>` : ''}
      ${p.description ? html`<h2 class="h3">About this product</h2><p class="prewrap">${p.description}</p>` : ''}
      <dl class="dl"><dt>SKU</dt><dd class="mono">${p.sku}</dd><dt>HSN</dt><dd class="mono">${p.hsn}</dd><dt>Category</dt><dd>${CATEGORY_BY_SLUG[p.category]?.label}</dd>
        ${p.net_qty ? html`<dt>Net quantity</dt><dd>${p.net_qty}</dd>` : ''}${p.shelf_life ? html`<dt>Best before</dt><dd>${p.shelf_life}</dd>` : ''}${p.brand_fssai ? html`<dt>FSSAI lic.</dt><dd class="mono">${p.brand_fssai}</dd>` : ''}
        ${p.brand_scheme === 'composition' ? html`<dt>GST</dt><dd>Not charged (composition supplier)</dd>` : ''}</dl>
      <details class="mt-12"><summary class="muted">Seller and product declarations</summary>
        <dl class="dl mt-10">
          <dt>Sold by</dt><dd>${p.brand_legal_name || p.brand_name}${p.brand_gstin ? html` · GSTIN <span class="mono">${p.brand_gstin}</span>` : ''}<br><small>${p.brand_address ? `${p.brand_address}${p.brand_pincode ? ` ${p.brand_pincode}` : ''}` : p.brand_city}</small></dd>
          <dt>Made / packed by</dt><dd>${p.maker || p.brand_legal_name || p.brand_name}</dd>
          <dt>Country of origin</dt><dd>${p.origin_country || 'India'}</dd>
          <dt>MRP</dt><dd>${inr(p.mrp_paise)} (incl. of all taxes)</dd>
          <dt>Complaints</dt><dd>Thokly support or the <a href="/legal/grievance">Grievance Officer</a></dd>
        </dl></details>
    </div>
  </div>
  ${more.length ? html`<h2 class="mt-28">More from ${p.brand_name}</h2><div class="products">${more.map((m) => productCard(m, { showBrand: false }))}</div>` : ''}`;
}

export function cartPage(ctx, { cart, credit, retailer }) {
  if (!cart.groups.length) {
    return html`<div class="page-head"><h1>Your cart</h1></div>
      <div class="card">${emptyState('🛒', 'Your cart is empty', 'Find brands your customers will love.', html`<a class="btn btn-primary" href="/shop">Start discovering</a>`)}</div>`;
  }
  const canNet60 = config.net60 && retailer.kyc_status !== 'rejected' && !credit.overdueForCredit && cart.readyTotal <= credit.available && cart.readyTotal > 0;
  const net60Why = !config.net60
    ? 'Coming soon. For now, pay by UPI or bank transfer; the brand ships once we confirm.'
    : retailer.kyc_status === 'rejected'
      ? 'Not available for this account.'
      : retailer.kyc_status === 'pending' && cart.readyTotal <= credit.available
        ? `Up to ${inr(credit.limit)} while we verify your shop. Orders go to the brand as soon as you're verified (usually within a day).`
        : retailer.kyc_status === 'pending'
          ? `Up to ${inr(credit.limit)} until your shop is verified. Pay now for this order, or remove some items.`
          : credit.overdueForCredit
        ? `Paused: ${inr(credit.overdueForCredit)} overdue${credit.overdueAmount ? '' : ' (payment report being checked)'}.`
        : cart.readyTotal > credit.available
          ? `Over your available credit (${inr(credit.available)}).`
          : `Pay about ${fmtDate(endOfIstDay(clock.now(), RULES.netTermsDays + 3))} (${RULES.netTermsDays} days after each brand ships). Available: ${inr(credit.available)}.`;
  return html`
  <div class="page-head"><div><h1>Your cart</h1><p>Each brand ships separately and sends its own GST invoice.</p></div></div>
  <div class="layout-2">
    <div>
      ${cart.groups.map(
        (g) => html`<section class="cartgroup ${g.ready ? '' : 'notready'}">
        <div class="cartgroup-head">
          <div><h2 class="h3"><a href="/brands/${g.brandSlug}">${g.brandName}</a></h2>
            <small>Dispatch in ${g.leadTime} days · ${g.interState ? 'IGST (inter-state)' : `CGST + ${sgstLabel(retailer.state_code)}`}</small></div>
          <div class="btn-row">
            ${g.isFirstOrder && !g.isDirect ? html`<span class="badge b-green">First order · free returns</span>` : ''}
            ${g.isDirect ? html`<span class="badge b-blue">Thokly Direct</span>` : ''}
          </div>
        </div>
        ${g.items.map(
          (i) => html`<div class="cartline">
          <a class="thumb" href="/products/${i.id}">${productVisual(i)}</a>
          <div>
            <a href="/products/${i.id}"><strong>${i.name}</strong></a><br>
            <small>${inr(i.wholesale_paise)} × ${i.qty} units${i.case_pack > 1 ? ` (${i.qty / i.case_pack} pack${i.qty / i.case_pack === 1 ? '' : 's'} of ${i.case_pack})` : ''}</small>
            ${i.issue ? html`<div class="issue">${i.issue}</div>` : ''}
          </div>
          <div class="linecontrols">
            <form method="post" action="/cart/update" class="btn-row" data-autosave>
              ${csrf(ctx)}<input type="hidden" name="product_id" value="${i.id}">
              <span class="hint js-only-block">Saves automatically</span>
              <div class="qty" data-step="${i.case_pack}" data-max="${Math.max(i.case_pack, Math.floor(i.stock / i.case_pack) * i.case_pack)}">
                <button type="button" data-delta="-1" aria-label="Fewer">−</button>
                <input type="number" name="qty" value="${i.qty}" min="0" step="${i.case_pack}" aria-label="Quantity for ${i.name}">
                <button type="button" data-delta="1" aria-label="More">+</button>
              </div>
              <button class="btn btn-ghost btn-sm js-hide" type="submit">Update</button>
            </form>
            <form method="post" action="/cart/remove">${csrf(ctx)}<input type="hidden" name="product_id" value="${i.id}"><button class="btn btn-sm btn-danger" type="submit" aria-label="Remove ${i.name}">Remove</button></form>
          </div>
          <div class="num"><strong>${inr(i.wholesale_paise * i.qty)}</strong></div>
        </div>`,
        )}
        <div class="minbar">
          <div class="lbl"><span>${g.meetsMin ? html`${icon('check', { size: 14 })} Minimum ${inr(g.minOrder)} met` : html`Add <strong>${inr(g.shortBy)}</strong> more to reach the ${inr(g.minOrder)} minimum`}</span><span>${inr(g.subtotal)}${g.shipping ? ` + shipping ${inr(g.shipping)}` : ''} + GST ${inr(g.tax)}</span></div>
          <meter min="0" max="${g.minOrder}" value="${Math.min(g.subtotal, g.minOrder)}" low="${g.minOrder * 0.999}" optimum="${g.minOrder}" aria-label="Progress to minimum"></meter>
          ${g.meetsMin ? '' : html`<p class="mt-8 mb-0"><a href="/brands/${g.brandSlug}">Add more from ${g.brandName} ${icon('arrow-right', { size: 14 })}</a></p>`}
          ${g.shipping && g.freeShippingAbove ? html`<p class="mt-8 mb-0 muted">Shipping ${inr(g.shipping)} · add ${inr(g.freeShippingAbove - g.subtotal)} more for free shipping.</p>` : !g.shipping && g.shippingFee ? html`<p class="mt-8 mb-0 good-text">${icon('check', { size: 14 })} Free shipping unlocked</p>` : ''}
        </div>
      </section>`,
      )}
    </div>
    <aside class="card sticky summary" id="checkout">
      <h2>Checkout</h2>
      ${cart.groups.map(
        (g) => html`<div class="row"><span>${g.brandName}${g.ready ? '' : html` <span class="badge b-amber">not ready</span>`}</span><span>${inr(g.subtotal)}</span></div>`,
      )}
      ${(() => {
        const ready = cart.groups.filter((g) => g.ready);
        if (!ready.length) return '';
        const ship = ready.reduce((s, g) => s + g.shipping, 0);
        const tax = ready.reduce((s, g) => s + g.tax, 0);
        return html`<div class="row"><span>Shipping</span>${ship ? html`<span>${inr(ship)}</span>` : html`<span class="good-text">Free</span>`}</div>
        <div class="row"><span>GST</span><span>${inr(tax)}</span></div>`;
      })()}
      <div class="row total"><span>Order total (incl. GST)</span><span>${cart.readyCount ? inr(cart.readyTotal) : html`<span class="muted">not ready yet</span>`}</span></div>
      <small>Goods before GST per brand; shipping and GST added below. ${cart.readyCount} of ${cart.groups.length} brand order${cart.groups.length === 1 ? '' : 's'} ready.${cart.readyCount < cart.groups.length ? ' Others stay in your cart.' : ''}</small>
      ${
        retailer.kyc_status === 'rejected'
          ? html`<div class="notice bad mt-12">Ordering is disabled because we couldn't verify your shop. <a href="${supportLink(`Hi Thokly, please help me update my shop details (${retailer.shop_name}).`)}" target="_blank" rel="noopener noreferrer">Message Thokly support on WhatsApp</a> to fix your details.</div>`
          : cart.readyCount
          ? html`<form method="post" action="/checkout">
        ${csrf(ctx)}
        <input type="hidden" name="expected_total" value="${cart.readyTotal}">
        ${
          config.net60
            ? html`<div class="terms" role="radiogroup" aria-label="Payment terms">
          <label class="term ${canNet60 ? '' : 'disabled'}"><input type="radio" name="terms" value="net60" ${canNet60 ? html`checked` : html`disabled`}><span><strong>Net 60: pay later</strong><span>${net60Why}</span>${credit.overdue.length ? html`<a href="/account">Pay ${inr(credit.overdueAmount)} to unlock Net 60 ${icon('arrow-right', { size: 14 })}</a>` : ''}</span></label>
          <label class="term"><input type="radio" name="terms" value="upfront" ${canNet60 ? '' : html`checked`}><span><strong>Pay now</strong><span>${config.simulatePayments ? 'Pay the full amount today by UPI (demo mode: payment is simulated).' : 'Pay Thokly by UPI or bank transfer; the brand ships once we confirm (usually within a few hours).'}</span></span></label>
        </div>
        <p class="hint m0">Choosing Net 60 means you accept the <a href="/legal/credit-returns">Credit &amp; returns terms</a>: pay each invoice within 60 days of dispatch.</p>`
            : html`<input type="hidden" name="terms" value="upfront"><p class="m0 mt-12"><strong>Pay now</strong> by UPI or bank transfer${config.simulatePayments ? ' (demo mode: payment is simulated)' : '; the brands get your order once we confirm the payment'}.</p>`
        }
        <div class="field"><label for="note">Note for the brand(s) <span class="muted">(optional)</span></label><input id="note" name="note" maxlength="300" placeholder="e.g. Please pack fragile items well"></div>
        <button class="btn btn-primary btn-block" type="submit">Place ${cart.readyCount} order${cart.readyCount === 1 ? '' : 's'} · ${inr(cart.readyTotal)}</button>
      </form>`
          : html`<div class="notice mt-12">Reach each brand's minimum order to check out. Brands below their minimum stay in your cart.</div>`
      }
    </aside>
  </div>
  ${cart.readyCount ? html`<div class="mobile-cta"><span>${cart.readyCount} order${cart.readyCount === 1 ? '' : 's'} · <strong>${inr(cart.readyTotal)}</strong></span><a class="btn btn-primary" href="#checkout">Checkout</a></div>` : ''}`;
}

export function ordersPage(ctx, { orders, credit, page = 1, hasNext = false }) {
  const now = clock.now().toISOString();
  return html`
  <div class="page-head"><div><h1>Orders</h1><p>Track deliveries, invoices and payments.</p></div>
    <div class="btn-row">
    ${(() => {
      // One invoice: go straight to it (its own amount and Pay button). Several: the list of open invoices.
      const due = credit.overdue.length ? credit.overdue : credit.dueSoon;
      if (!due.length) return '';
      const href = due.length === 1 ? `/orders/${due[0].id}` : '/account#open-invoices';
      return html`<a class="btn btn-accent" href="${href}">Pay ${credit.overdue.length ? `${inr(credit.overdueAmount)} overdue` : `${inr(credit.dueSoonAmount)} due soon`} ${icon('arrow-right', { size: 16 })}</a>`;
    })()}
    <details class="export-menu"><summary class="btn btn-ghost btn-sm">${icon('download', { size: 16 })} Purchase register (CSV)</summary>
      <form class="export-panel stack" method="get" action="/orders.csv"><div class="field m0"><label for="month">Month</label><input id="month" type="month" name="month"><div class="hint">Leave empty for all months.</div></div><button class="btn btn-primary btn-sm" type="submit">Download CSV</button><button class="btn btn-ghost btn-sm" type="submit" formaction="/invoices/print">Print all invoices of the month</button></form></details>
    </div>
  </div>
  ${
    orders.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
      <thead><tr><th>Order</th><th>Brand</th><th>Placed</th><th>Status</th><th>Payment</th><th class="num">Total</th></tr></thead>
      <tbody>${orders.map(
        (o) => html`<tr class="rowlink">
        <td><a href="/orders/${o.id}"><strong>Order #${o.id}</strong></a></td>
        <td data-label="Brand"><span>${o.brand_name} <small class="muted">· ${o.line_count} item${o.line_count === 1 ? '' : 's'}</small></span></td>
        <td class="nowrap" data-label="Placed">${fmtDate(o.placed_at)}</td>
        <td data-label="Status">${o.kyc_hold && o.status === 'placed' ? html`<span class="badge b-amber">On hold: verification</span>` : statusBadge(o.status)}</td>
        <td data-label="Payment">${o.terms === 'upfront' ? (o.payment_status === 'paid' ? html`<span class="badge b-green">Paid</span>` : o.payment_status === 'unpaid' ? html`<span class="badge b-amber">Awaiting payment</span>` : paymentBadge(o, now)) : paymentBadge(o, now)}</td>
        <td class="num" data-label="Total">${inr(o.total_paise)}</td>
      </tr>`,
      )}</tbody></table></div>`
      : html`<div class="card">${emptyState('📦', 'No orders yet', 'Your orders and invoices will show up here.', html`<a class="btn btn-primary" href="/shop">Discover brands</a>`)}</div>`
  }
  ${page > 1 || hasNext ? html`<nav class="pagination" aria-label="Pages">${page > 1 ? html`<a class="btn btn-ghost btn-sm" href="/orders?page=${page - 1}">${icon('arrow-left', { size: 15 })} Newer</a>` : ''}<span class="btn btn-sm muted">Page ${page}</span>${hasNext ? html`<a class="btn btn-ghost btn-sm" href="/orders?page=${page + 1}">Older ${icon('arrow-right', { size: 15 })}</a>` : ''}</nav>` : ''}`;
}

export function orderDetailPage(ctx, { o, returnEl, issueOpts = { kinds: [] } }) {
  const now = clock.now().toISOString();
  // Same rule as cancelOrder: once an accepted order is this late, the shop may cancel it.
  const shipBy = o.status === 'accepted' ? dispatchBy(o, o.brand.lead_time_days) : null;
  const cancelAfter = shipBy ? endOfIstDay(shipBy, RULES.shopCancelGraceDays).toISOString() : null;
  const lateCancel = Boolean(cancelAfter && now > cancelAfter);
  const actionsCard = () => html`<div class="card stack">
      ${shipBy && now > shipBy ? html`<div class="notice ${lateCancel ? 'bad' : ''} m0" role="status">${icon('clock', { size: 16 })}<strong>${o.brand.name} is late:</strong> dispatch was due by ${fmtDate(shipBy)}. ${lateCancel ? `You can cancel this order now${o.payment_status === 'paid' ? '; your payment will be refunded' : ''}.` : `If it still hasn't shipped after ${fmtDate(cancelAfter)}, you can cancel it here.`}</div>` : ''}
      ${o.status === 'placed' || lateCancel ? html`<form method="post" action="/orders/${o.id}/cancel" data-confirm="${o.status === 'placed' ? 'Cancel this order? The brand has not accepted it yet.' : 'Cancel this order? The brand has not shipped it.'}">${csrf(ctx)}<button class="btn btn-danger btn-block" type="submit">Cancel order</button></form>` : ''}
      ${o.status === 'shipped' ? html`<form method="post" action="/orders/${o.id}/delivered" class="stack">${csrf(ctx)}<button class="btn btn-primary btn-block" type="submit">Received, all good</button><button class="btn btn-ghost btn-block" type="submit" name="problem" value="1">Received, but something's wrong</button></form><small>Damaged, short or wrong items: report within ${RULES.issueWindowHours} hours of receiving. Auto-confirmed ${RULES.autoDeliverDays} days after dispatch.</small>` : ''}
      <form method="post" action="/orders/${o.id}/reorder">${csrf(ctx)}<button class="btn btn-ghost btn-block" type="submit">Reorder these items</button></form>
    </div>`;
  return html`
  <a class="backlink" href="/orders">${icon('arrow-left', { size: 15 })} All orders</a>
  <div class="page-head">
    <div><h1>Order #${o.id}</h1><p>${o.brand.name} · placed ${fmtDateTime(o.placed_at)}</p></div>
    <div class="btn-row">${statusBadge(o.status)} ${o.terms === 'net60' ? paymentBadge(o, now) : o.payment_status === 'paid' ? html`<span class="badge b-green">Paid</span>` : o.payment_status === 'unpaid' ? html`<span class="badge b-amber">Awaiting payment</span>` : paymentBadge(o, now)}</div>
  </div>
  <div class="layout-2">
    <div class="stack">
      ${o.kyc_hold ? html`<div class="notice info">${icon('clock', { size: 16 })}<strong>On hold until your shop is verified</strong> (usually within a working day). The brand receives this order as soon as you're verified; it is cancelled if verification doesn't complete in ${RULES.kycHoldHours} hours.</div>` : ''}
      <div class="card">${timeline(o)}
        ${o.status === 'shipped' ? html`<p class="mt-12 mb-0">Shipped via <strong>${o.courier}</strong> · tracking <span class="mono">${o.tracking}</span></p>` : ''}
      </div>
      <div class="card table-wrap">
        <div class="card-head"><h2 class="h3">Items</h2>${o.invoice_no ? html`<a class="btn btn-ghost btn-sm" href="/invoices/${o.id}">View GST invoice ${o.invoice_no}</a>` : html`<small>Invoice is issued when the brand ships.</small>`}</div>
        <table>
          <thead><tr><th>Product</th><th class="num">Qty</th><th class="num">Rate</th><th class="num hide-sm">GST</th><th class="num">Amount</th></tr></thead>
          <tbody>${o.items.map((i) => html`<tr><td>${i.name}<br><small class="mono">${i.sku} · HSN ${i.hsn}</small></td><td class="num">${i.qty}</td><td class="num">${inr(i.unit_paise)}</td><td class="num hide-sm">${pct(i.gst_rate_bp)}</td><td class="num">${inr(i.taxable_paise)}</td></tr>`)}</tbody>
        </table>
      </div>
      ${o.adjust_note ? html`<div class="notice info">${o.brand.name} could send only part of this order: ${o.adjust_note}. The totals below are updated.</div>` : ''}
      ${o.note ? html`<div class="card"><strong>Your note:</strong> ${o.note}</div>` : ''}
      ${issueSection(ctx, o, issueOpts)}
      ${returnSection(ctx, o, returnEl)}
    </div>
    <aside class="stack sticky">
      ${o.status === 'shipped' ? actionsCard() : ''}
      <div class="card summary">
        <h2 class="h3">Payment</h2>
        ${valueRows(o)}
        ${taxRows(o)}
        ${moneyRow('Order total', o.total_paise, 'total')}
        ${o.ret?.status === 'approved' && o.ret.credited_paise ? moneyRow(html`<a href="/credit-notes/R${o.ret.id}">Credit note CN-R${o.ret.id}</a> (return)`, -o.ret.credited_paise) : ''}
        ${o.issue?.status === 'credited' && o.issue.credited_paise ? moneyRow(html`<a href="/credit-notes/P${o.issue.id}">Credit note CN-P${o.issue.id}</a> (delivery problem)`, -o.issue.credited_paise) : ''}
        ${o.allocated_paise && (o.terms === 'net60' || o.payment_status === 'unpaid') ? moneyRow(o.terms === 'upfront' ? 'Paid so far' : 'Paid', -o.allocated_paise) : ''}
        ${(o.refunds || []).map((f) => moneyRow(f.status === 'sent' ? `Refunded ${fmtDate(f.sent_at)}` : 'Refund on its way', f.amount_paise))}
        <p class="mt-10 mb-0">${paymentLine(o)}</p>
        ${refundNote(o)}
        ${
          o.terms === 'net60' && o.payment_status === 'unpaid' && (o.status === 'shipped' || o.status === 'delivered')
            ? config.simulatePayments
              ? html`<form method="post" action="/orders/${o.id}/pay" data-confirm="Pay ${inr(o.amountDue)} by UPI now?">${csrf(ctx)}<button class="btn btn-accent btn-block mt-10" type="submit">Pay ${inr(o.amountDue)} by UPI</button></form><small>Demo mode: UPI payment is simulated.</small>`
              : payBlock(ctx, o, o.amountDue)
            : o.terms === 'upfront' && o.payment_status === 'unpaid' && o.status === 'placed'
              ? payBlock(ctx, o, o.total_paise - o.credited_paise - o.allocated_paise)
              : o.latePay
                ? latePayBlock(ctx, o)
                : ''
        }
      </div>
      ${o.status === 'shipped' ? '' : actionsCard()}
      <div class="card"><h2 class="h3">Ship to</h2><p class="m0">${o.retailer.shop_name}<br>${o.retailer.address}<br>${o.retailer.city} ${o.retailer.pincode}, ${stateName(o.ship_state_code)}</p></div>
      ${helpCard(`Hi Thokly, I need help with my order #${o.id} from ${o.brand.name}.`)}
    </aside>
  </div>`;
}

/**
 * How to pay, or (once a payment is reported) that it is being checked, with the details still one tap away.
 * Orders placed together in one checkout (several brands) can be paid with one transfer for all of them.
 */
function payBlock(ctx, o, amount) {
  const others = o.siblings || [];
  const all = amount + others.reduce((s, x) => s + x.due, 0);
  const report = paymentClaimBlock(ctx, { action: `/orders/${o.id}/payment-claim`, amount: others.length && !o.claim ? all : amount, claim: o.claim });
  if (o.claim) return html`${report}<details class="mt-10"><summary class="muted">Show payment details again</summary>${payInstructions(o, amount)}</details>`;
  if (!others.length) return html`${payInstructions(o, amount)}${report}`;
  const ids = [o.id, ...others.map((x) => x.id)];
  return html`<div class="notice info mt-10">Placed together with ${others.map((x, i) => html`${i ? ', ' : ''}<a href="/orders/${x.id}">order #${x.id}</a> (${x.brand_name}, ${inr(x.due)})`)}. Pay all ${ids.length} orders in one payment of <strong>${inr(all)}</strong>, then send us its UTR once, here.</div>
    ${payInstructions({ id: ids.join('-') }, all)}
    <details class="mt-10"><summary class="muted">Pay only this order (${inr(amount)})</summary>${payInstructions(o, amount)}</details>
    ${report}
    <small class="muted">Paid only this order? Enter ${inr(amount)} as the amount.</small>`;
}

/** A Pay-now order cancelled before its payment arrived: if the shop paid anyway, it reports it and gets it back. */
function latePayBlock(ctx, o) {
  if (o.claim) return paymentClaimBlock(ctx, { action: `/orders/${o.id}/payment-claim`, amount: o.total_paise, claim: o.claim });
  return html`<details class="mt-10"><summary class="muted">Paid for this order anyway? Get your money back</summary>
    <p class="mt-8 mb-0"><small>Send us the UTR of your payment. Once we find it in our bank, the full amount is refunded to you.</small></p>
    ${paymentClaimBlock(ctx, { action: `/orders/${o.id}/payment-claim`, amount: o.total_paise, claim: null })}</details>`;
}

/** Refunds: "on its way" until ops record the bank transfer, then the reference. */
function refundNote(o) {
  const refunds = o.refunds || [];
  if (!refunds.length) return '';
  const noDetails = refunds.some((f) => f.status !== 'sent') && !o.retailer?.refund_upi && !o.retailer?.refund_account_no;
  if (noDetails) {
    const due = refunds.filter((f) => f.status !== 'sent').reduce((s, f) => s + f.amount_paise, 0);
    return html`<div class="notice mt-10">Add your UPI ID or bank account so we can send your refund of ${inr(due)}. <a href="/account#refund">Add refund details</a></div>`;
  }
  return html`${refunds.map((f) =>
    f.status === 'sent'
      ? html`<p class="mb-0"><small>Refund of ${inr(f.amount_paise)} sent ${fmtDate(f.sent_at)} · ref <span class="mono">${f.reference}</span></small></p>`
      : html`<p class="mb-0"><small>Refund of ${inr(f.amount_paise)} is on its way to your bank account (usually within ${RULES.refundWithinDays} working days).</small></p>`,
  )}`;
}

function paymentLine(o) {
  if (o.claim && o.payment_status === 'unpaid') return `Payment of ${inr(o.claim.amount_paise)} reported on ${fmtDate(`${o.claim.paid_on}T12:00:00+05:30`)}; we're confirming it with our bank.`;
  if (o.terms === 'upfront') {
    if (o.payment_status === 'refunded') return o.refundDue ? `Cancelled. ${inr(o.refundDue)} will be refunded.` : `Refunded ${inr(o.refunded_paise)}.`;
    if (o.payment_status === 'void') return 'Cancelled before payment. Nothing to pay.';
    if (o.payment_status === 'unpaid') {
      const due = o.total_paise - o.credited_paise - o.allocated_paise;
      return o.allocated_paise
        ? `${inr(o.allocated_paise)} received; ${inr(due)} still to pay. The brand gets the order once it is paid in full.`
        : `Awaiting your payment of ${inr(due)}. The brand ships after we confirm it (unpaid orders are cancelled after 48 hours).`;
    }
    return `Paid on ${fmtDate(o.paid_at)}.`;
  }
  if (o.payment_status === 'void') return 'No payment needed.';
  if (o.payment_status === 'paid') return `Paid on ${fmtDate(o.paid_at)}. Thank you!`;
  if (!o.due_at) return `Net 60: the ${RULES.netTermsDays}-day clock starts when the brand ships.`;
  return `${inr(o.amountDue)} due ${fmtDate(o.due_at)} (${relDays(o.due_at)}).`;
}

const ISSUE_LABELS = { damaged: 'Damaged items', short: 'Items missing', wrong: 'Wrong items', not_received: 'Parcel not received' };

function issueSection(ctx, o, opts) {
  if (o.issue) {
    const items = JSON.parse(o.issue.items_json);
    const label = { open: 'Under review', credited: 'Credit note issued', reshipped: o.issue.reship_tracking ? 'Replacement sent' : 'Brand is reshipping', rejected: 'Not accepted' }[o.issue.status];
    return html`<div class="card"><div class="card-head"><h2 class="h3">Problem reported</h2><span class="badge ${o.issue.status === 'open' ? 'b-amber' : o.issue.status === 'rejected' ? 'b-red' : 'b-green'}">${label}</span></div>
      <p class="m0">${ISSUE_LABELS[o.issue.kind]}: ${items.map((i) => `${i.qty} × ${i.name}`).join(', ')} · ${inr(o.issue.amount_paise)} claimed${o.issue.status === 'credited' && o.issue.credited_paise !== null && o.issue.credited_paise !== undefined ? html` · <strong>${inr(o.issue.credited_paise)} credited</strong>` : ''}</p>
      ${o.issue.reship_tracking ? html`<p class="m0">Replacement: ${o.issue.reship_courier} · tracking <span class="mono">${o.issue.reship_tracking}</span></p>` : ''}
      <p class="muted m0">“${o.issue.note}”${o.issue.admin_note ? html`<br>Thokly: ${o.issue.admin_note}` : ''}</p>${issuePhotos(o.issue)}</div>`;
  }
  if (!opts.kinds.length) return '';
  const notReceived = opts.kinds.includes('not_received');
  const p = posted(ctx, `/orders/${o.id}/problem`);
  return html`<details class="card" id="problem" ${p ? html`open` : ''}><summary><strong>Report a problem</strong> ${opts.until ? html`<small>(until ${fmtDateTime(opts.until)})</small>` : ''}</summary>
    <form method="post" action="/orders/${o.id}/problem" class="mt-12" enctype="multipart/form-data">
      ${csrf(ctx)}
      <div class="field"><label for="kind">What went wrong?</label><select id="kind" name="kind" required>
        ${opts.kinds.map((k) => html`<option value="${k}" ${pv(p, 'kind') === k ? html`selected` : ''}>${ISSUE_LABELS[k]}</option>`)}
      </select></div>
      ${
        notReceived
          ? html`<p class="muted">We'll check with the courier and the brand. If the parcel is lost, you won't pay for it.</p>`
          : html`<table><thead><tr><th>Item</th><th class="num">Received</th><th class="num">Affected qty</th></tr></thead>
        <tbody>${o.items.map((i) => html`<tr><td>${i.name}</td><td class="num">${i.qty}</td><td class="num"><input type="number" name="qty_${i.id}" min="0" max="${i.qty}" value="${pv(p, `qty_${i.id}`, '0')}" class="w-90" aria-label="Affected quantity for ${i.name}"></td></tr>`)}</tbody></table>`
      }
      <div class="field mt-10"><label for="problem-note">Details</label><textarea id="problem-note" name="note" required minlength="5" maxlength="500" rows="3" placeholder="e.g. 2 planters arrived cracked; the outer box was dented">${pv(p, 'note')}</textarea></div>
      ${notReceived ? '' : html`<div class="field"><label for="problem-photos">Photos <span class="muted">(up to 3: the damage, the label, the box · JPG/PNG, up to 4 MB each)</span></label><input id="problem-photos" name="photos" type="file" accept="image/jpeg,image/png,image/webp" multiple data-shrink-photos>${p ? html`<div class="hint">Please attach your photos again: they are not kept after an error.</div>` : ''}</div>`}
      <p class="hint">Keep the packaging until we have decided.</p>
      <button class="btn btn-primary" type="submit">Report problem</button>
    </form></details>`;
}

function returnSection(ctx, o, el) {
  if (o.ret) {
    const items = JSON.parse(o.ret.items_json);
    const label = o.ret.status === 'approved' ? 'Credit note issued' : o.ret.status === 'rejected' ? 'Not approved' : o.ret.pickup_awb ? 'Pickup booked' : 'Requested';
    const step = o.ret.status !== 'requested' ? '' : o.ret.pickup_awb ? html`<p class="m0">Pickup: ${o.ret.pickup_courier} · AWB <span class="mono">${o.ret.pickup_awb}</span>. The credit note is issued when the items reach the brand.</p>` : html`<p class="m0">We book a pickup within 2 working days.</p>`;
    const credited = o.ret.status === 'approved' && o.ret.credited_paise !== null && o.ret.credited_paise !== undefined ? html` · <strong>${inr(o.ret.credited_paise)} credited</strong> (<a href="/credit-notes/R${o.ret.id}">CN-R${o.ret.id}</a>)${o.ret.credited_paise !== o.ret.amount_paise ? ` of ${inr(o.ret.amount_paise)} requested` : ''}` : '';
    return html`<div class="card"><div class="card-head"><h2 class="h3">Return request</h2><span class="badge ${o.ret.status === 'approved' ? 'b-green' : o.ret.status === 'rejected' ? 'b-red' : 'b-amber'}">${label}</span></div>
      <p>${items.map((i) => `${i.qty} × ${i.name}`).join(', ')} · ${inr(o.ret.amount_paise)}${credited}</p>${step}
      <p class="muted m0">Reason: ${o.ret.reason}${o.ret.admin_note ? html`<br>Thokly: ${o.ret.admin_note}` : ''}</p></div>`;
  }
  if (!o.is_first_order) return '';
  if (!el.ok) return o.status === 'delivered' ? html`<div class="card muted">${el.why}</div>` : '';
  const p = posted(ctx, `/orders/${o.id}/return`);
  return html`<details class="card" ${p ? html`open` : ''}><summary><strong>Return unsold items for free</strong> <small>(until ${fmtDate(el.deadline)})</small></summary>
    <p class="muted mt-12">Free returns cover unopened, resaleable items (food and cosmetics must be sealed). <strong>One return per order</strong>: include everything you want to send back. We arrange the pickup.</p>
    <form method="post" action="/orders/${o.id}/return" class="mt-12">
      ${csrf(ctx)}
      <table><thead><tr><th>Item</th><th class="num">Ordered</th><th class="num">Return qty</th></tr></thead>
      <tbody>${o.items.map((i) => html`<tr><td>${i.name}</td><td class="num">${i.qty}</td><td class="num"><input type="number" name="qty_${i.id}" min="0" max="${i.qty}" value="${pv(p, `qty_${i.id}`, '0')}" class="w-90" aria-label="Return quantity for ${i.name}"></td></tr>`)}</tbody></table>
      <div class="field mt-10"><label for="reason">Why are you returning these?</label><input id="reason" name="reason" required maxlength="500" placeholder="e.g. Didn't sell in my store" value="${pv(p, 'reason')}"></div>
      <button class="btn btn-ghost" type="submit">Request free return</button>
    </form></details>`;
}

export function accountPage(ctx, { retailer: r, credit, user }) {
  const prof = posted(ctx, '/account/profile');
  const ref = posted(ctx, '/account/refund-account');
  return html`
  <div class="page-head"><div><h1>${config.net60 ? 'Credit & account' : 'Account'}</h1><p>${r.shop_name} · ${r.city}</p></div>${kycBadge(r.kyc_status)}</div>
  <div class="layout-2">
    <div class="stack">
      <div class="card">
        ${
          !config.net60
            ? html`<h2 class="h3">Net 60 credit</h2><p class="muted m0">Coming soon. For now every order is paid by UPI or bank transfer, and the brand ships once we confirm the payment.</p>`
            : r.kyc_status === 'approved'
            ? creditMeter(credit)
            : r.kyc_status === 'pending'
              ? html`<div class="notice info">Your shop is being verified. Meanwhile: <strong>provisional Net 60 up to ${inr(credit.limit)}</strong>. Those orders are held and go to the brands once you're verified; Pay-now orders go out straight away.</div>`
              : html`<div class="notice bad">We couldn't verify your shop, so ordering is disabled. <a href="${supportLink(`Hi Thokly, please help me update my shop details (${r.shop_name}).`)}" target="_blank" rel="noopener noreferrer">Message Thokly support on WhatsApp</a> to fix your details.</div>`
        }
        ${config.net60 && r.kyc_status === 'approved' ? html`<p class="muted mt-10 mb-0">Qualifying on-time payments raise your limit by ${pct(RULES.creditBumpBp)}: at least ${inr(RULES.creditBumpMinPaise)} and ${pct(RULES.creditBumpMinShareBp)} of your limit, nothing overdue, at most once every ${RULES.creditBumpCooldownDays} days (up to ${inr(RULES.creditMaxPaise)}).</p>` : ''}
      </div>
      ${(() => {
        const issued = credit.open.filter((o) => o.due_at).reduce((s, o) => s + o.due, 0);
        if (!issued) return '';
        return html`<div class="card"><div class="card-head"><h2 class="h3">${credit.overdue.length ? 'Pay what is overdue' : 'Pay your Net 60 invoices'}</h2><a href="/account/statement">Statement of account ${icon('arrow-right', { size: 14 })}</a></div>
          <p class="m0">Issued invoices: <strong>${inr(issued)}</strong>${credit.overdue.length ? html` · <span class="late">${inr(credit.overdueAmount)} overdue</span>` : credit.open.find((o) => o.due_at) ? html` · next due ${fmtDate(credit.open.find((o) => o.due_at).due_at)}` : ''}. Payments are applied to the oldest invoice first; part payments are welcome.</p>
          ${
            config.simulatePayments
              ? html`<form method="post" action="/account/pay-all" class="mt-12" data-confirm="Pay ${inr(issued)} by UPI now?">${csrf(ctx)}<input type="hidden" name="amount" value="${issued}"><button class="btn btn-accent" type="submit">Pay all due · ${inr(issued)}</button></form><small class="muted">Demo mode: payment is simulated.</small>`
              : (() => {
                  const pending = (credit.claims || []).find((c) => !c.order_id);
                  const left = Math.max(0, issued - (pending ? pending.amount_paise : 0));
                  const report = paymentClaimBlock(ctx, { action: '/account/payment-claim', amount: issued, claim: pending });
                  return pending
                    ? html`${report}${left ? html`<details class="mt-10"><summary class="muted">Pay the remaining ${inr(left)}</summary>${payInstructions({ id: `S${r.id}` }, left)}</details>` : ''}`
                    : html`${payInstructions({ id: `S${r.id}` }, issued)}${report}`;
                })()
          }</div>`;
      })()}
      ${!config.net60 && !credit.open.length ? '' : html`<div class="card table-wrap" id="open-invoices">
        <div class="card-head"><h2 class="h3">Open Net 60 invoices</h2><small>${inr(credit.outstanding)} outstanding</small></div>
        ${
          credit.open.length
            ? html`<table class="stack-sm"><thead><tr><th>Order</th><th>Brand</th><th>Due</th><th class="num">Amount</th><th><span class="sr-only">Pay</span></th></tr></thead><tbody>
          ${credit.open.map(
            (o) => html`<tr class="rowlink"><td><a href="/orders/${o.id}"><strong>Order #${o.id}</strong></a></td><td data-label="Brand">${o.brand_name}</td>
            <td data-label="Due"><span>${o.due_at ? html`${fmtDate(o.due_at)} <small class="${o.due_at < clock.now().toISOString() ? 'badge b-red' : 'muted'}">${relDays(o.due_at)}</small>` : html`<small class="muted">after dispatch</small>`}</span></td>
            <td class="num" data-label="Amount">${inr(o.due)}</td>
            <td class="right">${o.due_at ? (config.simulatePayments ? html`<form method="post" action="/orders/${o.id}/pay" data-confirm="Pay ${inr(o.due)} by UPI now?">${csrf(ctx)}<button class="btn btn-accent btn-sm" type="submit">Pay</button></form>` : html`<a class="btn btn-ghost btn-sm" href="/orders/${o.id}">How to pay</a>`) : ''}</td></tr>`,
          )}</tbody></table>`
            : emptyState('🎉', 'Nothing due', 'You have no open Net 60 invoices.')
        }
      </div>`}
    </div>
    <aside class="card">
      <h2 class="h3">Shop details</h2>
      <dl class="dl">
        <dt>Owner</dt><dd>${user.name}</dd>
        <dt>Email</dt><dd>${user.email}</dd>
        <dt>Mobile</dt><dd>${user.phone}</dd>
        <dt>Type</dt><dd>${r.shop_type}</dd>
        <dt>${r.gstin ? 'GSTIN' : 'Udyam'}</dt><dd class="mono">${r.gstin || r.udyam}</dd>
        <dt>State</dt><dd>${stateName(r.state_code)}</dd>
        <dt>Address</dt><dd>${r.address}, ${r.city} ${r.pincode}</dd>
      </dl>
      <details class="mt-10" ${prof ? html`open` : ''}><summary class="muted">Edit owner name or address</summary>
        <form method="post" action="/account/profile" class="mt-10">${csrf(ctx)}
          <div class="field"><label for="owner_name">Owner name</label><input id="owner_name" name="owner_name" required maxlength="80" value="${pv(prof, 'owner_name', user.name)}"></div>
          <div class="field"><label for="address">Shop address</label><input id="address" name="address" required maxlength="300" value="${pv(prof, 'address', r.address)}"></div>
          <div class="grid-2"><div class="field"><label for="city">City</label><input id="city" name="city" required maxlength="60" value="${pv(prof, 'city', r.city)}"></div>
          <div class="field"><label for="pincode">PIN code</label><input id="pincode" name="pincode" required inputmode="numeric" maxlength="7" value="${pv(prof, 'pincode', r.pincode)}"></div></div>
          <p class="hint">New orders are delivered to this address; invoices already issued keep the old one. State: ${stateName(r.state_code)} (set by your ${r.gstin ? 'GSTIN' : 'registration'}).</p>
          <button class="btn btn-primary btn-sm" type="submit">Save</button>
        </form></details>
      <p class="muted mt-12">To change your mobile, email or GSTIN, message Thokly support on WhatsApp (these identify your account).</p>
      <h2 class="h3 mt-18" id="refund">Where we send refunds</h2>
      ${r.refund_upi || r.refund_account_no ? html`<p class="m0">${r.refund_upi ? html`UPI <span class="mono">${r.refund_upi}</span>` : ''}${r.refund_upi && r.refund_account_no ? html`<br>` : ''}${r.refund_account_no ? html`${r.refund_account_name} · A/c <span class="mono">••••${r.refund_account_no.slice(-4)}</span> · ${r.refund_ifsc}` : ''}</p>` : html`<p class="muted m0">Add a UPI ID or bank account so refunds (returns, overpayments, cancelled Pay-now orders) reach you quickly.</p>`}
      <details class="mt-10" ${(r.refund_upi || r.refund_account_no) && !ref ? '' : html`open`}><summary class="muted">${r.refund_upi || r.refund_account_no ? 'Change' : 'Add refund details'}</summary>
        <form method="post" action="/account/refund-account" class="mt-10">${csrf(ctx)}
          <div class="field"><label for="refund_upi">UPI ID</label><input id="refund_upi" name="refund_upi" maxlength="80" autocomplete="off" placeholder="shopname@okhdfcbank" value="${pv(ref, 'refund_upi', r.refund_upi || '')}"></div>
          <p class="or">or a bank account</p>
          <div class="field"><label for="refund_account_name">Account holder</label><input id="refund_account_name" name="refund_account_name" maxlength="100" autocomplete="off" value="${pv(ref, 'refund_account_name', r.refund_account_name || '')}"></div>
          <div class="grid-2"><div class="field"><label for="refund_account_no">Account number</label><input id="refund_account_no" name="refund_account_no" inputmode="numeric" maxlength="18" autocomplete="off" value="${pv(ref, 'refund_account_no')}" placeholder="${r.refund_account_no ? `••••${r.refund_account_no.slice(-4)} (leave blank to keep)` : ''}"></div>
          <div class="field"><label for="refund_account_confirm">Re-enter account number</label><input id="refund_account_confirm" name="refund_account_confirm" inputmode="numeric" maxlength="18" autocomplete="off"></div></div>
          <div class="field"><label for="refund_ifsc">IFSC</label><input id="refund_ifsc" name="refund_ifsc" maxlength="11" autocapitalize="characters" autocomplete="off" value="${pv(ref, 'refund_ifsc', r.refund_ifsc || '')}"></div>
          ${r.refund_account_no ? html`<div class="field"><label class="check"><input type="checkbox" name="remove_bank" value="1"> Remove the saved bank account</label></div>` : ''}
          <button class="btn btn-primary btn-sm" type="submit">Save refund details</button>
        </form></details>
    </aside>
  </div>`;
}

function joinCta(invited, brandName) {
  return html`<div class="notice info"><strong>${invited ? `${brandName} invited you to Thokly.` : 'Wholesale prices are for verified shops.'}</strong>
    ${config.net60 ? 'Join free to see wholesale prices and your margin, order with low minimums, and pay in 60 days.' : 'Join free to see wholesale prices and your margin, order with low minimums and return your first order with a brand free.'}
    <div class="btn-row mt-8"><a class="btn btn-primary btn-sm" href="/signup/retailer">Join free as a shop</a><a class="btn btn-ghost btn-sm" href="/login">Log in</a></div></div>`;
}

export function brandPublicPage(ctx, { brand: b, products, pager, invited }) {
  return html`
  ${joinCta(invited, b.name)}
  <section class="brand-hero">
    ${monogram(b.name)}
    <div>
      <h1>${b.name}</h1>
      <p class="muted m0 mb-6">${b.tagline}</p>
      <div class="facts">
        <span>${icon('map-pin', { size: 16 })}<strong>${b.city}, ${stateName(b.state_code)}</strong></span>
        <span>Minimum <strong>${inr(b.min_order_paise)}</strong></span>
        <span>Dispatch in <strong>${b.lead_time_days} day${b.lead_time_days === 1 ? '' : 's'}</strong></span>
        <span>${icon('truck', { size: 16 })}<strong>${shippingPolicy(b.shipping_fee_paise, b.free_shipping_above_paise)}</strong></span>
      </div>
    </div>
  </section>
  ${b.story ? html`<div class="card mb-18"><h2>Our story</h2><p class="prewrap m0">${b.story}</p></div>` : ''}
  <h2>${pager.total} product${pager.total === 1 ? '' : 's'}</h2>
  ${products.length ? html`<div class="products">${products.map((p) => productCard(p, { showBrand: false, publicView: true }))}</div>` : emptyState('📦', 'No products yet', 'This brand is adding its catalogue.')}
  ${pagination(`/brands/${b.slug}`, '', pager.page, pager.pages)}`;
}

export function productPublicPage(ctx, { p }) {
  return html`
  <a class="backlink" href="/brands/${p.brand_slug}">${icon('arrow-left', { size: 15 })} ${p.brand_name}</a>
  <div class="pdp">
    <div class="art">${productVisual(p, { size: 'pdp' })}</div>
    <div>
      <a class="muted" href="/brands/${p.brand_slug}">${p.brand_name}</a>
      <h1>${p.name}</h1>
      <div class="pricebox">
        <div class="row"><span>MRP</span><strong>${inr(p.mrp_paise)}</strong></div>
        <div class="row"><span>Sold in packs of</span><span>${p.case_pack}</span></div>
        <div class="row"><span>Brand minimum order</span><span>${inr(p.min_order_paise)}</span></div>
      </div>
      ${joinCta(false, p.brand_name)}
      ${p.description ? html`<h2>About this product</h2><p class="prewrap">${p.description}</p>` : ''}
    </div>
  </div>`;
}

/** One statement table (Net 60, or Pay now), with its closing line. */
function statementTable(st, { payNow = false } = {}) {
  const end = st.closing ?? st.balance;
  const closing = st.to
    ? `Balance on ${fmtDate(`${st.to}T12:00:00+05:30`)}`
    : payNow
      ? end < 0
        ? 'Paid in advance for orders not shipped yet'
        : 'Balance'
      : end < 0
        ? 'In your favour (refund on its way)'
        : 'Balance';
  return html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Date</th><th>Details</th><th>Reference</th><th class="num">Debit</th><th class="num">Credit</th><th class="num">Balance</th></tr></thead>
    <tbody>${st.rows.map(
      (r) => html`<tr><td data-label="Date" class="nowrap">${fmtDate(r.date)}</td><td data-label="Details">${r.orderId ? html`<a href="/orders/${r.orderId}">${r.text}</a>` : r.text}</td><td data-label="Reference" class="mono">${/^CN-[RP]\d+$/.test(r.ref) ? html`<a href="/credit-notes/${r.ref.slice(3)}">${r.ref}</a>` : r.ref}</td>
      <td data-label="Debit" class="num">${r.debit ? inr(r.debit) : ''}</td><td data-label="Credit" class="num">${r.credit ? inr(r.credit) : ''}</td><td data-label="Balance" class="num"><strong>${inr(r.balance)}</strong></td></tr>`,
    )}</tbody>
    <tfoot><tr><td colspan="5">${closing}</td><td class="num">${inr(Math.abs(end))}${end < 0 && !payNow ? ' in your favour' : ''}</td></tr></tfoot></table></div>`;
}

export function statementPage(ctx, { st, pn = { rows: [] }, retailer }) {
  const range = `${st.from ? `&from=${st.from}` : ''}${st.to ? `&to=${st.to}` : ''}`;
  const showNet60 = st.rows.length > 0 || (config.net60 && !pn.rows.length);
  return html`
  <a class="backlink" href="/account">${icon('arrow-left', { size: 15 })} ${config.net60 ? 'Credit &amp; account' : 'Account'}</a>
  <div class="page-head"><div><h1>Statement of account</h1><p>${retailer.shop_name} · invoices, payments, credit notes and refunds</p></div>
    <div class="btn-row">${showNet60 ? html`<a class="btn btn-ghost btn-sm" href="/account/statement?format=csv${range}">${icon('download', { size: 16 })} ${pn.rows.length ? 'Net 60 CSV' : 'Download CSV'}</a>` : ''}${pn.rows.length ? html`<a class="btn btn-ghost btn-sm" href="/account/statement?format=csv&part=paynow${range}">${icon('download', { size: 16 })} ${showNet60 ? 'Pay-now CSV' : 'Download CSV'}</a>` : ''}</div></div>
  <form class="btn-row mb-18" method="get" action="/account/statement"><div class="field m0"><label for="from">From</label><input id="from" type="date" name="from" value="${st.from || ''}"></div><div class="field m0"><label for="to">To</label><input id="to" type="date" name="to" value="${st.to || ''}"></div><button class="btn btn-ghost btn-sm" type="submit">Show</button>${st.from || st.to ? html`<a class="btn btn-ghost btn-sm" href="/account/statement">All dates</a>` : ''}</form>
  ${
    showNet60
      ? html`<h2 class="h3">Net 60</h2>
    ${st.from ? html`<p class="m0 mb-10">Opening balance on ${fmtDate(`${st.from}T00:00:00+05:30`)}: <strong>${inr(st.opening)}</strong></p>` : ''}
    ${st.rows.length ? statementTable(st) : html`<div class="card">${emptyState('📒', 'Nothing yet', 'Your Net 60 invoices and payments will appear here.')}</div>`}`
      : ''
  }
  ${
    pn.rows.length
      ? html`<h2 class="h3 mt-18">Pay now</h2>
    <p class="m0 mb-10"><small class="muted">Money you paid in advance, the GST invoice issued when each order ships, and any credit notes and refunds.${pn.from ? html` Opening balance on ${fmtDate(`${pn.from}T00:00:00+05:30`)}: <strong>${inr(pn.opening)}</strong>.` : ''}</small></p>
    ${statementTable(pn, { payNow: true })}`
      : showNet60
        ? ''
        : html`<div class="card">${emptyState('📒', 'Nothing yet', 'Your invoices, payments, credit notes and refunds will appear here.')}</div>`
  }`;
}

export function pickPage(ctx, { pick: k, products }) {
  return html`
  ${ctx.user?.role === 'admin' ? html`<a class="backlink" href="/admin/picks">${icon('arrow-left', { size: 15 })} Discover picks</a>` : ctx.user?.role === 'brand' ? html`<a class="backlink" href="/brand">${icon('arrow-left', { size: 15 })} Dashboard</a>` : html`<a class="backlink" href="/shop">${icon('arrow-left', { size: 15 })} Discover</a>`}
  <div class="page-head"><div><h1>${k.title}</h1><p>${k.description}</p></div>${k.arrive_by ? html`<span class="badge b-accent">Order early: in store by ${fmtDate(k.arrive_by)}</span>` : ''}</div>
  ${products.length ? html`<div class="products">${products.map((p) => productCard(p))}</div>` : html`<div class="card">${emptyState('🎁', 'Coming soon', 'Products for this pick are being added.')}</div>`}`;
}

/** Thumbnails of a problem report's photos (served only to the shop, the brand and ops). */
export function issuePhotos(issue) {
  const names = JSON.parse(issue.photos_json || '[]');
  if (!names.length) return '';
  return html`<div class="issue-photos">${names.map((_, n) => html`<a href="/issue-photos/${issue.id}/${n}" target="_blank" rel="noopener"><img src="/issue-photos/${issue.id}/${n}" alt="Photo ${n + 1} of the problem" loading="lazy"></a>`)}</div>`;
}
