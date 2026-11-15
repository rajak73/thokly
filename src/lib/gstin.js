// GSTIN: 2-digit state code + 10-char PAN + entity number + 'Z' + checksum.

export const STATES = {
  '01': 'Jammu & Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  10: 'Bihar',
  11: 'Sikkim',
  12: 'Arunachal Pradesh',
  13: 'Nagaland',
  14: 'Manipur',
  15: 'Mizoram',
  16: 'Tripura',
  17: 'Meghalaya',
  18: 'Assam',
  19: 'West Bengal',
  20: 'Jharkhand',
  21: 'Odisha',
  22: 'Chhattisgarh',
  23: 'Madhya Pradesh',
  24: 'Gujarat',
  26: 'Dadra & Nagar Haveli and Daman & Diu',
  27: 'Maharashtra',
  29: 'Karnataka',
  30: 'Goa',
  31: 'Lakshadweep',
  32: 'Kerala',
  33: 'Tamil Nadu',
  34: 'Puducherry',
  35: 'Andaman & Nicobar Islands',
  36: 'Telangana',
  37: 'Andhra Pradesh',
  38: 'Ladakh',
};

// Union Territories without a legislature levy UTGST instead of SGST on intra-UT supplies.
export const UT_WITHOUT_LEGISLATURE = new Set(['04', '26', '31', '35', '38']);
export const sgstLabel = (stateCode) => (UT_WITHOUT_LEGISLATURE.has(String(stateCode)) ? 'UTGST' : 'SGST');

/** PAN embedded in a GSTIN (characters 3–12). */
export const panOf = (gstin) => (gstin ? String(gstin).slice(2, 12) : null);

export const STATE_OPTIONS = Object.entries(STATES)
  .map(([code, name]) => ({ code: String(code).padStart(2, '0'), name }))
  .sort((a, b) => a.name.localeCompare(b.name));

export function stateName(code) {
  return STATES[code] || STATES[Number(code)] || code;
}

export function isStateCode(code) {
  return typeof code === 'string' && /^\d{2}$/.test(code) && stateName(code) !== code;
}

const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function gstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = CHARS.indexOf(first14[i]);
    const product = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
}

const FORMAT = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export function normalizeGstin(s) {
  return String(s || '').toUpperCase().replace(/\s+/g, '');
}

/** Returns { ok, gstin, stateCode, error }. */
export function validateGstin(input) {
  const gstin = normalizeGstin(input);
  if (!FORMAT.test(gstin)) return { ok: false, error: 'GSTIN must be 15 characters like 27ABCDE1234F1Z5.' };
  const stateCode = gstin.slice(0, 2);
  if (!isStateCode(stateCode)) return { ok: false, error: `GSTIN starts with an unknown state code (${stateCode}).` };
  if (gstinCheckChar(gstin.slice(0, 14)) !== gstin[14]) return { ok: false, error: 'GSTIN checksum does not match. Please re-check the number.' };
  return { ok: true, gstin, stateCode };
}

/** Build a valid GSTIN (seed data and tests). */
export function makeGstin(stateCode, pan, entity = '1') {
  const first14 = `${stateCode}${pan}${entity}Z`;
  return first14 + gstinCheckChar(first14);
}

const UDYAM = /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/;
export function validateUdyam(input) {
  const u = String(input || '').toUpperCase().trim();
  return UDYAM.test(u) ? { ok: true, udyam: u } : { ok: false, error: 'Udyam number looks like UDYAM-MH-26-0123456.' };
}
