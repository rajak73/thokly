import { html } from '../lib/html.js';
import { inr, inrShort, paiseToInput } from '../lib/money.js';
import { fmtDate, fmtDateTime, istDateInput, clock } from '../lib/dates.js';
import { stateName } from '../lib/gstin.js';
import { CATEGORY_BY_SLUG, RULES, config } from '../config.js';
import { KYC_CHECKS } from '../services/admin.js';
import { monthLabel } from '../services/commission.js';
import { issuePhotos } from './retailer.js';
import { csrf, statusBadge, emptyState, kycBadge, timeline, moneyRow, taxRows, valueRows, paymentBadge, statusLabel, humanStatus } from './components.js';
import { pct } from '../lib/money.js';
import { icon } from './icons.js';
import { defaultCreditLimit } from '../services/credit.js';

export function adminOverview(ctx, { m, audit, jobResult }) {
  return html`
  <div class="page-head"><div><h1>Platform overview</h1><p>Money, risk and queues at a glance.</p></div>
    <div class="btn-row">
      <form method="post" action="/admin/jobs">${csrf(ctx)}<button class="btn btn-ghost btn-sm" type="submit">Run daily jobs now</button></form>
      <details class="export-menu"><summary class="btn btn-ghost btn-sm">${icon('download', { size: 16 })} GSTR-8 (TCS) CSV</summary>
        <form method="get" action="/admin/gstr8.csv" class="export-panel stack"><div class="field m0"><label for="gstr8-month">Month</label><input id="gstr8-month" type="month" name="month"><div class="hint">Leave empty for all months.</div></div><button class="btn btn-primary btn-sm" type="submit">Download CSV</button></form></details>
    </div></div>
  ${jobResult ? html`<div class="flash flash-info">Jobs ran: ${jobResult}</div>` : ''}
  <div class="kpis">
    <div class="kpi"><div class="label">GMV (all time)</div><div class="value">${inrShort(m.gmv)}</div><div class="sub">${m.orders} orders · ${inrShort(m.gmv30)} last 30 days</div></div>
    <div class="kpi good"><div class="label">Commission earned</div><div class="value">${inrShort(m.take)}</div><div class="sub">on delivered orders · ${inrShort(m.takePipeline)} in pipeline · returns cost ${inrShort(m.returnsCost)}</div></div>
    <div class="kpi"><div class="label">Receivables</div><div class="value">${inrShort(m.outstanding)}</div><div class="sub">Net 60 outstanding</div></div>
    <div class="kpi ${m.overdue ? 'alert' : ''}"><div class="label">Overdue</div><div class="value">${inrShort(m.overdue)}</div><div class="sub"><a href="/admin/receivables">See ageing ${icon('arrow-right', { size: 14 })}</a></div></div>
    <div class="kpi"><div class="label">Payouts due</div><div class="value">${inrShort(m.payoutsDue)}</div><div class="sub"><a href="/admin/payouts">Send payouts ${icon('arrow-right', { size: 14 })}</a></div></div>
    <div class="kpi ${m.refundsDue ? 'alert' : ''}"><div class="label">Refunds owed to shops</div><div class="value">${inrShort(m.refundsDue)}</div><div class="sub"><a href="/admin/refunds">Send refunds ${icon('arrow-right', { size: 14 })}</a></div></div>
    <div class="kpi"><div class="label">Verified shops</div><div class="value">${m.retailers}</div><div class="sub">${m.repeatRetailers} ordered more than once</div></div>
    <div class="kpi"><div class="label">Live brands</div><div class="value">${m.brands}</div></div>
  </div>
  <div class="split">
    <div class="card"><h2 class="h3">Queues</h2>
      <div class="queues">
        <a class="queue" href="/admin/payment-claims">${icon('wallet', { size: 17 })}<span>Payments reported by shops</span><span class="badge ${m.pendingClaims ? 'b-amber' : 'b-gray'}">${m.pendingClaims}</span></a>
        <a class="queue" href="/admin/kyc">${icon('shield', { size: 17 })}<span>KYC to review</span><span class="badge ${m.pendingKyc ? 'b-amber' : 'b-gray'}">${m.pendingKyc}</span></a>
        <a class="queue" href="/admin/returns">${icon('returns', { size: 17 })}<span>Returns to review</span><span class="badge ${m.pendingReturns ? 'b-amber' : 'b-gray'}">${m.pendingReturns}</span></a>
        <a class="queue" href="/admin/issues">${icon('alert', { size: 17 })}<span>Delivery problems open</span><span class="badge ${m.openIssues ? 'b-red' : 'b-gray'}">${m.openIssues}</span></a>
        <a class="queue" href="/admin/refunds">${icon('wallet', { size: 17 })}<span>Refunds to send</span><span class="badge ${m.refundsDue ? 'b-amber' : 'b-gray'}">${inr(m.refundsDue)}</span></a>
      </div>
    </div>
    <div class="card table-wrap"><h2 class="h3">Recent activity</h2>
      ${
        audit.length
          ? html`<table><caption class="sr-only">Recent activity</caption><thead class="sr-only"><tr><th>What happened</th></tr></thead><tbody>${audit.map((a) => html`<tr><td><span class="activity-what">${humanStatus(a.action)} ${{ retailer: 'shop', order: 'order', brand: 'brand', return: 'return', product: 'product' }[a.entity] || a.entity} ${a.entity === 'order' ? html`<a href="/admin/orders/${a.entity_id}">#${a.entity_id}</a>` : `#${a.entity_id}`}</span><br><small class="muted">${fmtDateTime(a.created_at)} · ${a.email || 'system'}</small></td></tr>`)}</tbody></table>`
          : emptyState('🕊️', 'No activity yet', 'Sign-ups, orders and payments will be logged here.')
      }
    </div>
  </div>`;
}

export function adminKyc(ctx, { retailers, brands }) {
  return html`
  <div class="page-head"><div><h1>KYC queue</h1><p>Verify GSTIN/Udyam and shop details before unlocking credit or listing brands.</p></div></div>
  <div class="card table-wrap"><div class="card-head"><h2 class="h3">Shops (${retailers.length})</h2></div>
  ${
    retailers.length
      ? html`<table class="stack-sm"><thead><tr><th>Shop</th><th>Proof</th><th>Contact</th><th>Decision</th></tr></thead><tbody>
    ${retailers.map(
      (r) => html`<tr>
      <td><strong>${r.shop_name}</strong><br><small>${r.shop_type} · ${r.city}, ${stateName(r.state_code)} ${r.pincode}</small><br><small>${r.address}</small></td>
      <td>${r.gstin ? html`GSTIN <span class="mono">${r.gstin}</span>` : html`Udyam <span class="mono">${r.udyam}</span>`}${r.referred_by_brand_id ? html`<br><span class="badge b-blue">via brand link</span>` : ''}${(r.flags || []).map((f) => html`<br><span class="badge b-red">${icon('alert', { size: 13 })} ${f}</span>`)}</td>
      <td>${r.owner}<br><small>${r.phone} · ${r.email}</small>${r.held_orders ? html`<br><span class="badge b-amber">${r.held_orders} order${r.held_orders === 1 ? '' : 's'} on hold · ${inr(r.held_amount)}</span>` : ''}</td>
      <td><form method="post" action="/admin/retailers/${r.id}/approve" class="stack">${csrf(ctx)}
          <fieldset class="kyc-checks"><legend>Checked</legend>
            ${KYC_CHECKS.map(([k, label]) => html`<label class="check"><input type="checkbox" name="check_${k}" value="1"> ${label}</label>`)}
            ${r.gstin ? html`<a href="https://services.gst.gov.in/services/searchtp" target="_blank" rel="noopener noreferrer">Search this GSTIN on the GST portal ${icon('arrow-right', { size: 13 })}</a>` : ''}
          </fieldset>
          ${
            config.net60
              ? html`<div class="btn-row"><label class="sr-only" for="lim${r.id}">Credit limit</label>
          <input id="lim${r.id}" name="limit" inputmode="decimal" value="${paiseToInput(defaultCreditLimit(r))}" class="w-110" aria-label="Net 60 credit limit in rupees">
          <button class="btn btn-primary btn-sm" type="submit">Approve</button></div>
          <small class="muted">Without all three checks the Net 60 limit is capped at ${inr(RULES.creditUnverifiedMaxPaise)}.</small>`
              : html`<button class="btn btn-primary btn-sm" type="submit">Approve</button>`
          }</form>
        <form method="post" action="/admin/retailers/${r.id}/reject" class="btn-row mt-8" data-confirm="Reject this shop?">${csrf(ctx)}<input name="reason" required minlength="5" maxlength="300" placeholder="What could not be verified (shown to the shop)" aria-label="Reason for rejecting ${r.shop_name}"><button class="btn btn-danger btn-sm" type="submit">Reject</button></form></td>
    </tr>`,
    )}</tbody></table>`
      : emptyState('✅', 'No shops waiting', 'New sign-ups appear here.')
  }</div>
  <div class="card table-wrap"><div class="card-head"><h2 class="h3">Brands (${brands.length})</h2></div>
  ${
    brands.length
      ? html`<table class="stack-sm"><thead><tr><th>Brand</th><th>GSTIN</th><th>Terms</th><th>Decision</th></tr></thead><tbody>
    ${brands.map(
      (b) => html`<tr>
      <td><strong>${b.name}</strong><br><small>${CATEGORY_BY_SLUG[b.category]?.label} · ${b.city}, ${stateName(b.state_code)}</small><br><small>${b.owner} · ${b.phone} · ${b.email}</small></td>
      <td class="mono">${b.gstin}</td>
      <td>Min ${inr(b.min_order_paise)} · ${b.lead_time_days}d<br><small>${b.product_count} product${b.product_count === 1 ? '' : 's'} ready</small></td>
      <td class="btn-row"><form method="post" action="/admin/brands/${b.id}/approve">${csrf(ctx)}<button class="btn btn-primary btn-sm" type="submit">Approve</button></form>
        <form method="post" action="/admin/brands/${b.id}/reject" class="btn-row mt-8" data-confirm="Reject this brand?">${csrf(ctx)}<input name="reason" required minlength="5" maxlength="300" placeholder="What could not be verified (shown to the brand)" aria-label="Reason for rejecting ${b.name}"><button class="btn btn-danger btn-sm" type="submit">Reject</button></form></td>
    </tr>`,
    )}</tbody></table>`
      : emptyState('✅', 'No brands waiting', 'New brand sign-ups appear here.')
  }</div>`;
}

export function adminRetailers(ctx, { retailers, page = 1, hasNext = false, q = '', total = retailers.length }) {
  const qs = q ? `q=${encodeURIComponent(q)}&` : '';
  return html`
  <div class="page-head"><div><h1>Retailers</h1><p>Credit limits and exposure per shop · ${total} shop${total === 1 ? '' : 's'}, most overdue first.</p></div></div>
  <form class="searchbar" method="get" action="/admin/retailers" role="search">
    <input type="search" name="q" value="${q}" placeholder="Shop, city, email or phone" aria-label="Search shops">
    <button class="btn btn-primary" type="submit">Search</button>
  </form>
  ${
    !retailers.length
      ? html`<div class="card">${q ? emptyState('🔍', 'No shops match', 'Try part of the shop name, city, email or phone number.') : emptyState('🏪', 'No shops yet', 'Shops appear here after they sign up.')}</div>`
      : html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Shop</th><th>Status</th><th class="num">Outstanding</th><th class="num">Overdue</th><th class="num">Used</th>${config.net60 ? html`<th>Net 60 limit</th>` : ''}<th></th></tr></thead>
    <tbody>${retailers.map(
      (r) => html`<tr>
      <td><a href="/admin/retailers/${r.id}"><strong>${r.shop_name}</strong></a><br><small>${r.city} · ${r.gstin || r.udyam}</small><br><small>${r.phone ? html`<a href="tel:+91${r.phone}">+91 ${r.phone}</a>` : ''}</small></td>
      <td>${kycBadge(r.kyc_status)}${r.suspended_at ? html` <span class="badge b-red">Suspended</span>` : ''}</td>
      <td class="num">${inr(r.outstanding)}</td>
      <td class="num">${r.overdue ? html`<span class="late">${inr(r.overdue)}</span>` : '—'}</td>
      <td class="num">${r.credit_limit_paise ? `${Math.min(999, Math.round((r.outstanding * 100) / r.credit_limit_paise))}%` : '—'}</td>
      ${config.net60 ? html`<td>${
        r.kyc_status === 'approved'
          ? html`<form method="post" action="/admin/retailers/${r.id}/limit" class="btn-row">${csrf(ctx)}<input name="limit" inputmode="decimal" value="${paiseToInput(r.credit_limit_paise)}" class="w-110" aria-label="Limit for ${r.shop_name}">${r.kyc_checks_done === 0 ? html`<label class="check" title="Approved without all three KYC checks: limit capped at ${inr(RULES.creditUnverifiedMaxPaise)}"><input type="checkbox" name="checks_done" value="1"> KYC checks done</label>` : ''}<button class="btn btn-ghost btn-sm" type="submit">Set</button></form>`
          : '—'
      }</td>` : ''}
      <td>${
        r.suspended_at
          ? html`<form method="post" action="/admin/retailers/${r.id}/reinstate" data-confirm="Reinstate ${r.shop_name}? It keeps its Net 60 limit of ${inr(r.credit_limit_paise)} and its KYC checks, exactly as before the suspension.">${csrf(ctx)}<button class="btn btn-ghost btn-sm" type="submit">Reinstate</button></form>`
          : r.kyc_status === 'approved'
            ? html`<form method="post" action="/admin/retailers/${r.id}/suspend" class="btn-row" data-confirm="Suspend ${r.shop_name}? It is signed out and cannot log in until reinstated. Its limit and KYC checks are kept.">${csrf(ctx)}<input name="reason" required minlength="5" maxlength="300" placeholder="Reason (kept in the audit log)" class="w-180" aria-label="Reason for suspending ${r.shop_name}"><button class="btn btn-danger btn-sm" type="submit">Suspend</button></form>`
            : r.kyc_status === 'rejected'
              ? html`<form method="post" action="/admin/retailers/${r.id}/approve" data-confirm="Re-approve ${r.shop_name}? This goes through KYC again: without the three KYC checks its Net 60 limit is capped at ${inr(RULES.creditUnverifiedMaxPaise)} (tick KYC checks done when setting the limit to restore more).">${csrf(ctx)}<button class="btn btn-ghost btn-sm" type="submit">Re-approve</button></form>`
              : ''
      }</td>
    </tr>`,
    )}</tbody></table></div>`
  }
  ${page > 1 || hasNext ? html`<nav class="pagination" aria-label="Pages">${page > 1 ? html`<a class="btn btn-ghost btn-sm" href="/admin/retailers?${qs}page=${page - 1}">${icon('arrow-left', { size: 15 })} Previous</a>` : ''}<span class="btn btn-sm muted">Page ${page}</span>${hasNext ? html`<a class="btn btn-ghost btn-sm" href="/admin/retailers?${qs}page=${page + 1}">Next ${icon('arrow-right', { size: 14 })}</a>` : ''}</nav>` : ''}`;
}

const BUCKETS = [
  ['unshipped', 'Not shipped yet'],
  ['current', 'Not due'],
  ['d1_30', '1–30 days late'],
  ['d31_60', '31–60 days late'],
  ['d60p', '60+ days late'],
];

/** Pay-now orders of one checkout (several brands) still unpaid together: one bank transfer can pay them all. */
function checkoutGroups(upfront) {
  const by = new Map();
  for (const o of upfront) {
    const g = by.get(o.checkout_ref) || { ref: o.checkout_ref, shop: o.shop_name, ids: [], due: 0 };
    g.ids.push(o.id);
    g.due += o.total_paise - o.credited_paise - o.allocated_paise;
    by.set(o.checkout_ref, g);
  }
  return [...by.values()].filter((g) => g.ids.length > 1);
}

export function adminReceivables(ctx, { rec, upfront = [] }) {
  return html`
  <div class="page-head"><div><h1>Receivables</h1><p>Net 60 money owed by shops. Record NEFT/UPI payments received outside the app.</p></div><a class="btn btn-ghost btn-sm" href="/admin/receivables.csv">${icon('download', { size: 16 })} Export CSV</a></div>
  ${
    upfront.length
      ? html`<div class="card table-wrap mb-18"><div class="card-head"><h2 class="h3">Pay-now orders awaiting payment (${upfront.length})</h2><small>Brands ship after you confirm. Auto-cancelled after 48 h.</small></div>
    <table class="stack-sm"><thead><tr><th>Order</th><th>Shop</th><th>Brand</th><th>Placed</th><th class="num">Amount</th><th>Record payment</th></tr></thead><tbody>
    ${upfront.map(
      (o) => html`<tr><td><a href="/admin/orders/${o.id}">#${o.id}</a><br><small class="mono">TK${o.id}</small></td><td>${o.shop_name}<br><small>${o.city}</small></td><td>${o.brand_name}</td><td>${fmtDateTime(o.placed_at)}</td><td class="num">${inr(o.total_paise - o.credited_paise - o.allocated_paise)}${o.allocated_paise ? html`<br><small>${inr(o.allocated_paise)} received</small>` : ''}</td>
      <td><form method="post" action="/admin/orders/${o.id}/paid" class="btn-row" data-confirm="Record ${inr(o.total_paise - o.credited_paise - o.allocated_paise)} received for order #${o.id}?">${csrf(ctx)}
        <input type="hidden" name="amount" value="${o.total_paise - o.credited_paise - o.allocated_paise}">
        <input name="reference" placeholder="UTR / ref" required maxlength="60" class="w-130" aria-label="Payment reference for order ${o.id}">
        <input type="date" name="paid_on" value="${istDateInput(clock.now())}" max="${istDateInput(clock.now())}" required class="w-150" aria-label="Date received for order ${o.id}">
        <button class="btn btn-primary btn-sm" type="submit">Confirm paid</button></form></td></tr>`,
    )}</tbody></table>
    ${checkoutGroups(upfront).map(
      (g) => html`<form method="post" action="/admin/checkouts/${g.ref}/paid" class="btn-row mt-10" data-confirm="Record one payment of ${inr(g.due)} for orders #${g.ids.join(', #')}?">${csrf(ctx)}
        <span>${g.shop}: <strong>one payment of ${inr(g.due)}</strong> for orders #${g.ids.join(', #')} (one checkout)</span>
        <input type="hidden" name="amount" value="${g.due}">
        <input name="reference" placeholder="UTR / ref" required maxlength="60" class="w-130" aria-label="Payment reference for orders ${g.ids.join(', ')}">
        <input type="date" name="paid_on" value="${istDateInput(clock.now())}" max="${istDateInput(clock.now())}" required class="w-150" aria-label="Date received for orders ${g.ids.join(', ')}">
        <button class="btn btn-ghost btn-sm" type="submit">Confirm all paid</button></form>`,
    )}</div>`
      : ''
  }
  <div class="kpis">${BUCKETS.map(([k, label]) => html`<div class="kpi ${k.startsWith('d') && rec.buckets[k] ? 'alert' : ''}"><div class="label">${label}</div><div class="value">${inrShort(rec.buckets[k])}</div></div>`)}</div>
  ${rec.count > rec.rows.length ? html`<p class="muted">Showing the ${rec.rows.length} oldest-due of ${rec.count} open invoices. Export the CSV for the full list.</p>` : ''}
  ${
    rec.rows.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Order</th><th>Shop</th><th>Brand</th><th>Due</th><th class="num">Amount due</th><th>Record payment</th></tr></thead>
    <tbody>${rec.rows.map(
      (o) => html`<tr>
      <td><a href="/admin/orders/${o.id}">#${o.id}</a><br>${statusBadge(o.status)}</td><td>${o.shop_name}<br><small>${o.city}</small></td><td>${o.brand_name}</td>
      <td>${o.due_at ? html`${fmtDate(o.due_at)}${o.daysLate > 0 ? html`<br><span class="badge b-red">${o.daysLate} days late</span>` : ''}` : html`<small class="muted">after dispatch</small>`}</td>
      <td class="num">${inr(o.due)}</td>
      <td>${
        o.due_at
          ? html`<form method="post" action="/admin/orders/${o.id}/paid" class="btn-row" data-confirm="Record ${inr(o.due)} received for order #${o.id}?">${csrf(ctx)}
              <input type="hidden" name="amount" value="${o.due}">
              <input name="reference" placeholder="UTR / ref" required maxlength="60" class="w-130" aria-label="Payment reference for order ${o.id}">
              <input type="date" name="paid_on" value="${istDateInput(clock.now())}" max="${istDateInput(clock.now())}" required class="w-150" aria-label="Date received for order ${o.id}">
              <button class="btn btn-ghost btn-sm" type="submit">Mark paid</button></form>`
          : ''
      }</td>
    </tr>`,
    )}</tbody></table></div>`
      : html`<div class="card">${emptyState('🎉', 'Nothing outstanding', 'All Net 60 invoices are paid.')}</div>`
  }`;
}

export function adminPayouts(ctx, { groups }) {
  return html`
  <div class="page-head"><div><h1>Brand payouts</h1><p>Delivered orders. Send by bank transfer, then record the UTR.</p></div><div class="btn-row">${(() => {
    const ready = groups.filter((g) => g.bank?.bank_verified_at && g.amount > 0);
    if (!ready.length) return '';
    const batch = ready.map((g) => `${g.brandId}:${g.orders.map((o) => o.id).join('-')}:${g.amount}`).join(',');
    return html`<a class="btn btn-ghost btn-sm" href="/admin/payouts-bank.csv?batch=${encodeURIComponent(batch)}">${icon('download', { size: 16 })} Bank transfer file (${ready.length})</a>`;
  })()}<a class="btn btn-ghost btn-sm" href="/admin/payouts.csv">${icon('download', { size: 16 })} Order details CSV</a></div></div>
  ${(() => {
    const blocked = groups.filter((g) => !g.bank?.bank_verified_at);
    return blocked.length ? html`<div class="notice">${blocked.length} brand${blocked.length === 1 ? ' is' : 's are'} left out of the bank transfer file because the bank account is not verified: ${blocked.map((g) => g.brandName).join(', ')}.</div>` : '';
  })()}
  ${
    groups.length
      ? groups.map(
          (g) => html`<div class="card table-wrap">
      <div class="card-head"><h2 class="h3">${g.brandName} <small class="mono muted">${g.gstin}</small></h2><strong>${inr(g.amount)}</strong></div>
      <p class="m0">${
        g.bank?.bank_account_no
          ? html`Pay to <strong>${g.bank.bank_holder}</strong> · A/c <span class="mono">${g.bank.bank_account_no}</span> · IFSC <span class="mono">${g.bank.bank_ifsc}</span> ${g.bank.bank_verified_at ? html`<span class="badge b-green">Verified</span>` : html`<span class="badge b-red">Not verified</span>`}`
          : html`<span class="badge b-red">No bank account on file</span>`
      } · oldest waiting <strong>${g.oldestDays} day${g.oldestDays === 1 ? '' : 's'}</strong></p>
      ${g.bank?.bank_account_no && !g.bank.bank_verified_at ? html`<form method="post" action="/admin/brands/${g.brandId}/verify-bank" class="mt-8" data-confirm="Confirm the ₹1 penny-drop to A/c ••••${String(g.bank.bank_account_no).slice(-4)} matched the account holder name?">${csrf(ctx)}<input type="hidden" name="bank_updated_at" value="${g.bank.bank_updated_at || ''}"><button class="btn btn-ghost btn-sm" type="submit">Penny-drop matched: mark verified</button></form>` : ''}
      <table class="stack-sm"><thead><tr><th>Order</th><th>Delivered</th><th class="num">Invoice</th><th class="num">Commission + GST</th><th class="num">TCS + TDS</th><th class="num">Payout</th></tr></thead>
      <tbody>${g.orders.slice(0, 10).map((o) => html`<tr><td><a href="/admin/orders/${o.id}">#${o.id}</a></td><td>${fmtDate(o.delivered_at)}<br><small>${o.waitingDays}d ago · by ${o.delivered_by === 'retailer' || !o.delivered_by ? 'shop' : humanStatus(o.delivered_by).toLowerCase()}</small></td><td class="num">${inr(o.total_paise)}</td><td class="num">${inr(o.commission_paise + o.commission_gst_paise)}</td><td class="num">${inr(o.tcs_paise + o.tds_paise)}</td><td class="num">${inr(o.payout_paise)}</td></tr>`)}${g.orders.length > 10 ? html`<tr><td colspan="6"><small class="muted">and ${g.orders.length - 10} more order${g.orders.length - 10 === 1 ? '' : 's'} (${inr(g.orders.slice(10).reduce((t, o) => t + o.payout_paise, 0))}), all included in the total above</small></td></tr>` : ''}</tbody></table>
      <form method="post" action="/admin/brands/${g.brandId}/payout" class="btn-row mt-12" data-confirm="Record payout of ${inr(g.amount)} to ${g.brandName}?">${csrf(ctx)}
        <input type="hidden" name="orders" value="${g.orders.map((o) => o.id).join(',')}"><input type="hidden" name="amount" value="${g.amount}">
        <input name="reference" required maxlength="60" placeholder="Bank UTR" class="w-180" aria-label="Bank UTR"><button class="btn btn-primary btn-sm" type="submit" ${g.bank?.bank_verified_at ? '' : html`disabled title="Verify the bank account first"`}>Mark ${inr(g.amount)} sent</button>${g.bank?.bank_verified_at ? '' : html`<small class="muted">Verify the bank account first (More → Brands).</small>`}</form>
    </div>`,
        )
      : html`<div class="card">${emptyState('💸', 'No payouts due', 'Delivered orders show up here for payout.')}</div>`
  }`;
}

export function adminReturns(ctx, { returns, status }) {
  return html`
  <div class="page-head"><div><h1>Returns</h1><p>First-order free returns. Approving issues a credit note to the shop; the brand keeps its payout.</p></div></div>
  <nav class="tabs">${['requested', 'approved', 'rejected', 'all'].map((s) => html`<a href="/admin/returns?status=${s}" aria-current="${String(status === s)}">${s === 'requested' ? 'To decide' : humanStatus(s)}</a>`)}</nav>
  ${
    returns.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Order</th><th>Shop / brand</th><th>Items &amp; reason</th><th class="num">Credit</th><th>Decision</th></tr></thead>
    <tbody>${returns.map((r) => {
      const items = JSON.parse(r.items_json);
      return html`<tr>
        <td><a href="/admin/orders/${r.order_id}">#${r.order_id}</a><br><small>delivered ${fmtDate(r.delivered_at)}</small></td>
        <td>${r.shop_name}, ${r.city}<br><small>${r.brand_name}</small></td>
        <td>${items.map((i) => `${i.qty} × ${i.name}`).join(', ')}<br><small>“${r.reason}”</small></td>
        <td class="num">${inr(r.credited_paise ?? r.amount_paise)}<br><small>${r.credited_paise !== null && r.credited_paise !== undefined && r.credited_paise !== r.amount_paise ? `requested ${inr(r.amount_paise)} · ` : ''}of ${inr(r.total_paise)}</small></td>
        <td>${
          r.status === 'requested'
            ? html`<div class="stack">
            ${
              r.pickup_awb
                ? html`<small>1. Pickup booked: ${r.pickup_courier} <span class="mono">${r.pickup_awb}</span> · ${fmtDate(r.pickup_at)}</small>`
                : html`<form method="post" action="/admin/returns/${r.id}/pickup" class="btn-row">${csrf(ctx)}<strong class="small-step">1.</strong><input name="courier" required maxlength="60" placeholder="Courier" class="w-110" aria-label="Pickup courier for order ${r.order_id}"><input name="awb" required maxlength="40" placeholder="Pickup AWB" class="w-130" aria-label="Pickup AWB for order ${r.order_id}"><button class="btn btn-ghost btn-sm" type="submit">Book pickup</button></form>`
            }
            ${
              r.pickup_awb
                ? html`<form method="post" action="/admin/returns/${r.id}/resolve" class="stack">${csrf(ctx)}<input type="hidden" name="decision" value="approve">
              <div class="field m0"><label for="credit${r.id}">2. Goods received: credit ₹ (full ${inr(r.amount_paise)})</label><input id="credit${r.id}" name="amount" inputmode="decimal" value="${paiseToInput(r.amount_paise)}" class="w-130"></div>
              <input name="note" maxlength="300" placeholder="Note to shop (e.g. why less is credited)" aria-label="Note to shop for order ${r.order_id}">
              <button class="btn btn-primary btn-sm" type="submit">Goods received: issue credit</button></form>`
                : html`<details><summary class="muted">Returned another way? Issue the credit</summary><form method="post" action="/admin/returns/${r.id}/resolve" class="stack mt-8">${csrf(ctx)}<input type="hidden" name="decision" value="approve"><input name="amount" inputmode="decimal" value="${paiseToInput(r.amount_paise)}" class="w-130" aria-label="Credit amount for order ${r.order_id}"><input name="note" required minlength="5" maxlength="300" placeholder="How the goods came back" aria-label="How the goods came back for order ${r.order_id}"><button class="btn btn-ghost btn-sm" type="submit">Issue credit</button></form></details>`
            }
            <details><summary class="muted">Reject this return</summary><form method="post" action="/admin/returns/${r.id}/resolve" class="btn-row mt-8" data-confirm="Reject this return? The shop is told why.">${csrf(ctx)}<input type="hidden" name="decision" value="reject"><input name="note" required minlength="5" maxlength="300" placeholder="Why (shown to the shop)" aria-label="Reason for rejecting the return on order ${r.order_id}"><button class="btn btn-danger btn-sm" type="submit">Reject</button></form></details></div>`
            : html`<span class="badge ${r.status === 'approved' ? 'b-green' : 'b-red'}">${humanStatus(r.status)}</span>${r.admin_note ? html`<br><small>${r.admin_note}</small>` : ''}`
        }</td></tr>`;
    })}</tbody></table></div>`
      : html`<div class="card">${emptyState('returns', 'No returns here', 'Return requests show up here.')}</div>`
  }`;
}

const ORDER_STATUSES = ['', 'placed', 'accepted', 'shipped', 'delivered', 'declined', 'cancelled'];

export function adminOrders(ctx, { orders, q, status }) {
  return html`
  <div class="page-head"><div><h1>Orders</h1><p>Find any order by number (#12 or TK12), shop, brand or city.</p></div></div>
  <form class="searchbar" method="get" action="/admin/orders" role="search">
    <input type="search" name="q" value="${q}" placeholder="#123, shop or brand name, city" aria-label="Search orders">
    <select name="status" aria-label="Status">${ORDER_STATUSES.map((s) => html`<option value="${s}" ${s === status ? html`selected` : ''}>${s ? statusLabel(s) : 'Any status'}</option>`)}</select>
    <button class="btn btn-primary" type="submit">Search</button>
  </form>
  ${
    orders.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Order</th><th>Shop</th><th>Brand</th><th>Placed</th><th>Status</th><th>Payment</th><th class="num">Total</th></tr></thead>
    <tbody>${orders.map(
      (o) => html`<tr class="rowlink"><td><a href="/admin/orders/${o.id}"><strong>#${o.id}</strong></a></td><td>${o.shop_name}<br><small>${o.city}</small></td><td>${o.brand_name}</td>
      <td class="nowrap">${fmtDate(o.placed_at)}</td><td>${statusBadge(o.status)}</td><td>${o.terms === 'net60' ? paymentBadge(o) : o.payment_status === 'paid' ? html`<span class="badge b-green">Paid</span>` : html`<span class="badge b-gray">${humanStatus(o.payment_status)}</span>`}</td><td class="num">${inr(o.total_paise)}</td></tr>`,
    )}</tbody></table></div>${orders.length === 200 ? html`<p class="muted">Showing the latest 200. Narrow the search to see older orders.</p>` : ''}`
      : html`<div class="card">${emptyState('🔍', 'No orders found', 'Try an order number like #12, or part of a shop or brand name.')}</div>`
  }`;
}

export function adminOrderDetail(ctx, { o }) {
  return html`
  <a class="backlink" href="/admin/orders">${icon('arrow-left', { size: 15 })} Orders</a>
  <div class="page-head"><div><h1>Order #${o.id}</h1><p><a href="/admin/retailers/${o.retailer_id}">${o.retailer.shop_name}</a> (${o.retailer.city}) · from ${o.brand.name} · ${o.terms === 'net60' ? 'Net 60' : 'Pay now'}${o.is_direct ? ' · Direct' : ''}</p></div>
    <div class="btn-row">${statusBadge(o.status)} ${o.invoice_no ? html`<a class="btn btn-ghost btn-sm" href="/invoices/${o.id}">Invoice ${o.invoice_no}</a>` : ''}</div></div>
  <div class="layout-2">
    <div class="stack">
      <div class="card">${timeline(o)}${o.tracking ? html`<p class="mt-12 mb-0">Courier ${o.courier} · <span class="mono">${o.tracking}</span>${o.delivered_by ? html` · delivery confirmed by ${o.delivered_by}` : ''}</p>` : ''}</div>
      <div class="card table-wrap"><h2 class="h3">Items</h2><table><thead><tr><th>Product</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">GST</th><th class="num">Taxable</th></tr></thead>
        <tbody>${o.items.map((i) => html`<tr><td>${i.name}<br><small class="mono">${i.sku} · HSN ${i.hsn}</small></td><td class="num">${i.qty}</td><td class="num">${inr(i.unit_paise)}</td><td class="num">${pct(i.gst_rate_bp)}</td><td class="num">${inr(i.taxable_paise)}</td></tr>`)}</tbody></table></div>
      ${o.ret ? html`<div class="card"><h2 class="h3">Return</h2><p class="m0">${inr(o.ret.amount_paise)} requested${o.ret.credited_paise !== null && o.ret.credited_paise !== undefined ? ` · ${inr(o.ret.credited_paise)} credited` : ''} · ${humanStatus(o.ret.status)} · “${o.ret.reason}”</p></div>` : ''}
      ${o.issue ? html`<div class="card"><h2 class="h3">Problem report</h2><p class="m0">${humanStatus(o.issue.kind)} · ${inr(o.issue.amount_paise)} claimed${o.issue.credited_paise !== null && o.issue.credited_paise !== undefined ? ` · ${inr(o.issue.credited_paise)} credited${o.issue.charged_to ? ` (charged to ${humanStatus(o.issue.charged_to)})` : ''}` : ''} · ${humanStatus(o.issue.status)}</p></div>` : ''}
      ${
        o.refunds?.length
          ? html`<div class="card table-wrap"><h2 class="h3">Refunds to the shop</h2><table class="stack-sm"><thead><tr><th>Created</th><th>Reason</th><th class="num">Amount</th><th>Status</th></tr></thead>
        <tbody>${o.refunds.map((f) => html`<tr><td>${fmtDate(f.created_at)}</td><td>${f.reason}</td><td class="num">${inr(f.amount_paise)}</td><td>${f.status === 'sent' ? html`<span class="badge b-green">Sent</span> <small class="mono">${f.reference}</small>` : html`<a class="badge b-amber" href="/admin/refunds">Due</a>`}</td></tr>`)}</tbody></table></div>`
          : ''
      }
      ${
        o.status === 'placed' || o.status === 'accepted'
          ? html`<div class="card"><h2 class="h3">Cancel this order</h2><form method="post" action="/admin/orders/${o.id}/cancel" class="btn-row" data-confirm="Cancel order #${o.id}? Stock and credit are released and both sides notified.">${csrf(ctx)}
          <input name="reason" required minlength="5" maxlength="300" placeholder="Reason (shared with both sides)" aria-label="Cancellation reason"><button class="btn btn-danger btn-sm" type="submit">Cancel order</button></form></div>`
          : ''
      }
      ${
        o.status === 'shipped'
          ? html`<div class="card"><h2 class="h3">Confirm delivery</h2><form method="post" action="/admin/orders/${o.id}/deliver" class="btn-row" data-confirm="Mark order #${o.id} delivered? This schedules the brand payout.">${csrf(ctx)}
          <input name="proof" required minlength="5" maxlength="200" placeholder="How was it confirmed? e.g. courier POD" aria-label="Delivery proof"><button class="btn btn-ghost btn-sm" type="submit">Mark delivered</button></form></div>`
          : ''
      }
    </div>
    <aside class="stack sticky">
      <div class="card summary"><h2 class="h3">Shop side</h2>
        ${valueRows(o)}${taxRows(o)}${moneyRow('Invoice total', o.total_paise, 'total')}
        ${o.credited_paise ? moneyRow('Credit notes', -o.credited_paise) : ''}
        ${o.allocated_paise ? moneyRow('Received', -o.allocated_paise) : ''}
        ${o.refunded_paise ? moneyRow('Refunded / to refund', o.refunded_paise) : ''}
        ${moneyRow(o.payment_status === 'unpaid' ? 'Still due' : 'Balance', o.payment_status === 'unpaid' ? o.amountDue : 0, 'total')}
        <p class="mt-8 mb-0"><small>Payment: ${humanStatus(o.payment_status)}${o.due_at ? ` · due ${fmtDate(o.due_at)}` : ''}</small></p>
      </div>
      <div class="card summary"><h2 class="h3">Brand side</h2>
        ${moneyRow('Invoice total', o.total_paise)}
        ${moneyRow(`Commission ${pct(o.commission_bp)} + GST`, -(o.commission_paise + o.commission_gst_paise))}
        ${moneyRow('TCS + TDS', -(o.tcs_paise + o.tds_paise))}
        ${o.chargeback ? moneyRow('Credit note charged to brand', -o.chargeback) : ''}
        ${moneyRow('Brand payout', o.payout_status === 'void' ? 0 : o.payout_paise, 'total')}
        <p class="mt-8 mb-0"><small>Payout: ${humanStatus(o.payout_status)}</small></p>
      </div>
      <div class="card"><h2 class="h3">Ship to</h2><p class="m0">${o.retailer.shop_name}<br>${o.retailer.address}, ${o.retailer.city} ${o.retailer.pincode}<br>${o.retailer.owner || ''} ${o.retailer.phone ? html`· <a href="tel:+91${o.retailer.phone}">+91 ${o.retailer.phone}</a>` : ''}</p></div>
    </aside>
  </div>`;
}

export function adminUsers(ctx, { email, user, resetLink = '', minutes = 30 }) {
  return html`
  <div class="page-head"><div><h1>Users</h1><p>Look up an account to help with access. Verify the person first (WhatsApp from the registered mobile).</p></div></div>
  <form class="searchbar" method="get" action="/admin/users" role="search">
    <input type="search" name="email" value="${email}" placeholder="Registered email" aria-label="Registered email">
    <button class="btn btn-primary" type="submit">Find</button>
  </form>
  ${
    email && !user
      ? html`<div class="card">${emptyState('🙈', 'No account with that email', 'Check the spelling, or ask for the email they signed up with.')}</div>`
      : user
        ? html`<div class="card">
        <dl class="dl"><dt>Name</dt><dd>${user.name}</dd><dt>Email</dt><dd>${user.email}</dd><dt>Role</dt><dd>${{ retailer: 'Shop', brand: 'Brand', admin: 'Thokly ops' }[user.role] || user.role}</dd><dt>Mobile</dt><dd>${user.phone ? `+91 ${user.phone}` : '—'}</dd><dt>Joined</dt><dd>${fmtDate(user.created_at)}</dd></dl>
        ${
          resetLink
            ? html`<div class="notice info mt-12"><strong>One-time reset link</strong> (valid ${minutes} minutes, shown once). Send it only to the verified mobile number:<br><input id="resetlink" readonly value="${resetLink}" aria-label="Reset link" class="mt-8"><button class="btn btn-ghost btn-sm mt-8" type="button" data-copy="#resetlink">Copy link</button></div>`
            : html`<form method="post" action="/admin/users/${user.id}/reset-link" class="mt-12" data-confirm="Issue a password reset link for ${user.email}? Only do this after verifying the person.">${csrf(ctx)}<button class="btn btn-ghost" type="submit">Issue password reset link</button></form>`
        }
      </div>`
        : ''
  }`;
}

const ISSUE_KIND = { damaged: 'Damaged', short: 'Short delivery', wrong: 'Wrong items', not_received: 'Not received' };

export function adminIssues(ctx, { issues, status }) {
  return html`
  <div class="page-head"><div><h1>Delivery problems</h1><p>Payouts for these orders are on hold until you resolve them.</p></div></div>
  <nav class="tabs">${['open', 'credited', 'reshipped', 'rejected', 'all'].map((s) => html`<a href="/admin/issues?status=${s}" aria-current="${String(status === s)}">${s[0].toUpperCase() + s.slice(1)}</a>`)}</nav>
  ${
    issues.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Order</th><th>Shop / brand</th><th>Problem</th><th class="num">Claimed</th><th>Resolve</th></tr></thead>
    <tbody>${issues.map((i) => {
      const items = JSON.parse(i.items_json);
      return html`<tr>
        <td><a href="/admin/orders/${i.order_id}">#${i.order_id}</a><br><small>reported ${fmtDateTime(i.created_at)}</small></td>
        <td>${i.shop_name}, ${i.city}<br><small>${i.brand_name}</small>${issuePhotos(i)}</td>
        <td><strong>${ISSUE_KIND[i.kind]}</strong>: ${items.map((x) => `${x.qty} × ${x.name}`).join(', ')}<br><small>“${i.note}”</small></td>
        <td class="num">${inr(i.amount_paise)}${i.credited_paise !== null && i.credited_paise !== undefined ? html`<br><small>credited ${inr(i.credited_paise)}${i.charged_to ? ` · ${i.charged_to}` : ''}</small>` : ''}<br><small>payout ${inr(i.payout_status === 'void' ? 0 : i.payout_paise)} · ${i.payout_hold ? 'On hold' : humanStatus(i.payout_status)}</small></td>
        <td>${
          i.status === 'open'
            ? html`<form method="post" action="/admin/issues/${i.id}/resolve" class="stack">${csrf(ctx)}
            <select name="action" aria-label="Resolution"><option value="credit">Credit note to shop</option><option value="reship">Brand reships</option><option value="reject">Reject report</option></select>
            <select name="charge_to" aria-label="Who bears the cost"><option value="brand">Charge the brand (packing/wrong item)</option><option value="thokly">Thokly absorbs (courier damage)</option></select>
            <input name="amount" inputmode="decimal" placeholder="Credit ₹ (default: full claim)" aria-label="Credit amount in rupees">
            <input name="note" maxlength="300" placeholder="Note to both sides" aria-label="Note">
            <button class="btn btn-primary btn-sm" type="submit">Resolve</button></form>`
            : html`<span class="badge b-gray">${humanStatus(i.status)}${i.charged_to ? ` · ${humanStatus(i.charged_to)}` : ''}</span>${i.admin_note ? html`<br><small>${i.admin_note}</small>` : ''}`
        }</td></tr>`;
    })}</tbody></table></div>`
      : html`<div class="card">${emptyState('📦', 'No problems here', 'Delivery problems reported by shops show up here.')}</div>`
  }`;
}

export function adminCollections(ctx, { rows, page = 1, per = 50 }) {
  const today = istDateInput(clock.now());
  const pages = Math.max(1, Math.ceil(rows.length / per));
  const shown = rows.slice((page - 1) * per, page * per);
  return html`
  <div class="page-head"><div><h1>Collections</h1><p>Shops with money due on issued invoices, most overdue first. Part payments are applied to the oldest invoice.${rows.length > per ? ` Showing ${(page - 1) * per + 1}–${(page - 1) * per + shown.length} of ${rows.length} shops.` : ''}</p></div></div>
  ${
    rows.length
      ? shown.map(
          (r) => html`<div class="card">
      <div class="card-head"><h2 class="h3"><a href="/admin/retailers/${r.id}">${r.shop_name}</a> <small class="muted">${r.city}</small></h2><strong>${inr(r.due)}</strong></div>
      <p class="m0">${r.overdue ? html`<span class="late">${inr(r.overdue)} overdue · ${r.daysLate} day${r.daysLate === 1 ? '' : 's'} late</span> · ` : ''}${r.owner} · <a href="tel:+91${r.phone}">Call +91 ${r.phone}</a> · <a href="https://wa.me/91${r.phone}" target="_blank" rel="noopener noreferrer">WhatsApp</a>${r.last_payment ? ` · last payment ${fmtDate(r.last_payment)}` : ''}</p>
      ${r.promise_date ? html`<p class="m0 mt-8">${r.promise_date < today ? html`<span class="badge b-red">Promise broken: was due ${fmtDate(r.promise_date)}</span>` : html`<span class="badge b-blue">Promised to pay by ${fmtDate(r.promise_date)}</span>`} ${r.promise_note || ''}</p>` : ''}
      <div class="split mt-12">
        <form method="post" action="/admin/collections/${r.id}/payment" class="stack" data-confirm="Record this payment for ${r.shop_name}?">${csrf(ctx)}
          <div class="grid-2">
            <div class="field"><label for="amt-${r.id}">Amount received (₹)</label><input id="amt-${r.id}" name="amount" required inputmode="decimal"></div>
            <div class="field"><label for="method-${r.id}">Method</label><select id="method-${r.id}" name="method"><option value="neft">NEFT/RTGS</option><option value="upi">UPI</option><option value="imps">IMPS</option><option value="cheque">Cheque</option><option value="cash">Cash</option></select></div>
          </div>
          <div class="grid-2">
            <div class="field"><label for="ref-${r.id}">UTR / reference</label><input id="ref-${r.id}" name="reference" maxlength="60"></div>
            <div class="field"><label for="on-${r.id}">Received on</label><input id="on-${r.id}" type="date" name="received_on" value="${today}" max="${today}"></div>
          </div>
          <button class="btn btn-primary btn-sm" type="submit">Record payment</button>
        </form>
        <form method="post" action="/admin/collections/${r.id}/promise" class="stack">${csrf(ctx)}
          <div class="field"><label for="pd-${r.id}">Promise to pay by</label><input id="pd-${r.id}" type="date" name="date" min="${today}" value="${r.promise_date && r.promise_date >= today ? r.promise_date : ''}"></div>
          <div class="field"><label for="pn-${r.id}">Note</label><input id="pn-${r.id}" name="note" maxlength="200" value="${r.promise_note || ''}" placeholder="e.g. ₹3,000 now, rest on Friday"></div>
          <button class="btn btn-ghost btn-sm" type="submit">Save promise</button>
        </form>
      </div>
    </div>`,
        )
      : html`<div class="card">${emptyState('🎉', 'Nothing to collect', 'No shop owes money on issued invoices.')}</div>`
  }
  ${pages > 1 ? html`<nav class="pagination" aria-label="Pages">${page > 1 ? html`<a class="btn btn-ghost btn-sm" href="/admin/collections?page=${page - 1}">${icon('arrow-left', { size: 15 })} More overdue</a>` : ''}<span class="btn btn-sm muted">Page ${page} of ${pages}</span>${page < pages ? html`<a class="btn btn-ghost btn-sm" href="/admin/collections?page=${page + 1}">Next ${icon('arrow-right', { size: 15 })}</a>` : ''}</nav>` : ''}`;
}

export function adminPicks(ctx, { picks, values = {}, error = '' }) {
  const v = (k) => (values[k] !== undefined ? values[k] : '');
  return html`
  <div class="page-head"><div><h1>Seasonal picks</h1><p>Curated product lists shown at the top of Discover: festivals, price points, themes.</p></div></div>
  <div class="layout-2">
    <div class="stack">${
      picks.length
        ? picks.map((k) => html`<div class="card"><div class="card-head"><h2 class="h3">${k.title}</h2>${k.active ? html`<span class="badge b-green">Live</span>` : html`<span class="badge b-gray">Hidden</span>`}</div><p class="m0">${k.product_count} products${k.arrive_by ? ` · in store by ${fmtDate(k.arrive_by)}` : ''} · <a href="/picks/${k.slug}">/picks/${k.slug}</a></p></div>`)
        : html`<div class="card">${emptyState('🎁', 'No picks yet', 'Create one for the next festival season.')}</div>`
    }</div>
    <aside class="card">
      <h2 class="h3">New pick</h2>
      ${error ? html`<div class="flash flash-error" role="alert">${error}</div>` : ''}
      <form method="post" action="/admin/picks">${csrf(ctx)}
        <div class="field"><label for="pk-title">Title</label><input id="pk-title" name="title" required maxlength="80" value="${v('title')}" placeholder="Diwali gifting"></div>
        <div class="field"><label for="pk-desc">Description</label><input id="pk-desc" name="description" maxlength="300" value="${v('description')}"></div>
        <div class="field"><label for="pk-date">In store by (optional)</label><input id="pk-date" type="date" name="arrive_by" value="${v('arrive_by')}"></div>
        <div class="field"><label for="pk-products">Products</label><textarea id="pk-products" name="products" required placeholder="#12&#10;IL-CUS-16">${v('products')}</textarea><div class="hint">One per line: product number (#12) or SKU.</div></div>
        <div class="field"><label class="check"><input type="checkbox" name="active" value="1" checked> Show on Discover</label></div>
        <button class="btn btn-primary" type="submit">Save pick</button>
      </form>
    </aside>
  </div>`;
}

export function adminRefunds(ctx, { refunds, status }) {
  const due = refunds.filter((f) => f.status === 'due').reduce((s, f) => s + f.amount_paise, 0);
  return html`
  <div class="page-head"><div><h1>Refunds to shops</h1><p>Money Thokly owes shops: cancelled paid orders, credit notes beyond what was owed. Send by bank transfer, then record the UTR.</p></div>${status === 'due' && due ? html`<strong>${inr(due)} due</strong>` : ''}</div>
  <nav class="tabs">${['due', 'sent', 'all'].map((s) => html`<a href="/admin/refunds?status=${s}" aria-current="${String(status === s)}">${{ due: 'To send', sent: 'Sent', all: 'All' }[s]}</a>`)}</nav>
  ${
    refunds.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Order</th><th>Shop</th><th>Reason</th><th class="num">Amount</th><th>Status</th></tr></thead>
    <tbody>${refunds.map(
      (f) => html`<tr>
      <td data-label="Order"><span><a href="/admin/orders/${f.order_id}">#${f.order_id}</a> <small>${fmtDate(f.created_at)}</small></span></td>
      <td data-label="Shop"><span><a href="/admin/retailers/${f.retailer_id}">${f.shop_name}</a>, ${f.city}${f.phone ? html`<br><small><a href="tel:+91${f.phone}">+91 ${f.phone}</a></small>` : ''}<br>${
        f.refund_upi || f.refund_account_no
          ? html`<small class="mono">${f.refund_upi ? `UPI ${f.refund_upi}` : ''}${f.refund_upi && f.refund_account_no ? ' · ' : ''}${f.refund_account_no ? `${f.refund_account_name} A/c ${f.refund_account_no} ${f.refund_ifsc}` : ''}</small><br><small class="muted">updated ${fmtDate(f.refund_updated_at)}</small>`
          : html`<span class="badge b-amber">No refund details yet: ask the shop</span>`
      }</span></td>
      <td data-label="Reason">${f.reason}</td>
      <td data-label="Amount" class="num"><strong>${inr(f.amount_paise)}</strong></td>
      <td data-label="Refund">${
        f.status === 'sent'
          ? html`<span class="badge b-green">Sent ${fmtDate(f.sent_at)}</span><br><small class="mono">${f.reference}</small>`
          : html`<form method="post" action="/admin/refunds/${f.id}/sent" class="btn-row" data-confirm="Record refund of ${inr(f.amount_paise)} to ${f.shop_name}?">${csrf(ctx)}<input name="reference" required minlength="4" maxlength="60" placeholder="Bank UTR" class="w-180" aria-label="Refund UTR for order #${f.order_id}"><button class="btn btn-primary btn-sm" type="submit">Mark sent</button></form>`
      }</td>
    </tr>`,
    )}</tbody></table></div>`
      : html`<div class="card">${emptyState('🧾', status === 'due' ? 'No refunds due' : 'Nothing here', 'Refunds appear when a paid order is cancelled or a credit note exceeds what the shop owed.')}</div>`
  }`;
}

/** Payments shops say they made: confirm against the bank statement, or reject with a reason. */
export function adminPaymentClaims(ctx, { claims }) {
  return html`
  <div class="page-head"><div><h1>Payments reported by shops</h1><p>Find each UTR in the bank statement. Confirming records the payment with the date the shop paid. A report protects the shop from overdue notices and auto-cancellation for 3 days.</p></div></div>
  ${
    claims.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>When</th><th>Shop</th><th>For</th><th class="num">Amount</th><th class="num">Open now</th><th>Payment</th><th>Decision</th></tr></thead>
    <tbody>${claims.map(
      (c) => html`<tr>
      <td><span>${fmtDateTime(c.created_at)}</span></td>
      <td><span><a href="/admin/retailers/${c.retailer_id}">${c.shop_name}</a> <small class="muted">· ${c.city}${c.phone ? ` · ${c.phone}` : ''}</small></span></td>
      <td>${
        c.checkoutOrders?.length
          ? html`Orders ${c.checkoutOrders.map((x, i) => html`${i ? ', ' : ''}<a href="/admin/orders/${x.id}">#${x.id}</a>`)}<br><small>one payment for one checkout</small>`
          : c.order_id
            ? html`<a href="/admin/orders/${c.order_id}">Order #${c.order_id}</a>${c.order_status === 'cancelled' || c.order_status === 'declined' ? html` <span class="badge b-red">${humanStatus(c.order_status)}</span><br><small>paid after it closed: confirming refunds it</small>` : ''}`
            : 'All dues (oldest first)'
      }</td>
      <td class="num"><strong>${inr(c.amount_paise)}</strong></td>
      <td class="num">${c.checkoutOrders?.length ? inr(c.checkoutOrders.reduce((s, x) => s + x.due, 0)) : c.order_id ? (c.payment_status === 'unpaid' ? inr(c.order_due) : humanStatus(c.payment_status)) : inr(c.accountDue)}</td>
      <td><span class="mono">${c.method.toUpperCase()} ${c.reference}</span><br><small>paid ${fmtDate(`${c.paid_on}T12:00:00+05:30`)}</small>${c.duplicate ? html`<br><span class="badge b-red">UTR already ${c.duplicate.amount_paise ? 'recorded' : 'reported'} for ${c.duplicate.shop_name}</span>` : ''}</td>
      <td>${
        c.status === 'pending'
          ? html`<div class="stack">
          <form method="post" action="/admin/payment-claims/${c.id}/confirm" class="btn-row" data-confirm="Confirm ${inr(c.amount_paise)} from ${c.shop_name} (${c.reference}) is in the bank?">${csrf(ctx)}<label class="sr-only" for="bank${c.id}">Date credited in the bank</label><input id="bank${c.id}" type="date" name="received_on" required value="${c.paid_on}" class="w-150" title="Date the money reached the bank (as on the statement)"><button class="btn btn-primary btn-sm" type="submit">Confirm received</button></form>
          <form method="post" action="/admin/payment-claims/${c.id}/reject" class="btn-row">${csrf(ctx)}<input name="note" required minlength="5" maxlength="300" placeholder="Why (shown to the shop)" aria-label="Reason for rejecting the report from ${c.shop_name}"><button class="btn btn-ghost btn-sm" type="submit">Reject</button></form></div>`
          : html`<span class="badge ${c.status === 'confirmed' ? 'b-green' : 'b-gray'}">${humanStatus(c.status)}</span>${c.decision_note ? html`<br><small>${c.decision_note}</small>` : ''}`
      }</td></tr>`,
    )}</tbody></table></div>`
      : html`<div class="card">${emptyState('wallet', 'Nothing to check', 'When a shop reports a UPI or bank payment, it shows up here.')}</div>`
  }`;
}

/** Brands: who is live, and whose bank account still needs the ₹1 penny-drop check before money can go out. */
export function adminBrands(ctx, { brands }) {
  const label = { approved: ['b-green', 'Live'], pending: ['b-amber', 'KYC pending'], rejected: ['b-red', 'Rejected'] };
  return html`
  <div class="page-head"><div><h1>Brands</h1><p>Verify each brand's bank account with a ₹1 transfer before its first payout. A changed account must be verified again.</p><p class="hint">Before marking a penny-drop matched, compare the account holder the bank returns with the <strong>legal name on the GST portal for the brand's GSTIN</strong>, not just the name the brand typed. A recent legal-name change is flagged below and resets verification.</p></div></div>
  ${
    brands.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Brand</th><th>Status</th><th class="num">Live products</th><th class="num">Orders</th><th>Payout bank account</th></tr></thead>
    <tbody>${brands.map((b) => {
      const [cls, text] = b.suspended_at ? ['b-red', 'Suspended'] : label[b.status] || ['b-gray', humanStatus(b.status)];
      return html`<tr>
      <td><span><strong>${b.name}</strong> <small class="muted">· ${b.city}</small><br><small class="mono">${b.gstin}</small><br><small>${b.email}${b.phone ? ` · ${b.phone}` : ''}</small></span></td>
      <td><span class="badge ${cls}">${text}</span>${b.status === 'approved' ? html`<br><a href="/brands/${b.slug}"><small>Public page</small></a>` : ''}${b.legal_name ? html`<br><small>Legal: ${b.legal_name}</small>` : ''}${b.legal_changed_at ? html`<br><span class="badge b-amber">Legal name changed ${fmtDate(b.legal_changed_at)}</span>` : ''}${b.open_orders ? html`<br><small>${b.open_orders} open order${b.open_orders === 1 ? '' : 's'}: <a href="/admin/orders?q=${encodeURIComponent(b.name)}">review</a></small>` : ''}${
        b.suspended_at
          ? html`<form method="post" action="/admin/brands/${b.id}/reinstate" class="mt-8" data-confirm="Reinstate ${b.name}? It goes live again and its held payouts are released.">${csrf(ctx)}<button class="btn btn-ghost btn-sm" type="submit">Reinstate</button></form>`
          : b.status === 'approved'
            ? html`<form method="post" action="/admin/brands/${b.id}/suspend" class="btn-row mt-8" data-confirm="Suspend ${b.name}? It is signed out, cannot log in, its products are hidden and its payouts are held. Open orders stay for you to handle.">${csrf(ctx)}<input name="reason" required minlength="5" maxlength="300" placeholder="Reason" class="w-150" aria-label="Reason for suspending ${b.name}"><button class="btn btn-danger btn-sm" type="submit">Suspend</button></form>`
            : ''
      }</td>
      <td class="num">${b.live_products}</td>
      <td class="num">${b.orders}</td>
      <td>${
        !b.bank_account_no
          ? html`<span class="badge b-gray">Not added yet</span>`
          : html`<span>${b.bank_holder}<br><span class="mono">A/c ${b.bank_account_no} · ${b.bank_ifsc}</span><br>${
              b.bank_verified_at
                ? html`<span class="badge b-green">Verified ${fmtDate(b.bank_verified_at)}</span>`
                : html`<form method="post" action="/admin/brands/${b.id}/verify-bank" data-confirm="Confirm the ₹1 penny-drop to A/c ••••${String(b.bank_account_no).slice(-4)} matched the holder name ${b.bank_holder}?">${csrf(ctx)}<input type="hidden" name="bank_updated_at" value="${b.bank_updated_at || ''}"><input type="hidden" name="back" value="/admin/brands"><button class="btn btn-primary btn-sm" type="submit">Penny-drop matched: mark verified</button></form>`
            }</span>`
      }</td></tr>`;
    })}</tbody></table></div>`
      : html`<div class="card">${emptyState('store', 'No brands yet', 'Brands appear here when they sign up.')}</div>`
  }`;
}

/** Thokly's monthly commission invoices to brands (issued automatically on the 1st by the daily jobs). */
export function adminCommissionInvoices(ctx, { invoices, lastMonth }) {
  return html`
  <div class="page-head"><div><h1>Commission invoices</h1><p>Issued automatically for the previous month when the daily jobs run on the 1st. Send the month's list to your CA with GSTR-8.</p></div>
    <form method="post" action="/admin/commission-invoices">${csrf(ctx)}<input type="hidden" name="month" value="${lastMonth}"><button class="btn btn-ghost btn-sm" type="submit">Issue ${monthLabel(lastMonth)} now</button></form></div>
  ${
    invoices.length
      ? html`<div class="card table-wrap"><table class="stack-sm">
    <thead><tr><th>Invoice</th><th>Month</th><th>Brand</th><th class="num">Commission</th><th class="num">GST</th><th class="num">Total</th></tr></thead>
    <tbody>${invoices.map(
      (c) => html`<tr><td><a class="mono" href="/admin/commission-invoices/${c.id}">${c.invoice_no}</a></td><td data-label="Month">${monthLabel(c.month)}</td>
      <td data-label="Brand"><span>${c.brand_name} <small class="mono muted">${c.brand_gstin}</small></span></td>
      <td class="num" data-label="Commission">${inr(c.taxable_paise)}</td><td class="num" data-label="GST">${inr(c.cgst_paise + c.sgst_paise + c.igst_paise)}</td><td class="num" data-label="Total">${inr(c.total_paise)}</td></tr>`,
    )}</tbody></table></div>`
      : html`<div class="card">${emptyState('receipt', 'No commission invoices yet', 'They are issued on the 1st of each month for the month before.')}</div>`
  }`;
}

/** One shop, for ops: who they are, what they owe, what they ordered, and what happened. */
export function adminShop(ctx, { r, credit, st, orders, claims, refunds, payments, history }) {
  const now = new Date().toISOString();
  return html`
  <a class="backlink" href="/admin/retailers">${icon('arrow-left', { size: 15 })} Retailers</a>
  <div class="page-head"><div><h1>${r.shop_name}</h1><p>${r.shop_type} · ${r.city}, ${stateName(r.state_code)} · joined ${fmtDate(r.joined_at)}</p></div>
    <div class="btn-row">${kycBadge(r.kyc_status)}${r.kyc_checks_done === 0 ? html`<span class="badge b-amber">KYC checks not all done</span>` : ''}${r.suspended_at ? html`<span class="badge b-red">Suspended ${fmtDate(r.suspended_at)}</span><form method="post" action="/admin/retailers/${r.id}/reinstate" data-confirm="Reinstate ${r.shop_name}? It keeps its Net 60 limit and KYC checks, exactly as before.">${csrf(ctx)}<button class="btn btn-ghost btn-sm" type="submit">Reinstate</button></form>` : html`<form method="post" action="/admin/retailers/${r.id}/suspend" class="btn-row" data-confirm="Suspend ${r.shop_name}? It is signed out and cannot log in until reinstated. Its limit and KYC checks are kept.">${csrf(ctx)}<input name="reason" required minlength="5" maxlength="300" placeholder="Reason" class="w-180" aria-label="Reason for suspending ${r.shop_name}"><button class="btn btn-danger btn-sm" type="submit">Suspend</button></form>`}</div></div>
  <div class="layout-side">
    <aside class="card stack">
      <h2 class="h3">Contact</h2>
      <dl class="dl">
        <dt>Owner</dt><dd>${r.owner}</dd>
        <dt>Mobile</dt><dd>${r.phone ? html`<a href="tel:+91${r.phone}">+91 ${r.phone}</a> · <a href="https://wa.me/91${r.phone}" target="_blank" rel="noopener noreferrer">WhatsApp</a>` : '—'}${r.wa_opt_in ? html` <small class="muted">(updates on)</small>` : ''}</dd>
        <dt>Email</dt><dd>${r.email}</dd>
        <dt>${r.gstin ? 'GSTIN' : 'Udyam'}</dt><dd class="mono">${r.gstin || r.udyam}</dd>
        <dt>Address</dt><dd>${r.address}, ${r.city} ${r.pincode}</dd>
        <dt>Refunds to</dt><dd>${r.refund_upi || r.refund_account_no ? html`<span class="mono">${r.refund_upi ? `UPI ${r.refund_upi}` : ''}${r.refund_upi && r.refund_account_no ? ' · ' : ''}${r.refund_account_no ? `${r.refund_account_name} ${r.refund_account_no} ${r.refund_ifsc}` : ''}</span>` : html`<span class="muted">Not added</span>`}</dd>
        <dt>Terms</dt><dd>${r.terms_version ? `v${r.terms_version}, ${fmtDate(r.terms_accepted_at)}` : '—'}${r.credit_terms_accepted_at ? html`<br><small>Credit terms ${fmtDate(r.credit_terms_accepted_at)}</small>` : ''}</dd>
        ${r.kyc_note ? html`<dt>KYC note</dt><dd>${r.kyc_note}</dd>` : ''}
        ${r.promise_date ? html`<dt>Promised to pay</dt><dd>${fmtDate(r.promise_date)}${r.promise_note ? ` · ${r.promise_note}` : ''}</dd>` : ''}
      </dl>
    </aside>
    <div class="stack">
      <div class="kpis">
        <div class="kpi"><div class="label">Net 60 limit</div><div class="value">${inrShort(credit.limit)}</div><div class="sub">${inrShort(credit.available)} available</div></div>
        <div class="kpi"><div class="label">Outstanding</div><div class="value">${inrShort(credit.outstanding)}</div></div>
        <div class="kpi ${credit.overdueForCredit ? 'alert' : ''}"><div class="label">Overdue</div><div class="value">${inrShort(credit.overdueForCredit)}</div>${credit.overdueForCredit && !credit.overdueAmount ? html`<div class="sub">payment report pending</div>` : ''}</div>
        <div class="kpi"><div class="label">Statement balance</div><div class="value">${inrShort(st.balance)}</div><div class="sub"><a href="/admin/retailers/${r.id}/statement.csv">Download CSV</a></div></div>
      </div>
      <div class="card table-wrap"><div class="card-head"><h2 class="h3">Orders</h2><small>latest ${orders.length}</small></div>
        ${
          orders.length
            ? html`<table class="stack-sm"><thead><tr><th>Order</th><th>Brand</th><th>Placed</th><th>Status</th><th>Payment</th><th class="num">Total</th></tr></thead><tbody>
          ${orders.map((o) => html`<tr class="rowlink"><td><a href="/admin/orders/${o.id}">#${o.id}</a></td><td>${o.brand_name}</td><td>${fmtDate(o.placed_at)}</td><td>${statusBadge(o.status)}</td><td>${o.terms === 'net60' ? paymentBadge(o, now) : html`<span class="badge b-gray">${o.payment_status === 'paid' ? 'Paid' : o.refund_due ? 'Refund due' : humanStatus(o.payment_status)}</span>`}</td><td class="num">${inr(o.total_paise)}</td></tr>`)}</tbody></table>`
            : emptyState('package', 'No orders yet', 'Orders appear here once the shop checks out.')
        }</div>
      <div class="split">
        <div class="card table-wrap"><h2 class="h3">Payments</h2>
          ${payments.length ? html`<table class="stack-sm"><tbody>${payments.map((p) => html`<tr><td>${fmtDate(`${p.received_on}T12:00:00+05:30`)}</td><td class="mono">${p.method.toUpperCase()} ${p.reference || ''}</td><td class="num">${inr(p.amount_paise)}</td></tr>`)}</tbody></table>` : html`<p class="muted m0">None yet.</p>`}
          ${claims.length ? html`<h3 class="h3 mt-12">Payment reports</h3><table class="stack-sm"><tbody>${claims.map((c) => html`<tr><td>${fmtDate(c.created_at)}</td><td class="mono">${c.reference}</td><td class="num">${inr(c.amount_paise)}</td><td><span class="badge ${c.status === 'pending' ? 'b-amber' : c.status === 'confirmed' ? 'b-green' : 'b-gray'}">${humanStatus(c.status)}</span></td></tr>`)}</tbody></table>` : ''}
        </div>
        <div class="card table-wrap"><h2 class="h3">Refunds</h2>
          ${refunds.length ? html`<table class="stack-sm"><tbody>${refunds.map((f) => html`<tr><td><a href="/admin/orders/${f.order_id}">#${f.order_id}</a></td><td>${f.reason}</td><td class="num">${inr(f.amount_paise)}</td><td><span class="badge ${f.status === 'due' ? 'b-amber' : 'b-green'}">${f.status === 'due' ? 'To send' : 'Sent'}</span></td></tr>`)}</tbody></table>` : html`<p class="muted m0">None.</p>`}
        </div>
      </div>
      <div class="card table-wrap"><h2 class="h3">History</h2>
        ${history.length ? html`<table><caption class="sr-only">History</caption><tbody>${history.map((a) => html`<tr><td><span>${humanStatus(a.action)} ${a.entity === 'order' ? html`<a href="/admin/orders/${a.entity_id}">order #${a.entity_id}</a>` : ''}</span><br><small class="muted">${fmtDateTime(a.created_at)} · ${a.email || 'system'}</small></td></tr>`)}</tbody></table>` : html`<p class="muted m0">Nothing yet.</p>`}
      </div>
    </div>
  </div>`;
}
