import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inr, toPaise, pct, lineTax, priceOrder, marginBp, landedUnitPaise, roundDiv } from '../src/lib/money.js';
import { validateGstin, makeGstin, gstinCheckChar, validateUdyam, stateName } from '../src/lib/gstin.js';
import { financialYear, relDays } from '../src/lib/dates.js';
import { bumpedLimit } from '../src/services/credit.js';
import { RULES } from '../src/config.js';

test('inr formats with Indian digit grouping', () => {
  assert.equal(inr(100_000_00), '₹1,00,000');
  assert.equal(inr(36750), '₹367.50');
  assert.equal(inr(0), '₹0');
  assert.equal(inr(12_34_56_789_00), '₹12,34,56,789');
});

test('toPaise parses rupee strings strictly', () => {
  assert.equal(toPaise('1,234.5'), 123450);
  assert.equal(toPaise('₹ 799'), 79900);
  assert.equal(toPaise('0.05'), 5);
  assert.equal(toPaise('12.345'), null);
  assert.equal(toPaise('-5'), null);
  assert.equal(toPaise('abc'), null);
  assert.equal(toPaise(''), null);
  assert.equal(toPaise('1e5'), null);
});

test('pct renders basis points', () => {
  assert.equal(pct(1800), '18%');
  assert.equal(pct(1000), '10%');
  assert.equal(pct(50), '0.5%');
  assert.equal(pct(250), '2.5%');
  assert.equal(pct(25), '0.25%');
});

test('roundDiv rounds half up', () => {
  assert.equal(roundDiv(5, 10), 1);
  assert.equal(roundDiv(4, 10), 0);
  assert.equal(roundDiv(15, 10), 2);
});

test('GST splits CGST+SGST intra-state and IGST inter-state', () => {
  assert.deepEqual(lineTax(700000, 500, true), { cgst: 0, sgst: 0, igst: 35000 });
  assert.deepEqual(lineTax(700000, 500, false), { cgst: 17500, sgst: 17500, igst: 0 });
  // odd paise: each half rounded separately
  assert.deepEqual(lineTax(333, 1800, false), { cgst: 30, sgst: 30, igst: 0 });
});

test('worked example from the spec: Pune shop, Jaipur brand', () => {
  const p = priceOrder([{ unitPaise: 35000, qty: 20, gstRateBp: 500 }], { interState: true, commissionBp: RULES.commissionBp });
  assert.equal(p.subtotal, 7_000_00);
  assert.equal(p.igst, 350_00);
  assert.equal(p.total, 7_350_00);
  assert.equal(p.commission, 1_050_00);
  assert.equal(p.commissionGst, 189_00);
  assert.equal(p.tcs, 35_00);
  assert.equal(p.tds, 7_00);
  assert.equal(p.payout, 6_069_00);
  assert.equal(marginBp(35000, 500, 79900), 5401); // ~54%
});

test('Direct orders carry no commission', () => {
  const p = priceOrder([{ unitPaise: 10000, qty: 10, gstRateBp: 1800 }], { interState: false, commissionBp: 0 });
  assert.equal(p.commission, 0);
  assert.equal(p.commissionGst, 0);
  assert.equal(p.payout, p.total - p.tcs - p.tds);
});

test('landed cost and margin', () => {
  assert.equal(landedUnitPaise(10000, 1800), 11800);
  assert.ok(marginBp(10000, 1800, 11000) < 0);
});

test('GSTIN validation: format, state and checksum', () => {
  const g = makeGstin('27', 'ABCDE1234F');
  assert.equal(validateGstin(g).ok, true);
  assert.equal(validateGstin(g.toLowerCase()).stateCode, '27');
  const wrongCheck = g.slice(0, 14) + (g[14] === 'A' ? 'B' : 'A');
  assert.equal(validateGstin(wrongCheck).ok, false);
  assert.match(validateGstin('99ABCDE1234F1Z5').error, /state code/);
  assert.equal(validateGstin('27ABCDE1234F1X5').ok, false);
  assert.equal(validateGstin('').ok, false);
  // Known-good public example format check
  assert.equal(gstinCheckChar('27AAPFU0939F1Z'), 'V');
});

test('Udyam and state helpers', () => {
  assert.equal(validateUdyam('udyam-mh-26-0123456').ok, true);
  assert.equal(validateUdyam('UDYAM-MH-26-123').ok, false);
  assert.equal(stateName('07'), 'Delhi');
  assert.equal(stateName('29'), 'Karnataka');
});

test('financial year flips on 1 April IST', () => {
  assert.equal(financialYear('2026-03-31T18:00:00Z'), '25-26'); // 31 Mar 23:30 IST
  assert.equal(financialYear('2026-03-31T18:31:00Z'), '26-27'); // 1 Apr 00:01 IST
  assert.equal(financialYear('2027-01-15T00:00:00Z'), '26-27');
});

test('relative days', () => {
  const from = new Date('2026-11-11T06:00:00Z');
  assert.equal(relDays('2026-11-11T10:00:00Z', from), 'today');
  assert.equal(relDays('2026-11-16T10:00:00Z', from), 'in 5 days');
  assert.equal(relDays('2026-11-08T10:00:00Z', from), '3 days ago');
});

test('credit limit growth never lowers an admin-set limit', () => {
  assert.equal(bumpedLimit(25_000_00), 27_500_00);
  assert.equal(bumpedLimit(1_95_000_00), RULES.creditMaxPaise);
  assert.equal(bumpedLimit(5_00_000_00), 5_00_000_00);
  assert.equal(bumpedLimit(0), 0);
});

test('freight: taxed at the principal supply rate; commission on goods only; TCS/TDS on full taxable value', async () => {
  const { shippingFor } = await import('../src/lib/money.js');
  assert.equal(shippingFor(4_000_00, 150_00, 5_000_00), 150_00);
  assert.equal(shippingFor(5_000_00, 150_00, 5_000_00), 0);
  assert.equal(shippingFor(4_000_00, 0, 0), 0);
  assert.equal(shippingFor(4_000_00, 150_00, 0), 150_00);
  // ₹3,000 at 18% + ₹1,000 at 5%; freight ₹200 follows the 18% principal line
  const p = priceOrder(
    [
      { unitPaise: 300_00, qty: 10, gstRateBp: 1800 },
      { unitPaise: 100_00, qty: 10, gstRateBp: 500 },
    ],
    { interState: true, commissionBp: 1500, shippingPaise: 200_00 },
  );
  assert.equal(p.shipRateBp, 1800);
  assert.equal(p.shippingTax, 36_00);
  assert.equal(p.igst, 540_00 + 50_00 + 36_00);
  assert.equal(p.total, 4_200_00 + 626_00);
  assert.equal(p.commission, 600_00); // 15% of ₹4,000 goods, not freight
  assert.equal(p.tcs, 21_00); // 0.5% of ₹4,200
  assert.equal(p.tds, 4_20);
});
