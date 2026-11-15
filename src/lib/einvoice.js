// E-invoice (IRP) helpers: read what a brand pastes from the e-invoice portal and check its signed QR code.

const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

/** Case-insensitive, depth-first lookup of the first value under `key` in a parsed JSON tree. */
function find(node, key, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 6) return undefined;
  for (const [k, v] of Object.entries(node)) if (k.toLowerCase() === key && v !== null && v !== '') return v;
  for (const v of Object.values(node)) {
    const hit = find(v, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * The brand may paste either the SignedQRCode string or the whole IRP response JSON. Returns
 * { signedQr, irn, ackNo, ackDate } with whatever could be read (ackDate as yyyy-mm-dd), or null for empty input.
 */
export function readIrpPaste(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  // The IRP returns an object; GSP portals often wrap it in an array.
  if (s.startsWith('{') || s.startsWith('[')) {
    let j;
    try {
      j = JSON.parse(s);
    } catch {
      // A response copied from a wrapped view can carry raw line breaks inside strings; none belong in an IRP value.
      try {
        j = JSON.parse(s.replace(/[\r\n]+/g, ''));
      } catch {
        return { signedQr: null, incomplete: true };
      }
    }
    const qr = find(j, 'signedqrcode');
    const ackDt = String(find(j, 'ackdt') ?? '');
    return {
      signedQr: typeof qr === 'string' ? qr.replace(/\s+/g, '') : null,
      irn: find(j, 'irn') ? String(find(j, 'irn')).trim().toLowerCase() : '',
      ackNo: find(j, 'ackno') !== undefined ? String(find(j, 'ackno')).trim() : '',
      ackDate: /^\d{4}-\d{2}-\d{2}/.test(ackDt) ? ackDt.slice(0, 10) : '',
      fromJson: true,
    };
  }
  return { signedQr: s.replace(/\s+/g, '') };
}

/** True for a real calendar date written yyyy-mm-dd (2026-11-00 and 2026-02-31 are not). */
export function isRealDate(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd))) return false;
  const d = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

/** Invoice value from the QR claims: a number, or a string like "10,500.00". NaN when it is not a number. */
export function claimAmount(v) {
  return typeof v === 'number' ? v : Number(String(v ?? '').replace(/[,\s₹]/g, '') || NaN);
}

/**
 * Decode the claims inside an IRP signed QR code (a JWT whose `data` claim is the invoice summary as JSON:
 * SellerGstin, BuyerGstin, DocNo, DocDt, TotInvVal, Irn, IrnDt ...). The signature is NIC's and is not
 * verified here; the fields are cross-checked against the invoice instead. Returns null when unreadable.
 */
export function signedQrClaims(jwt) {
  const s = String(jwt ?? '');
  // 2,900 characters is about the most a printable QR code holds (version 40, low error correction: 2,953 bytes).
  if (s.length < 40 || s.length > 2900 || !JWT.test(s)) return null;
  try {
    const payload = JSON.parse(Buffer.from(s.split('.')[1], 'base64url').toString('utf8'));
    const data = typeof payload.data === 'string' ? JSON.parse(payload.data) : payload.data;
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}
