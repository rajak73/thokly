// Minimal, strict multipart/form-data parser (RFC 7578) for small uploads. No dependencies.

const CRLF = Buffer.from('\r\n');
const HEADER_END = Buffer.from('\r\n\r\n');

export class MultipartError extends Error {}

export function boundaryOf(contentType) {
  const m = /boundary=(?:"([^"]{1,70})"|([^;\s]{1,70}))/i.exec(String(contentType || ''));
  return m ? m[1] || m[2] : null;
}

/**
 * Parse a multipart body.
 * Returns { fields: {name: string}, files: [{ field, filename, contentType, data: Buffer }] }.
 */
export function parseMultipart(body, contentType, { maxParts = 40, maxFieldBytes = 64 * 1024 } = {}) {
  const boundary = boundaryOf(contentType);
  if (!boundary) throw new MultipartError('Missing multipart boundary.');
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'latin1');
  const delim = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];

  let pos = buf.indexOf(delim);
  if (pos !== 0 && pos !== -1) {
    // Preamble is allowed but ignored.
  }
  if (pos === -1) throw new MultipartError('Malformed multipart body.');
  let parts = 0;
  for (;;) {
    pos += delim.length;
    // "--" right after the delimiter marks the end.
    if (buf[pos] === 0x2d && buf[pos + 1] === 0x2d) break;
    if (!buf.subarray(pos, pos + 2).equals(CRLF)) throw new MultipartError('Malformed multipart delimiter.');
    pos += 2;
    const headerEnd = buf.indexOf(HEADER_END, pos);
    if (headerEnd === -1 || headerEnd - pos > 8 * 1024) throw new MultipartError('Malformed part headers.');
    const headers = parseHeaders(buf.subarray(pos, headerEnd).toString('utf8'));
    const dataStart = headerEnd + 4;
    const next = buf.indexOf(Buffer.concat([CRLF, delim]), dataStart);
    if (next === -1) throw new MultipartError('Unterminated multipart part.');
    const data = buf.subarray(dataStart, next);
    if (++parts > maxParts) throw new MultipartError('Too many form parts.');

    const disp = headers['content-disposition'] || '';
    const name = paramOf(disp, 'name');
    if (!/^form-data\b/i.test(disp) || !name) throw new MultipartError('Part without a field name.');
    const filename = paramOf(disp, 'filename');
    if (filename !== null) {
      if (data.length > 0) files.push({ field: name, filename, contentType: headers['content-type'] || 'application/octet-stream', data: Buffer.from(data) });
    } else {
      if (data.length > maxFieldBytes) throw new MultipartError('A form field is too large.');
      if (!(name in fields)) fields[name] = data.toString('utf8');
    }
    pos = next + 2; // skip CRLF, land on the delimiter
  }
  return { fields, files };
}

function parseHeaders(text) {
  const out = {};
  for (const line of text.split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

function paramOf(header, key) {
  const re = new RegExp(`(?:^|;)\\s*${key}="((?:[^"\\\\]|\\\\.)*)"`, 'i');
  const m = re.exec(header);
  if (m) return m[1].replace(/\\(.)/g, '$1');
  const bare = new RegExp(`(?:^|;)\\s*${key}=([^;\\s]+)`, 'i').exec(header);
  return bare ? bare[1] : null;
}

/** Sniff the real image type from magic bytes (never trust the declared content type). */
export function sniffImage(data) {
  if (!data || data.length < 12) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { ext: 'jpg', type: 'image/jpeg' };
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', type: 'image/png' };
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return { ext: 'webp', type: 'image/webp' };
  return null;
}
