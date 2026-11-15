// CSV export helpers (RFC 4180) with spreadsheet formula-injection protection.

const RISKY = /^[=+\-@\t\r]/;

export function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // A cell starting with = + - @ can execute as a formula in Excel/Sheets. Numbers are emitted unquoted and are safe.
  if (typeof v !== 'number' && RISKY.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** columns: [{ key | value(row), label }]. Returns a string with a UTF-8 BOM so Excel shows ₹ and Indian text correctly. */
export function toCsv(rows, columns) {
  const head = columns.map((c) => csvCell(c.label)).join(',');
  const body = rows.map((r) => columns.map((c) => csvCell(c.value ? c.value(r) : r[c.key])).join(','));
  return `﻿${[head, ...body].join('\r\n')}\r\n`;
}

/** Paise -> plain rupees for spreadsheets: 735000 -> 7350.00 (number). */
export const rupees = (paise) => Math.round(Number(paise) || 0) / 100;

export function csvResponse(filename, csv) {
  return {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`,
    },
    body: csv,
  };
}
