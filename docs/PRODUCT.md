# Thokly — Product Spec (v1)

> Working name. "Thok" (थोक) = wholesale.
> One line: **Independent Indian shops buy from small brands with low minimums, 60 days to pay, and free returns on the first order. Brands reach hundreds of shops without a sales team and get paid on delivery, never chasing money.**

Model reference: Faire (US/EU wholesale marketplace). Nobody runs this model for curated indie brands in India; Udaan and IndiaMART serve mass-market wholesale.

---

## 1. Who it is for

| Side | Who | Today's pain |
|---|---|---|
| **Retailer** (buyer) | Gift shops, boutiques, home-décor stores, concept stores, cafés with retail shelves, pharmacies/wellness stores in tier-1/2 cities | Finding new brands means trade fairs, wholesale-market trips or Instagram DMs. Brands demand ₹25k–₹50k minimums and advance payment. Unsold stock risk sits with the shop. |
| **Brand** (seller) | Small D2C/Instagram/Shopify brands (₹10L–₹10Cr revenue): textiles, décor, gourmet food, beauty, stationery, toys | No offline sales team, distributors take 30–40%, and shops pay late (60–120 days) or not at all. |
| **Thokly** (platform) | Ops, credit and risk team | Takes the credit risk in exchange for commission. |

## 2. Why people will use it

**Retailers:**
1. **Low minimums.** The brand sets a minimum, which Thokly caps at ₹25,000 per brand. Most are ₹2,000–₹7,500.
2. **Net 60.** Stock arrives, the shop sells it, and pays 60 days after shipment.
3. **Free returns on the first order with any brand** (within 60 days of delivery), so trying something new carries no risk.
4. **One place.** Discovery, ordering, GST invoices, tracking and dues are all on one screen.
5. **Margin shown up front.** Every product shows MRP, landed cost (incl. GST) and the retailer's margin %.

**Brands:**
1. **New shops without a sales team.**
2. **Paid on delivery by Thokly**, whether or not the shop has paid yet. No chasing.
3. **Free listing.** A commission is charged only when an order arrives.
4. **0% commission on "Thokly Direct"** orders from shops the brand brings in through its own referral link. This turns the brand's existing retailers into a growth loop.
5. **Data:** which product sells in which city.

## 3. Core loop

```
Brand lists products ─► Retailer discovers (search/filter/margin) ─► Cart (per-brand minimums)
   ─► Checkout (Pay now via UPI  |  Net 60 within credit limit)
   ─► Brand accepts ─► Brand ships (GST invoice issued at dispatch, Net-60 clock starts)
   ─► Delivered (retailer confirms, or auto after 14 days) ─► Brand payout becomes eligible
   ─► Retailer pays by due date ─► credit limit grows ─► reorders
```

## 4. Rules (v1 defaults, all in `src/config.js`)

| Rule | Value | Why |
|---|---|---|
| Commission (marketplace order) | **15%** of taxable value | Faire-like and covers credit cost, defaults and returns |
| Commission (Thokly Direct + Pay now) | **0%** | Supply-side growth loop: shops the brand brought itself |
| Commission (Thokly Direct + Net 60) | **3%** | Thokly still funds 60 days of credit; covers the cost of capital |
| GST on commission | 18% (Thokly invoices the brand; the brand can claim ITC) | |
| TCS under GST s.52 (e-commerce operator) | **0.5%** of net taxable value | Rate since 10-Jul-2024 |
| TDS under Income-tax s.194-O | **0.1%** of gross amount (excl. GST) | Rate since 1-Oct-2024 |
| Net terms | 60 days from **shipment** | Due date is fixed and doesn't depend on delivery confirmation |
| Credit limit at approval | ₹25,000 (GST-registered) / ₹10,000 (no GSTIN, Udyam/shop proof) | Small shops below the GST threshold are real customers |
| Credit growth | +10% after an on-time payment of at least ₹5,000 and 20% of the limit (counting only the on-time part), with nothing late in the payment and nothing overdue after it, at most once per 30 days, capped at ₹2,00,000. Withdrawn if a later credit note (e.g. a full free return) takes that payment, net of credit notes, below the threshold; an admin-set limit supersedes earlier increases | Rewards good payers without allowing farming with tiny orders, lump sums that clear late invoices, or pay-then-return |
| Credit notes and refunds | A credit note (return or problem) never exceeds what is still uncredited on the invoice, and the same units can't be both reported and returned. Money already paid beyond the new balance first pays the shop's other open invoices (oldest first); only the rest is refunded | Refunds go to an ops queue (UTR recorded); the shop sees "on its way" until it is sent |
| Overdue invoice | Net 60 frozen until cleared; Pay now still allowed | |
| Brand minimum order | ₹1,000 – ₹25,000, set by the brand | |
| Free returns | First order with a brand (not Direct), until the Net 60 due date (Pay now: 60 days from delivery), unopened and resaleable, one request per order. Pay now: only once the shop is verified (the refund is paid to its bank). Returning the whole order also credits the freight and its GST; a part return credits goods only | Thokly funds it and the brand keeps its full payout. A pending return pauses "overdue" |
| Delivery problems | Damaged, short or wrong items within 72 h of delivery ("Received, but something's wrong" confirms delivery and opens the form); "not received" after 7 days in transit | The payout is held until ops resolves it as a credit note (charged to the brand or Thokly) or a rejection; for a reship, until the brand records the replacement's courier and tracking number. A credit charged to the brand is deducted from that order's payout, never more than the payout; Thokly covers any rest ("covered by Thokly" in the sales register) |
| "I've paid" | A shop reports a UPI / bank payment (amount, UTR, date) on the order or account page; ops confirms it against the bank from "Payments reported", recorded with the date the shop paid | For up to 3 days a pending report keeps a Pay-now order from auto-cancelling and its invoices out of "overdue"; money for an order already cancelled goes to the refunds queue in full |
| Payment reminders | Due in 7 days, due tomorrow/today, overdue, then 3, 7, 15 and 30 days late (only the latest step is sent); at 30 days ops is asked to call | Collections keep going after the first notice without spamming |
| KYC approval | Ops ticks: legal name matches the GST portal/Udyam, address matches the registration, owner reached on the registered mobile. Without all three the limit is capped at ₹10,000. Rejection needs a reason, shown to the shop | A valid GSTIN alone can belong to someone else |
| Brand payout timing | Within 7 days of delivery, after the 72 h problem window | One promise everywhere; payouts never need clawbacks |
| Unaccepted orders | Auto-cancelled after 48 h; the shop may cancel if dispatch is 2 days late | Credit and stock never stay locked |
| Provisional Net 60 | Shops in verification: ₹10,000 (GSTIN) / ₹5,000 (Udyam) | Orders are held, invisible to brands, until approval; cancelled after 72 h if not verified |
| Auto-delivery | 14 days after shipment, if not confirmed | Payouts don't stall |
| E-way bill | Required before dispatch when the consignment value (taxable goods, excluding exempt lines and untaxed freight) exceeds ₹50,000 | GST Rule 138 |
| E-invoicing | Only for tax invoices from regular-scheme brands that opted in, to GST-registered shops. The brand accepts the order, reserves the invoice number ("Get invoice number"), generates the IRN for it, then dispatches by pasting the IRP response (or the signed QR code). The signed QR is printed on the invoice (Rule 48(4)); its IRN, invoice number, GSTINs and value must match. IRN and ack no. must be unique. If an order with a reserved number is closed, the brand is told to record the number as cancelled and cancel the IRN within 24 hours | The IRN and QR must belong to the printed document |
| Invoice address | A pickup / business address with PIN is required before the first invoice | Rule 46 |
| GST scheme changes | Blocked while placed/accepted orders exist; each order keeps the scheme it was priced under | A bill of supply can never carry GST |
| Commission invoices | Monthly, only for months that have ended; GST equals the sum of GST deducted per order; parties are frozen at issue | ITC matches what was deducted |
| GST rates allowed | 0%, 3%, 5%, 18%, 40% | Post GST 2.0 (22-Sep-2025) slabs, plus 3% for jewellery |

## 5. Money flow (worked example)

A retailer in Pune (Maharashtra, 27) orders 20 block-print cushion covers from a Jaipur brand (Rajasthan, 08). Wholesale is ₹350 each, GST 5%, MRP ₹799.

| Line | Amount |
|---|---|
| Taxable value (20 × ₹350) | ₹7,000 |
| IGST 5% (inter-state) | ₹350 |
| **Retailer pays (by day 60 after shipment)** | **₹7,350** |
| Commission 15% | − ₹1,050 |
| GST on commission 18% | − ₹189 |
| TCS 0.5% | − ₹35 |
| TDS 0.1% | − ₹7 |
| **Brand payout (on delivery)** | **₹6,069** |
| Retailer margin per piece | (₹799 − ₹367.50) / ₹799 = **54%** |

If both parties were in the same state, the tax would split as CGST 2.5% + SGST 2.5%.

**Unit economics (target):** 15% take, minus ~2% cost of capital for 60 days, ~1.5% bad debt, ~1% returns and ~0.5% payments/ops, gives **~10% contribution on GMV**.

## 6. India-specific decisions (what we do differently)

1. **GSTIN is optional for retailers.** Many shops are below the ₹40L threshold. Without a GSTIN we take a Udyam number or shop proof and give a lower starting limit; invoices go out without buyer GSTIN (no ITC).
2. **GSTIN validated with its checksum.** The state is derived from the first two digits. Mismatched state codes are rejected.
3. **Place of supply decides CGST+SGST vs IGST**, using the brand state and the retailer's shipping state.
4. **The invoice number is issued at dispatch, not at order time.** It's ≤16 characters, unique per financial year and per brand (`TC/2627/00001`: "T" + the brand's base-36 id), as GST rules require. The invoice is frozen as a snapshot at dispatch.
9. **The right document type:** tax invoice; a bill of supply for composition brands or all-exempt orders; an invoice-cum-bill of supply for mixed supplies to unregistered shops. Each shows UQC, place of supply, copy markings and a signatory line.
10. **Freight is part of the composite supply.** It is taxed at the principal item's rate. Commission is charged on goods only.
11. **TCS is collected only on taxable supplies,** not nil-rated or exempt lines. A composition brand's goods are taxable supplies (no GST on the bill of supply), so TCS applies to their full value and they count towards the ₹50,000 e-way bill threshold. A GSTR-8 extract is available to ops.
11a. **Registers are rate-wise:** the shop's purchase register and the brand's sales register have one row per invoice and GST rate (freight under the rate it was taxed at), with invoice-level amounts on the first row only so columns sum correctly. Months are by invoice date, for the registers, GSTR-8 and commission invoices alike. An invoice dated in an earlier month but dispatched in this one (an e-invoice number reserved before month-end) is listed as a flagged row, outside this month's totals.
11c. **GSTR-1 working for brands:** besides the sales register (Table 4 B2B) and HSN summary, a "B2C & nil-rated summary" gives Table 5 (B2CL: inter-state invoices to unregistered shops above ₹1,00,000, invoice by invoice), Table 7 (B2CS by place of supply and rate, marked as supplied through Thokly as e-commerce operator) and Table 8 (nil-rated/exempt by supply type). Composition brands are left out (they file CMP-08/GSTR-4). An invoice dated in an earlier month but dispatched this month also appears in this month's workings, flagged as an amendment.
11e. **Part-fulfilment:** before reserving the invoice number, a brand that cannot send everything lowers quantities instead of declining. The order is re-priced (GST, commission, TCS/TDS, payout; freight unchanged), stock returns, a paid Pay-now order is refunded the difference, and the shop is told the new total.
11f. **Problem photos:** a problem report carries up to 3 photos (4 MB each, real image type checked), stored privately and shown only to the shop, the brand on the order and ops.
11g. **CA pack for shops:** printable credit notes (CN-R/CN-P), every invoice of a month on one printable page (shops and brands), and the statement for a date range with its opening balance.
11d. **Consent records:** each user's accepted Terms version and time are stored at sign-up; a shop's first Net 60 order records acceptance of the Credit & returns terms (DPDP Act 2023 s.6(10)).
11b. **Paying by UPI:** wherever a shop is asked to pay, a UPI QR code (and, on phones, a "Pay in a UPI app" link) carries the amount (up to ₹1,00,000) and the TK reference.
12. **Thokly issues a monthly commission tax invoice** to each brand (CGST+SGST or IGST by state), so the GST on commission is claimable.
13. **E-invoicing:** brands declare whether their turnover crossed ₹5 Cr. If so, the IRN is required before shipping to registered shops.
5. **MRP is enforced.** Landed cost (wholesale + GST) must be below MRP, because the Legal Metrology Act forbids selling above MRP. Retailer margin is computed from that.
6. **Case packs.** Brands sell in packs (e.g. 6 mugs), and quantities must be multiples of the pack.
7. **Indian number formatting** (₹1,00,000) and IST dates everywhere.
8. **Mobile-first UI.** Shop owners order from their phones.

## 7. v1 feature list

**Retailer:** sign-up with KYC (GSTIN or Udyam); discover by search and filters (category, brand state, max minimum, min margin, Thokly Direct, sort); brand pages; product pages with margin; cart grouped by brand with minimum-order progress; checkout with Pay now or Net 60 and a live credit check; orders with a status timeline; tax invoice view; cancel before acceptance; confirm delivery; pay an invoice; first-order return request; one-click reorder; credit dashboard (limit, used, available, due soon, overdue); notifications.

**Brand:** sign-up with KYC (GSTIN mandatory); product catalogue CRUD (HSN, GST rate, wholesale, MRP, case pack, stock, active) with margin preview and MRP validation; order inbox (accept, decline with reason, ship with courier and tracking, mark delivered); e-way bill notice; payouts ledger with the full deduction breakdown; referral link for Thokly Direct; dashboard KPIs (GMV, orders, top products, top cities).

**Admin:** KYC queue (approve/reject retailers and brands, set credit limits); retailers (search, paginated); receivables with ageing buckets and mark-paid (pending returns are not counted as overdue); collections with promise-to-pay (broken promises flagged); payouts due and mark-paid per brand; refunds queue (money owed to shops, mark sent with UTR); returns and problem queues (applied credit shown next to the claim); platform metrics (GMV, take, outstanding, overdue, refunds owed); daily jobs (reminders, overdue flags, auto-delivery, statistics refresh).

**Security:** scrypt password hashing; sessions stored hashed; HttpOnly + SameSite cookies; CSRF token on every POST; role checks on every route and ownership checks on every record; parameterised SQL; auto-escaped templates; strict CSP; login rate-limit; request-size limit; audit log of money actions.

## 7a. Open legal and structural decisions (get counsel before launch)

- **Net 60 structure.** Thokly paying brands before shops pay is credit/factoring. Options: (A) partner NBFC or invoice discounting; (B) TReDS for eligible MSMEs; (C) seller-extended trade credit with Thokly as collection agent. Brand invoices no longer print a 60-day term, because the MSMED Act caps terms at 45 days. The shop's due date lives on Thokly's statement.
- **GST on free returns.** Today Thokly funds a financial credit and the brand keeps its payout. Options: a buy-back (the shop invoices the returned goods to Thokly) or supplier credit notes under s.34 with payout/TCS netting.
- **Payments.** Production must run collections through an RBI-authorised payment aggregator's escrow, with Thokly onboarded as a marketplace merchant. Until then, payments are recorded manually (UTR), and demo mode simulates them.
- **Composition suppliers via e-commerce**, the Legal Metrology declarations for B2B listings, and the HSN-to-rate mapping should each be confirmed by a CA.

## 8. Risks and controls

| Risk | Control |
|---|---|
| Retailer doesn't pay (credit risk) | Small starting limits, growth only after on-time payment, freeze when overdue, KYC before credit |
| Return abuse | First order per brand only, 60-day window, one request per order, admin approval |
| Brand ships late or never | Accept/decline step, a lead-time promise on the brand page, and (later) auto-cancel after a lead-time breach |
| Fake brands or retailers | GSTIN checksum and state validation, manual KYC approval, audit log |
| Disintermediation (they meet on Thokly, then trade directly) | Net 60 and free returns only exist on Thokly; Direct orders cost the brand 0%, so there's no reason to leave |
| Payments regulation | Demo mode simulates payment. In production, nothing is "paid" until ops records a UTR, and brands can't ship Pay-now orders before that. Next: an RBI-authorised payment aggregator with escrow, plus an NBFC partner for Net 60 |
| Payout fraud | Bank changes reset verification and alert ops; payouts are blocked until a penny-drop check is confirmed, and the confirmation is refused if the account changed after ops loaded the page; each payout covers exactly the orders shown, with its UTR stored; a payout reduced to ₹0 by a chargeback is closed, not queued |
| Money owed to shops forgotten | Every refund is a row in the refunds queue with its reason; the statement of account shows refunds as debits, so the balance always equals what the shop owes |
| Abuse of Direct | Invite codes are visible at signup; first click wins; no self-referral (same PAN); existing shops become Direct only for brands they never ordered via the marketplace |

## 9. Metrics

North star: **monthly GMV from repeat retailers**.
Inputs: approved retailers, first-order conversion, reorder rate within 90 days, average order value, on-time payment %, bad-debt %, brand acceptance rate, ship-time.

## 10. Roadmap after v1

1. Razorpay/Cashfree UPI collection and RazorpayX payouts; a virtual account per retailer.
2. **Done:** WhatsApp notifications. Every in-app notification (new order, shipped, payment due, payout) is also sent on WhatsApp to users who opt in, through a queue with retries and a webhook to your Gupshup/Interakt/Meta relay (`THOKLY_WA_PROVIDER=webhook`).
3. **Done:** product image upload and bulk CSV catalogue import. Brands upload a product photo (JPG, PNG or WebP) and import up to 500 products from a CSV, with a downloadable template (`/brand/products/import`).
4. Shiprocket/Delhivery integration for labels, tracking and auto-delivery.
5. GST e-invoice (IRN) and e-way bill API integration.
6. Hindi and regional-language UI.
7. Retailer–brand messaging; sample orders; trade-show "market weeks".
8. Credit scoring with GST return data (via an Account Aggregator) for higher limits.

## 11. Go-to-market (first 90 days)

1. **Supply first:** 50 curated brands from Instagram/Shopify in 4 categories (home décor, gourmet food, beauty, gifts). The pitch: "0% on your existing shops, new shops at 15%, paid on delivery."
2. **Demand:** 300 shops in 2 cities (Pune and Bengaluru) through feet-on-street visits and existing brand stockists (Direct links).
3. **Hook:** "First order up to ₹10,000 at zero risk: free returns, pay in 60 days."
