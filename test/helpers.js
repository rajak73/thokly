import { readFileSync } from 'node:fs';
import { openDb } from '../src/db.js';
import { config } from '../src/config.js';

// Tests run with simulated payments unless a test switches it off explicitly.
config.simulatePayments = true;
import { createApp } from '../src/app.js';
import { makeGstin } from '../src/lib/gstin.js';
import { createAdmin, signupBrand, signupRetailer, loadActor, updateBankDetails, updatePickupAddress } from '../src/services/accounts.js';
import { saveProduct } from '../src/services/catalog.js';
import { decideBrand, decideRetailer, verifyBank } from '../src/services/admin.js';

export const PW = 'secret-pass-1';

export function freshDb() {
  return openDb(':memory:');
}

let n = 0;
const uniq = () => ++n;
const pan = (prefix = 'AAAAA') => `${prefix}${String(1000 + uniq()).slice(-4)}F`;

export function makeAdmin(db) {
  const id = createAdmin(db, { email: `admin${uniq()}@t.in`, name: 'Admin', password: PW });
  return loadActor(db, id);
}

export function makeBrand(db, admin, { state = '08', min = 3000, approve = true, name = `Brand ${uniq()}`, lead = 3, bank = true, pickup = true } = {}) {
  const userId = signupBrand(db, {
    name: 'Owner',
    email: `brand${uniq()}@t.in`,
    phone: '9876543210',
    password: PW,
    brand_name: name,
    gstin: makeGstin(state, pan('BRAND')),
    city: 'Jaipur',
    category: 'textiles',
    min_order: String(min),
    lead_time_days: String(lead),
  });
  let actor = loadActor(db, userId);
  if (approve) {
    decideBrand(db, admin.id, actor.brand.id, { approve: true });
    actor = loadActor(db, userId);
  }
  if (pickup) {
    updatePickupAddress(db, actor.brand, userId, { pickup_address: 'Plot 4, Industrial Area', pickup_pincode: '302001' });
    actor = loadActor(db, userId);
  }
  if (bank) {
    updateBankDetails(db, actor.brand, userId, { bank_holder: name, bank_account_no: '123456789012', bank_account_confirm: '123456789012', bank_ifsc: 'HDFC0001234' });
    verifyBank(db, admin.id, actor.brand.id);
    actor = loadActor(db, userId);
  }
  return actor;
}

export function makeProduct(db, brandActor, over = {}) {
  const { id } = saveProduct(db, brandActor.brand, brandActor.id, {
    name: over.name || `Product ${uniq()}`,
    sku: over.sku || `SKU-${uniq()}`,
    hsn: over.hsn || '6304',
    gst_rate: String(over.gst ?? 5),
    wholesale: String(over.wholesale ?? 350),
    mrp: String(over.mrp ?? 799),
    case_pack: String(over.pack ?? 1),
    stock: String(over.stock ?? 100),
    active: over.active === 0 ? '' : '1',
    category: over.category || 'textiles',
    description: over.description || '',
  });
  return db.prepare('SELECT * FROM products WHERE id = ?').get(id);
}

export function makeRetailer(db, admin, { state = '27', gst = true, approve = true, limit, referralCode } = {}) {
  const userId = signupRetailer(
    db,
    {
      name: 'Shop Owner',
      email: `shop${uniq()}@t.in`,
      phone: '9123456789',
      password: PW,
      shop_name: `Shop ${uniq()}`,
      shop_type: 'Gift shop',
      city: 'Pune',
      pincode: '411004',
      address: 'Shop 4, Lane 6, Koregaon Park',
      gstin: gst ? makeGstin(state, pan('SHOPS')) : '',
      udyam: gst ? '' : `UDYAM-MH-26-${String(1000000 + uniq()).slice(-7)}`,
      state_code: state,
    },
    { referralCode },
  );
  let actor = loadActor(db, userId);
  if (approve) {
    decideRetailer(db, admin.id, actor.retailer.id, { approve: true, limit: limit === undefined ? undefined : String(limit) });
    actor = loadActor(db, userId);
  }
  return actor;
}

export const fresh = (db, actor) => loadActor(db, actor.id);

/** HTTP client against the in-process app, with a cookie jar. */
export function client(app, { host = 'localhost:3000', ip = '10.0.0.1' } = {}) {
  const jar = {};
  const c = {
    jar,
    last: null,
    req(method, url, form, extraHeaders = {}) {
      const cookie = Object.entries(jar)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; ');
      const headers = { host, cookie, ...extraHeaders };
      if (form && !headers['content-type']) headers['content-type'] = 'application/x-www-form-urlencoded';
      const res = app({ method, url, headers, body: form ? new URLSearchParams(form).toString() : '', ip });
      if (res.file) res.body = readFileSync(res.file); // the HTTP server streams file responses; read it here
      for (const s of res.cookies) {
        const [kv] = s.split(';');
        const i = kv.indexOf('=');
        const k = kv.slice(0, i);
        if (/Max-Age=0/.test(s)) delete jar[k];
        else jar[k] = decodeURIComponent(kv.slice(i + 1));
      }
      c.last = res;
      return res;
    },
    get(url, h) {
      return c.req('GET', url, null, h);
    },
    csrf(url = '/login') {
      const body = c.get(url).body;
      const m = body.match(/name="_csrf" value="([^"]+)"/);
      return m ? m[1] : '';
    },
    post(url, form = {}, { csrfFrom, token, headers } = {}) {
      const t = token ?? c.csrf(csrfFrom || '/login');
      return c.req('POST', url, { _csrf: t, ...form }, headers);
    },
    /** POST multipart/form-data: fields {k: v}, files [{ field, filename, type, data: Buffer }]. */
    upload(url, fields = {}, files = [], { csrfFrom } = {}) {
      const t = c.csrf(csrfFrom || url);
      const boundary = '----thoklytest' + Math.random().toString(16).slice(2);
      const parts = [];
      for (const [k, v] of Object.entries({ _csrf: t, ...fields })) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
      }
      for (const f of files) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`));
        parts.push(f.data, Buffer.from('\r\n'));
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
      const res = app({ method: 'POST', url, headers: { host, cookie, 'content-type': `multipart/form-data; boundary=${boundary}` }, body: Buffer.concat(parts), ip });
      for (const s of res.cookies) {
        const [kv] = s.split(';');
        const i = kv.indexOf('=');
        if (/Max-Age=0/.test(s)) delete jar[kv.slice(0, i)];
        else jar[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
      }
      c.last = res;
      return res;
    },
    login(email, password = PW) {
      const t = c.csrf('/login');
      return c.req('POST', '/login', { _csrf: t, email, password });
    },
  };
  return c;
}

export function appFor(db) {
  return createApp(db, { demo: false });
}
