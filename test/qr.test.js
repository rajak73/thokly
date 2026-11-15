import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeQr, qrSvg } from '../src/lib/qr.js';

// The encoder's output was also decoded byte-for-byte by Apple Vision and CoreImage on 2026-11-13
// (versions 1–35, all four error-correction levels, UTF-8 Hindi text, a 944-byte IRP-style signed QR).

// Byte-mode capacities from ISO/IEC 18004 Table 7: [ecc, version, max bytes].
const CAPACITY = [
  ['L', 1, 17], ['L', 2, 32], ['L', 6, 134], ['L', 7, 154], ['L', 10, 271], ['L', 22, 1003], ['L', 40, 2953],
  ['M', 1, 14], ['M', 5, 84], ['M', 6, 106], ['M', 10, 213], ['M', 13, 331], ['M', 25, 997], ['M', 40, 2331],
  ['Q', 1, 11], ['Q', 10, 151], ['Q', 40, 1663],
  ['H', 1, 7], ['H', 10, 119], ['H', 40, 1273],
];

test('picks the smallest version that holds the data (ISO 18004 byte-mode capacities)', () => {
  for (const [ecc, version, cap] of CAPACITY) {
    const fit = encodeQr('x'.repeat(cap), { ecc });
    assert.equal(fit.version, version, `${ecc} ${cap} bytes`);
    assert.equal(fit.size, version * 4 + 17);
    if (version < 40) assert.equal(encodeQr('x'.repeat(cap + 1), { ecc }).version, version + 1, `${ecc} ${cap + 1} bytes`);
    else assert.throws(() => encodeQr('x'.repeat(cap + 1), { ecc }), RangeError);
  }
  assert.equal(encodeQr('₹', { ecc: 'H' }).version, 1); // 3 UTF-8 bytes
});

test('finder patterns, timing pattern and format information are where a scanner looks', () => {
  const ECL_BITS = { L: 1, M: 0, Q: 3, H: 2 };
  for (const ecc of ['L', 'M', 'Q', 'H']) {
    const { size, modules: m } = encodeQr('upi://pay?pa=thokly@icici&am=10.00&cu=INR', { ecc });
    for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
      for (let d = -3; d <= 3; d++) {
        assert.equal(m[cy - 3][cx + d], true); // dark outer ring
        assert.equal(m[cy + d][cx - 3], true);
        if (Math.abs(d) <= 1) assert.equal(m[cy + d][cx], true); // dark 3x3 centre
      }
      assert.equal(m[cy - 2][cx], false); // light ring
    }
    for (let i = 8; i < size - 8; i++) assert.equal(m[6][i], i % 2 === 0); // timing
    // Format bits around the top-left finder (bits 0-5 down column 8, then 7, 8 and row 8 leftwards).
    let bits = 0;
    const read = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
    read.forEach(([x, y], i) => {
      if (m[y][x]) bits |= 1 << i;
    });
    const data = (bits ^ 0x5412) >>> 10;
    assert.equal(data >>> 3, ECL_BITS[ecc], `${ecc} level in format info`);
    // The same 15 bits are repeated by the other two finders.
    let copy = 0;
    for (let i = 0; i < 8; i++) if (m[8][size - 1 - i]) copy |= 1 << i;
    for (let i = 8; i < 15; i++) if (m[size - 15 + i][8]) copy |= 1 << i;
    assert.equal(copy, bits);
    assert.equal(m[size - 8][8], true); // the always-dark module
  }
});

test('SVG output: quiet zone, accessible name, no markup injection through the label', () => {
  const svg = qrSvg('hello', { label: 'Pay <b>"x"</b>', px: 120 });
  assert.match(svg, /^<svg class="qr" [^>]*viewBox="0 0 29 29" width="120" height="120"/); // 21 modules + 2×4 quiet zone
  assert.match(svg, /role="img" aria-label="Pay bx\/b"/);
  assert.doesNotMatch(svg, /style=/); // strict CSP: no inline styles
});
