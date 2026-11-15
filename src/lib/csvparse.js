// Small RFC 4180 CSV parser: quoted fields, escaped quotes, commas/newlines inside quotes, BOM, CRLF.
export function parseCsv(text, { maxRows = 1000 } = {}) {
  const s = String(text).replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((v) => v.trim() !== '')) rows.push(row);
      row = [];
      if (rows.length > maxRows + 1) throw new Error(`Too many rows (max ${maxRows}).`);
    } else field += c;
  }
  if (quoted) throw new Error('A quoted field is not closed.');
  row.push(field);
  if (row.some((v) => v.trim() !== '')) rows.push(row);
  return rows;
}

/** Rows -> array of objects keyed by the (lower-cased, trimmed) header row. */
export function csvObjects(text, opts) {
  const rows = parseCsv(text, opts);
  if (!rows.length) return { header: [], records: [] };
  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  const records = rows.slice(1).map((r, i) => ({ line: i + 2, data: Object.fromEntries(header.map((h, j) => [h, (r[j] ?? '').trim()])) }));
  return { header, records };
}
