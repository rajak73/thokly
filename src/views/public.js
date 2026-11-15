import { html } from '../lib/html.js';
import { STATE_OPTIONS } from '../lib/gstin.js';
import { inr, pct } from '../lib/money.js';
import { icon } from './icons.js';
import { CATEGORIES, SHOP_TYPES, RULES, PAYOUT_PROMISE, config } from '../config.js';
import { csrf, brandCard, supportLink } from './components.js';

const v = (values, k) => (values && values[k] !== undefined ? values[k] : '');
const sel = (a, b) => (String(a) === String(b) ? html`selected` : '');

export function landing(ctx, { brands, demo }) {
  // With THOKLY_NET60=off the site sells Pay now only, so no page may promise credit.
  const credit = config.net60;
  return html`
  <section class="landing-hero">
    <div>
      <span class="eyebrow">${icon('store', { size: 15 })} Wholesale for independent shops across India</span>
      <h1>Stock new Indian brands. <em>${credit ? 'Pay in 60 days.' : 'Low minimums.'}</em></h1>
      <p class="lede">Thokly is the wholesale marketplace for gift shops, boutiques, cafés and concept stores. Low minimums, free returns on your first order with every brand, and one place for GST invoices and dues.</p>
      <div class="btn-row">
        <a class="btn btn-primary btn-lg" href="/signup/retailer">I run a shop: join free ${icon('arrow-right', { size: 17 })}</a>
        <a class="btn btn-ghost btn-lg" href="/signup/brand">I'm a brand: start selling</a>
      </div>
      <p class="reassure"><span>${icon('check', { size: 15 })} Free to join</span><span>${icon('check', { size: 15 })} No subscription</span><span>${icon('check', { size: 15 })} Verified in about a day</span></p>
    </div>
    <div class="hero-card">
      <h2 class="h3">Why shops order on Thokly</h2>
      <ul class="ticks">
        ${credit ? html`<li><span><strong>Net 60 terms.</strong> Sell first, pay ${RULES.netTermsDays} days after the order ships.</span></li>` : html`<li><span><strong>Pay by UPI.</strong> One checkout across brands; scan, pay and the brands ship.</span></li>`}
        <li><span><strong>Low minimums.</strong> Most brands start at ₹2,000–₹7,500, never above ${inr(RULES.brandMinOrderCapPaise)}.</span></li>
        <li><span><strong>Free returns</strong> on your first order with any brand: ${credit ? `until the Net 60 due date, or ${RULES.returnWindowDays} days after delivery on Pay now` : `up to ${RULES.returnWindowDays} days after delivery`}.</span></li>
        <li><span><strong>Margin shown upfront.</strong> MRP, landed cost incl. GST and your margin on every product.</span></li>
      </ul>
      ${
        demo
          ? html`<div class="notice info demo-logins"><strong>Demo logins</strong> (password <code>thokly123</code>):<br>
          Shop: <code>shop@thokly.in</code> · Brand: <code>brand@thokly.in</code> · Admin: <code>admin@thokly.in</code></div>`
          : ''
      }
    </div>
  </section>

  <div class="trust" aria-label="Why Thokly">
    <div><span class="t-icon">${icon('file-text', { size: 19 })}</span><div><strong>Proper GST invoices</strong><span>Every brand issues a tax invoice; registers export for your CA.</span></div></div>
    <div><span class="t-icon">${icon('shield', { size: 19 })}</span><div><strong>Verified on both sides</strong><span>GSTIN or Udyam checks for every shop and brand.</span></div></div>
    <div><span class="t-icon">${icon('wallet', { size: 19 })}</span><div><strong>Brands paid in 7 days</strong><span>Payouts ${PAYOUT_PROMISE}${config.net60 ? ', even when the shop is on Net 60' : ''}.</span></div></div>
    <div><span class="t-icon">${icon('returns', { size: 19 })}</span><div><strong>Free first-order returns</strong><span>Try a new brand without the risk of dead stock.</span></div></div>
  </div>

  <div class="section-head" id="how"><div><h2>How it works</h2><p>From sign-up to your first delivery in under a week.</p></div></div>
  <div class="steps">
    <div class="step"><div class="n">1</div><strong>Sign up with GSTIN or Udyam</strong><p class="muted">Verification in about a day. Browse right away.</p></div>
    <div class="step"><div class="n">2</div><strong>Discover brands</strong><p class="muted">Filter by category, margin, minimum order and state.</p></div>
    ${
      credit
        ? html`<div class="step"><div class="n">3</div><strong>Order on Net 60</strong><p class="muted">One checkout across brands. Each brand ships directly.</p></div>
    <div class="step"><div class="n">4</div><strong>Sell, then pay</strong><p class="muted">Pay by UPI or NEFT within ${RULES.netTermsDays} days. Pay on time and your limit grows.</p></div>`
        : html`<div class="step"><div class="n">3</div><strong>Order and pay by UPI</strong><p class="muted">One checkout across brands; we confirm your payment within hours.</p></div>
    <div class="step"><div class="n">4</div><strong>Brands ship to you</strong><p class="muted">Each brand ships directly. Not happy with a first order? Return it free.</p></div>`
    }
  </div>

  <div class="two-sides" id="brands">
    <div class="side">
      <div class="tag">For shops</div>
      <h2>${credit ? 'New stock, on credit, without risk' : 'New stock, without the risk'}</h2>
      <ul class="ticks">
        <li>Discover curated small brands in one place, not trade fairs and DMs</li>
        ${credit ? html`<li>Start with ₹10,000–₹25,000 of Net 60 credit; it grows as you pay on time (qualifying payments, at most once a month)</li>` : html`<li>Low minimums and free returns on every first order with a brand</li>`}
        <li>Brand GST invoices with CGST/SGST or IGST, ready for your CA</li>
        <li>Reorder bestsellers in one tap</li>
      </ul>
      <a class="btn btn-primary" href="/signup/retailer">Join as a shop</a>
    </div>
    <div class="side">
      <div class="tag">For brands</div>
      <h2>Reach independent shops, without a sales team</h2>
      <ul class="ticks">
        <li>Thokly pays you ${PAYOUT_PROMISE}, whether or not the shop has paid yet</li>
        <li><strong>0% commission</strong> on Pay-now orders from shops you bring${credit ? ` (${RULES.directNet60CommissionBp / 100}% if they use Net 60 credit)` : ''}; ${RULES.commissionBp / 100}% on new shops we bring</li>
        <li>No listing fee. Set your own minimum and dispatch time</li>
        <li>See which products sell in which city</li>
      </ul>
      <a class="btn btn-accent" href="/signup/brand">Start selling</a>
    </div>
  </div>

  ${
    brands.length
      ? html`<div class="section-head"><div><h2>Brands on Thokly</h2><p>Small Indian makers, verified and ready to ship.</p></div></div><div class="brandgrid">${brands.slice(0, 6).map(brandCard)}</div>`
      : ''
  }

  <div class="section-head"><div><h2>Transparent money</h2><p>Every rupee on an order, shown upfront to both sides.</p></div></div>
  <div class="card example-card">
    <p class="muted">Example: a Pune shop orders 20 block-print cushion covers from a Jaipur brand at ₹350 each (GST 5%, MRP ₹799).</p>
    <table class="example">
      <tr><td>Taxable value (20 × ₹350)</td><td>₹7,000</td></tr>
      <tr><td>IGST 5% (inter-state)</td><td>₹350</td></tr>
      <tr><td><strong>${credit ? 'Shop pays within 60 days of dispatch' : 'Shop pays at checkout (UPI)'}</strong></td><td><strong>₹7,350</strong></td></tr>
      <tr><td>Thokly commission 15% + 18% GST</td><td>− ₹1,239</td></tr>
      <tr><td>TCS 0.5% + TDS 0.1% (credited to the brand's tax account)</td><td>− ₹42</td></tr>
      <tr><td><strong>Brand receives ${PAYOUT_PROMISE}</strong></td><td><strong>₹6,069</strong></td></tr>
      <tr><td>Shop's margin at MRP</td><td><strong class="margin-big">54%</strong></td></tr>
    </table>
  </div>

  <section class="cta-band">
    <div><h2>Ready to stock something new?</h2><p>Join free in two minutes. Browse right away${credit ? '; Net 60 opens once your shop is verified' : ' and order as soon as your shop is verified'}.</p></div>
    <div class="btn-row"><a class="btn btn-primary btn-lg" href="/signup/retailer">Join as a shop</a><a class="btn btn-ghost btn-lg" href="/signup/brand">Sell on Thokly</a></div>
  </section>`;
}

export function loginPage(ctx, { error = '', email = '', next = '' } = {}) {
  return html`<div class="auth narrow">
    <div class="card">
      <h1>Welcome back</h1>
      <p class="sub">Log in to order, track payments and manage payouts.</p>
      ${error ? html`<div class="flash flash-error">${error}</div>` : ''}
      <form method="post" action="/login">
        ${csrf(ctx)}
        <input type="hidden" name="next" value="${next}">
        <div class="field"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required value="${email}"></div>
        <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required data-toggle></div>
        <button class="btn btn-primary btn-block" type="submit">Log in</button>
        <p class="center mt-12 mb-0"><a href="/forgot">Forgot password?</a></p>
      </form>
      <p class="muted center"><br>New here? <a href="/signup/retailer">Join as a shop</a> · <a href="/signup/brand">Sell as a brand</a></p>
    </div>
  </div>`;
}

function stateSelect(name, value, { required = true } = {}) {
  return html`<select id="${name}" name="${name}" ${required ? html`required` : ''}>
    <option value="">Select state</option>
    ${STATE_OPTIONS.map((s) => html`<option value="${s.code}" ${sel(s.code, value)}>${s.name}</option>`)}
  </select>`;
}

function userFields(values) {
  return html`<fieldset><legend>You</legend>
    <div class="grid-2">
      <div class="field"><label for="name">Your name</label><input id="name" name="name" required maxlength="100" autocomplete="name" value="${v(values, 'name')}"></div>
      <div class="field"><label for="phone">Mobile</label><div class="input-group"><span class="prefix">+91</span><input id="phone" name="phone" type="tel" required inputmode="tel" autocomplete="tel-national" maxlength="16" placeholder="98XXXXXXXX" value="${v(values, 'phone')}"></div></div>
    </div>
    <div class="grid-2">
      <div class="field"><label for="email">Email</label><input id="email" name="email" type="email" required autocomplete="email" value="${v(values, 'email')}"></div>
      <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" required minlength="8" autocomplete="new-password" data-toggle><div class="hint">At least 8 characters.</div></div>
    </div>
    <div class="field"><label class="check"><input type="checkbox" name="wa_opt_in" value="1" ${values && (values.wa_opt_in === '1' || values.wa_opt_in === 'on') ? html`checked` : ''}> Send me order, payment and payout updates on WhatsApp</label><div class="hint">Optional. You can turn this off any time. See our <a href="/legal/privacy">privacy notice</a>.</div></div>
  </fieldset>`;
}

export function signupRetailerPage(ctx, { values = {}, error = '', referralBrand = null } = {}) {
  return html`<div class="auth">
    <div class="card">
      <h1>Join Thokly as a shop</h1>
      <p class="muted">Free forever. Browse right away${config.net60 ? '; provisional Net 60 while we verify your shop' : '; we verify your shop'} (usually within a working day).</p>
      ${referralBrand ? html`<div class="notice info">You were invited by <strong>${referralBrand.name}</strong>. Your orders with them are Thokly Direct.</div>` : ''}
      ${error ? html`<div class="flash flash-error">${error}</div>` : ''}
      <form method="post" action="/signup/retailer">
        ${csrf(ctx)}
        ${userFields(values)}
        <fieldset><legend>Your shop</legend>
          <div class="grid-2">
            <div class="field"><label for="shop_name">Shop name</label><input id="shop_name" name="shop_name" required maxlength="120" autocomplete="organization" value="${v(values, 'shop_name')}"></div>
            <div class="field"><label for="shop_type">Shop type</label><select id="shop_type" name="shop_type" required><option value="">Select</option>${SHOP_TYPES.map((t) => html`<option ${sel(t, v(values, 'shop_type'))}>${t}</option>`)}</select></div>
          </div>
          <div class="field"><label for="address">Shop address</label><input id="address" name="address" required maxlength="300" autocomplete="street-address" value="${v(values, 'address')}"></div>
          <div class="grid-3">
            <div class="field"><label for="city">City</label><input id="city" name="city" required maxlength="80" autocomplete="address-level2" value="${v(values, 'city')}"></div>
            <div class="field"><label for="pincode">PIN code</label><input id="pincode" name="pincode" required inputmode="numeric" maxlength="7" autocomplete="postal-code" value="${v(values, 'pincode')}"></div>
            <div class="field"><label for="state_code">State</label>${stateSelect('state_code', v(values, 'state_code'), { required: false })}<div class="hint">Taken from GSTIN when given.</div></div>
          </div>
        </fieldset>
        <fieldset><legend>Invite</legend>
          <div class="field"><label for="invite_code">Invite code <span class="muted">(optional)</span></label>
            <input id="invite_code" name="invite_code" maxlength="12" autocapitalize="characters" value="${values.invite_code !== undefined ? values.invite_code : referralBrand ? referralBrand.code : ''}">
            <div class="hint">${referralBrand ? html`From <strong>${referralBrand.name}</strong>. ` : ''}If a brand you already stock invited you, your orders with them become Thokly Direct. Leave empty otherwise.</div></div>
        </fieldset>
        <fieldset><legend>Business proof</legend>
          <div class="field"><label for="gstin">GSTIN</label><input id="gstin" name="gstin" maxlength="15" autocapitalize="characters" placeholder="27ABCDE1234F1Z5" value="${v(values, 'gstin')}"><div class="hint">${config.net60 ? `GST-registered shops start with a ${inr(RULES.creditDefaultGstPaise)} Net 60 limit and can claim input tax credit.` : 'GST-registered shops can claim input tax credit on their purchases.'}</div></div>
          <p class="or">or, if you are not GST-registered</p>
          <div class="field"><label for="udyam">Udyam registration number</label><input id="udyam" name="udyam" maxlength="19" autocapitalize="characters" placeholder="UDYAM-MH-26-0123456" value="${v(values, 'udyam')}"><div class="hint">${config.net60 ? `Starts with a ${inr(RULES.creditDefaultNonGstPaise)} limit. ` : ''}Please pick your state above.</div></div>
        </fieldset>
        <p class="hint">By creating an account you agree to the <a href="/legal/terms">Terms</a> and <a href="/legal/credit-returns">${config.net60 ? 'Credit & returns terms' : 'Returns terms'}</a>, and acknowledge the <a href="/legal/privacy">Privacy notice</a>.</p>
        <button class="btn btn-primary btn-block" type="submit">Create shop account</button>
      </form>
    </div>
  </div>`;
}

export function signupBrandPage(ctx, { values = {}, error = '' } = {}) {
  return html`<div class="auth">
    <div class="card">
      <h1>Sell to shops across India</h1>
      <p class="muted">No listing fee. Thokly pays you ${PAYOUT_PROMISE}. ${pct(RULES.directCommissionBp)} commission on Pay-now orders from shops you bring${config.net60 ? ` (${pct(RULES.directNet60CommissionBp)} on Net 60)` : ''}.</p>
      ${error ? html`<div class="flash flash-error">${error}</div>` : ''}
      <form method="post" action="/signup/brand">
        ${csrf(ctx)}
        ${userFields(values)}
        <fieldset><legend>Your brand</legend>
          <div class="grid-2">
            <div class="field"><label for="brand_name">Brand name</label><input id="brand_name" name="brand_name" required maxlength="80" value="${v(values, 'brand_name')}"></div>
            <div class="field"><label for="category">Main category</label><select id="category" name="category" required><option value="">Select</option>${CATEGORIES.map((c) => html`<option value="${c.slug}" ${sel(c.slug, v(values, 'category'))}>${c.label}</option>`)}</select></div>
          </div>
          <div class="field"><label for="tagline">One-line description</label><input id="tagline" name="tagline" maxlength="120" placeholder="Hand block-printed cotton from Jaipur" value="${v(values, 'tagline')}"></div>
          <div class="grid-2">
            <div class="field"><label for="gstin">GSTIN</label><input id="gstin" name="gstin" required maxlength="15" autocapitalize="characters" value="${v(values, 'gstin')}"><div class="hint">Required. Your invoices to shops are issued under it.</div></div>
            <div class="field"><label for="city">Ships from (city)</label><input id="city" name="city" required maxlength="80" value="${v(values, 'city')}"></div>
          </div>
          <div class="grid-2">
            <div class="field"><label for="min_order">Minimum order (₹, before GST)</label><input id="min_order" name="min_order" required inputmode="decimal" value="${v(values, 'min_order') || '3000'}"><div class="hint">₹1,000–₹25,000. Shops love ₹2,000–₹5,000.</div></div>
            <div class="field"><label for="lead_time_days">Dispatch within (days)</label><input id="lead_time_days" name="lead_time_days" type="number" min="1" max="30" required value="${v(values, 'lead_time_days') || '3'}"></div>
          </div>
          <div class="field"><label for="story">Brand story</label><textarea id="story" name="story" maxlength="1500" placeholder="Who makes your products, where, and why shops' customers love them.">${v(values, 'story')}</textarea></div>
        </fieldset>
        <p class="hint">By creating an account you agree to the <a href="/legal/terms">Terms</a> and acknowledge the <a href="/legal/privacy">Privacy notice</a>.</p>
        <button class="btn btn-accent btn-block" type="submit">Create brand account</button>
      </form>
    </div>
  </div>`;
}

const supportLinkFor = (status) => supportLink(`Hi Thokly, I hit an error (${status}) on the website.`);

export function errorPage(ctx, { status, message }) {
  const name = status === 404 ? 'compass' : status === 403 ? 'lock' : 'alert';
  const title = status === 404 ? 'Page not found' : status === 403 ? 'No access' : 'Something went wrong';
  return html`<div class="card error-card"><div class="empty"><div class="empty-icon">${icon(name, { size: 26 })}</div><p class="error-code">Error ${status}</p><h1>${title}</h1><p>${message}</p><div class="btn-row center-row"><a class="btn btn-primary" href="/">Go to home</a><a class="btn btn-ghost" href="${supportLinkFor(status)}" target="_blank" rel="noopener noreferrer">${icon('message')} Contact support</a></div></div></div>`;
}
