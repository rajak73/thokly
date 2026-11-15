// Demo data: realistic Indian brands, shops and orders in every state of the lifecycle.
import { clock, addDays } from './lib/dates.js';
import { config } from './config.js';
import { makeGstin } from './lib/gstin.js';
import { createAdmin, signupBrand, signupRetailer, loadActor, updateBankDetails, updatePickupAddress } from './services/accounts.js';
import { saveProduct } from './services/catalog.js';
import { addToCart } from './services/cart.js';
import { checkout, acceptOrder, shipOrder, markDelivered, recordPayment, declineOrder } from './services/orders.js';
import { decideBrand, decideRetailer, markPayoutSent, verifyBank } from './services/admin.js';
import { requestReturn } from './services/returns.js';
import { savePick } from './services/picks.js';

export const DEMO_PASSWORD = 'thokly123';

const BRANDS = [
  {
    email: 'brand@thokly.in', name: 'Indigo Loom', owner: 'Meera Shekhawat', state: '08', pan: 'AAKFI4821K', city: 'Jaipur', category: 'textiles', min: 3000, lead: 3,
    tagline: 'Hand block-printed cotton from Sanganer & Bagru',
    story: 'Three generations of chhipa printers in Bagru. Every piece is printed by hand with natural indigo, dabu mud-resist and vegetable dyes.\nWe work with 26 artisan families and pay above the state minimum wage.',
    products: [
      ['Block-print cushion cover 16×16"', 'IL-CUS-16', '6304', 5, 350, 799, 4, 240, 'Sanganeri floral on 100% cotton, hidden zip. Cover only.'],
      ['Dabu-print table runner', 'IL-RUN-72', '6302', 5, 420, 999, 2, 80, '72" × 14", mud-resist indigo print.'],
      ['Kantha cotton throw', 'IL-THR-01', '6304', 5, 1150, 2499, 1, 30, 'Hand-stitched kantha on reclaimed sari cotton.'],
      ['Indigo napkin set of 4', 'IL-NAP-4', '6302', 5, 380, 899, 2, 60, 'Soft mulmul, 18" square.'],
      ['Block-print tote bag', 'IL-TOT-01', '4202', 5, 260, 599, 5, 100, 'Cotton canvas tote with inner pocket.'],
      ['Quilted coaster set of 6', 'IL-COA-6', '6304', 5, 180, 449, 6, 6, 'Mughal butti print, quilted.'],
    ],
  },
  {
    email: 'malabar@thokly.in', name: 'Malabar Pantry', owner: 'Anil Varghese', state: '32', pan: 'AAMFM7314P', city: 'Kochi', category: 'food', min: 2500, lead: 2,
    tagline: 'Single-origin spices from Kerala farms',
    story: 'We buy directly from 140 small farmers in Wayanad and Idukki and grind in small batches.',
    products: [
      ['Tellicherry black pepper 100 g', 'MP-PEP-100', '0904', 5, 165, 299, 12, 600, 'Bold TGSEB grade pepper, whole.'],
      ['Kerala garam masala 100 g', 'MP-GM-100', '0910', 5, 120, 225, 12, 480, 'Stone-ground, no fillers.'],
      ['Wayanad green cardamom 50 g', 'MP-CAR-50', '0908', 5, 210, 399, 12, 360, '8 mm bold pods.'],
      ['Nendran banana chips 200 g', 'MP-BAN-200', '2008', 5, 70, 140, 24, 720, 'Fried in coconut oil.'],
      ['Coconut jaggery 250 g', 'MP-JAG-250', '1701', 5, 95, 180, 12, 240, 'Unrefined, from coconut sap.'],
    ],
  },
  {
    email: 'kansa@thokly.in', name: 'Kansa & Co', owner: 'Subhashree Panda', state: '21', pan: 'AAGFK2290Q', city: 'Bhubaneswar', category: 'kitchen', min: 5000, lead: 5, ship: [250, 10000], pin: '751001',
    tagline: 'Bell-metal kansa tableware from Odisha',
    story: 'Kansa is hand-beaten bell metal, used in Odia homes for centuries. Each plate takes a craftsman a full day.',
    products: [
      ['Kansa dinner plate 11"', 'KC-PLT-11', '7418', 5, 1450, 2999, 1, 40, 'Hand-beaten, food-safe bell metal.'],
      ['Kansa tumbler pair', 'KC-TUM-2', '7418', 5, 780, 1599, 1, 60, '250 ml each.'],
      ['Brass diya set of 3', 'KC-DIY-3', '7419', 5, 540, 1199, 2, 50, 'Handcrafted brass art ware, traditional Odia pattern.'],
      ['Kansa katori set of 4', 'KC-KAT-4', '7418', 5, 1250, 2599, 1, 25, '120 ml bowls.'],
    ],
  },
  {
    email: 'chai@thokly.in', name: 'Chai Theory', owner: 'Rituraj Gogoi', state: '18', pan: 'AAHFC5521L', city: 'Dibrugarh', category: 'food', min: 2000, lead: 2,
    tagline: 'Estate teas from Upper Assam',
    story: 'Small-estate teas packed at source within days of plucking.',
    products: [
      ['Assam CTC 250 g', 'CT-CTC-250', '0902', 5, 140, 260, 10, 500, 'Strong, malty breakfast tea.'],
      ['First flush orthodox 100 g', 'CT-FF-100', '0902', 5, 260, 499, 10, 200, 'Bright, brisk spring tea.'],
      ['Masala chai blend 200 g', 'CT-MAS-200', '0902', 5, 180, 349, 10, 300, 'CTC with cardamom, ginger and clove.'],
      ['Gift tin trio', 'CT-GFT-3', '0902', 5, 520, 999, 4, 80, 'Three teas in reusable tins.'],
    ],
  },
  {
    email: 'mitti@thokly.in', name: 'Mitti Studio', owner: 'Sohini Pal', state: '19', pan: 'AAKFM6612D', city: 'Kolkata', category: 'home-decor', min: 3500, lead: 4, ship: [200, 6000], pin: '700019',
    tagline: 'Contemporary terracotta from Bengal potters',
    story: 'We design with potters in Bankura and Panchmura to bring terracotta into modern homes.',
    products: [
      ['Terracotta planter, medium', 'MS-PLN-M', '6913', 5, 320, 749, 4, 120, '8" with drainage hole and saucer.'],
      ['Bankura horse pair', 'MS-HRS-2', '6913', 5, 650, 1499, 2, 40, '10" hand-shaped, natural finish.'],
      ['Terracotta wind chime', 'MS-WCH-01', '6913', 5, 280, 649, 4, 80, 'Five bells, jute cord.'],
      ['Clay serving bowl set', 'MS-BWL-3', '6912', 5, 540, 1199, 2, 50, 'Set of 3, food-safe glaze.'],
    ],
  },
  {
    email: 'bindu@thokly.in', name: 'Bindu Botanicals', owner: 'Kavya Rao', state: '29', pan: 'AAJFB3390M', city: 'Bengaluru', category: 'beauty', min: 3000, lead: 3,
    tagline: 'Ayurvedic skincare made in small batches',
    story: 'Cold-processed oils and soaps from traditional recipes. Cruelty-free and plastic-light packaging.',
    products: [
      ['Kumkumadi face oil 30 ml', 'BB-KUM-30', '3304', 18, 420, 899, 6, 180, 'Saffron and 16 herbs in sesame oil.'],
      ['Neem-tulsi soap 100 g', 'BB-SOP-NT', '3401', 5, 65, 149, 12, 600, 'Cold-process, handmade.'],
      ['Hibiscus hair oil 200 ml', 'BB-HAI-200', '3305', 5, 210, 449, 6, 240, 'Coconut base with hibiscus and curry leaf.'],
      ['Rose water mist 100 ml', 'BB-ROS-100', '3304', 18, 150, 325, 6, 300, 'Steam-distilled Kannauj rose.'],
    ],
  },
  {
    email: 'kaagaz@thokly.in', name: 'Kaagaz Press', owner: 'Farhan Merchant', state: '27', pan: 'AAKFK8840H', city: 'Mumbai', category: 'stationery', min: 2000, lead: 3,
    tagline: 'Handmade paper stationery & gifting',
    story: 'Cotton-rag paper made from garment-factory offcuts, printed in Mumbai.',
    products: [
      ['Handmade paper notebook A5', 'KP-JRN-A5', '4820', 0, 190, 449, 6, 300, '120 ruled pages, lay-flat binding.'],
      ['Block-print notebook set of 3', 'KP-NBK-3', '4820', 0, 240, 549, 6, 240, 'A6 pocket notebooks.'],
      ['Festive greeting cards (10)', 'KP-CRD-10', '4909', 18, 210, 499, 5, 200, 'With seed-paper envelopes.'],
      ['Desk diary 2027', 'KP-PLN-27', '4820', 18, 320, 699, 4, 120, 'Dated weekly diary.'],
    ],
  },
  {
    email: 'ghoomar@thokly.in', name: 'Little Ghoomar', owner: 'Prakash Gowda', state: '29', pan: 'AAKFL1172R', city: 'Channapatna', category: 'kids', min: 4000, lead: 4,
    tagline: 'Channapatna wooden toys, lacquered with natural colours',
    story: 'GI-tagged Channapatna toys made from ivory-wood with vegetable-dye lacquer. Safe for little ones.',
    products: [
      ['Stacking rings tower', 'LG-STK-01', '9503', 5, 340, 799, 4, 160, 'Seven rings, natural lacquer.'],
      ['Spinning tops set of 3', 'LG-TOP-3', '9503', 5, 180, 449, 6, 240, 'Classic lattu tops.'],
      ['Pull-along elephant', 'LG-ELE-01', '9503', 5, 520, 1199, 2, 60, 'With cotton string.'],
      ['Wooden kitchen set', 'LG-KIT-01', '9503', 5, 980, 2199, 1, 30, '12-piece pretend-play set.'],
    ],
  },
  {
    email: 'pahadi@thokly.in', name: 'Pahadi Pantry', owner: 'Neha Bisht', state: '05', pan: 'AAKFP9902J', city: 'Dehradun', category: 'food', min: 2500, lead: 3,
    tagline: 'Himalayan preserves from Uttarakhand villages',
    story: 'Women-led cooperatives in the Kumaon hills make every jar.',
    products: [
      ['Wild Himalayan honey 250 g', 'PP-HON-250', '0409', 5, 240, 450, 12, 240, 'Raw multi-floral honey.'],
      ['Apricot jam 240 g', 'PP-JAM-APR', '2007', 5, 150, 299, 12, 240, 'Hill apricots, low sugar.'],
      ['Pahadi herb salt 500 g', 'PP-SLT-500', '2103', 5, 85, 179, 12, 360, 'Rock salt hand-pounded with garlic and herbs (pisyu loon).'],
      ['Buransh squash 700 ml', 'PP-BUR-700', '2202', 5, 210, 399, 6, 120, 'Rhododendron flower squash.'],
    ],
  },
];

const PENDING_BRAND = {
  email: 'rangrez@thokly.in', name: 'Rangrez Jewels', owner: 'Imran Rangrez', state: '08', pan: 'AAKFR4410B', city: 'Udaipur', category: 'jewellery', min: 4000, lead: 5,
  tagline: 'Silver-plated tribal jewellery', story: 'Thewa and tribal designs from Mewar.', products: [['Oxidised jhumka pair', 'RJ-JHU-01', '7117', 3, 280, 699, 6, 120, 'Silver-plated brass.']],
};

const RETAILERS = [
  { key: 'gift', email: 'shop@thokly.in', name: 'Aditi Kulkarni', shop: 'The Gift Box', type: 'Gift shop', state: '27', pan: 'ABCPK1234F', city: 'Pune', pin: '411004', address: 'Shop 4, Lane 6, Koregaon Park', limit: 30000 },
  { key: 'chai', email: 'chaichapter@thokly.in', name: 'Rahul Menon', shop: 'Chai & Chapter', type: 'Café with retail', state: '29', pan: 'BCDPM5678G', city: 'Bengaluru', pin: '560038', address: '12, 80 Feet Road, Indiranagar', limit: 25000, ref: 'Little Ghoomar' },
  { key: 'kala', email: 'kala@thokly.in', name: 'Simran Batra', shop: 'Kala Concept Store', type: 'Concept store', state: '07', pan: 'CDEPB9012H', city: 'New Delhi', pin: '110049', address: 'S-21, Shahpur Jat Village', limit: 50000 },
  { key: 'nook', email: 'nook@thokly.in', name: 'Tanvi Shah', shop: 'Nook & Nest', type: 'Home décor store', state: '27', pan: 'DEFPS3456J', city: 'Pune', pin: '411001', address: '7, Main Street, Camp', limit: 25000 },
  { key: 'sukoon', email: 'sukoon@thokly.in', name: 'Lakshmi Iyer', shop: 'Sukoon Organics', type: 'Gourmet / organic store', state: '33', udyam: 'UDYAM-TN-02-0045127', city: 'Chennai', pin: '600020', address: '3rd Street, Besant Nagar', pending: true },
];

export function seedDemo(db, { now = new Date() } = {}) {
  const at = (daysAgo, fn) => {
    clock.set(addDays(now, -daysAgo));
    return fn();
  };
  const brands = {};
  const retailers = {};
  const productIds = {};
  // Demo history is generated as if payments were captured (Pay-now orders paid at checkout).
  const savedSimulate = config.simulatePayments;
  config.simulatePayments = true;

  try {
    at(95, () => createAdmin(db, { email: 'admin@thokly.in', name: 'Thokly Ops', password: DEMO_PASSWORD }));
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@thokly.in'").get().id;

    for (const b of [...BRANDS, PENDING_BRAND]) {
      at(92, () => {
        const userId = signupBrand(db, {
          name: b.owner, email: b.email, phone: `98${String(Math.abs(hashCode(b.email))).padStart(8, '0').slice(0, 8)}`, password: DEMO_PASSWORD,
          brand_name: b.name, gstin: makeGstin(b.state, b.pan), city: b.city, category: b.category, min_order: String(b.min), lead_time_days: String(b.lead), tagline: b.tagline, story: b.story,
        });
        const actor = loadActor(db, userId);
        brands[b.name] = actor.brand;
        for (const [name, sku, hsn, gst, ws, mrp, pack, stock, desc] of b.products) {
          productIds[sku] = saveProduct(db, actor.brand, userId, {
            name, sku, hsn, gst_rate: String(gst), wholesale: String(ws), mrp: String(mrp), case_pack: String(pack), stock: String(stock), active: '1', description: desc, category: b.category,
          }).id;
        }
      });
      if (b !== PENDING_BRAND) {
        at(91, () => {
          decideBrand(db, admin, brands[b.name].id, { approve: true });
          const acct = String(500000000000 + Math.abs(hashCode(b.name)) % 99999999999);
          updateBankDetails(db, brands[b.name], brands[b.name].user_id, { bank_holder: b.name, bank_account_no: acct, bank_account_confirm: acct, bank_ifsc: 'HDFC0001234' });
          updatePickupAddress(db, brands[b.name], brands[b.name].user_id, { pickup_address: `Workshop, ${b.city}`, pickup_pincode: b.pin || '302001' });
          verifyBank(db, admin, brands[b.name].id);
          if (b.ship) db.prepare('UPDATE brands SET shipping_fee_paise = ?, free_shipping_above_paise = ? WHERE id = ?').run(b.ship[0] * 100, b.ship[1] * 100, brands[b.name].id);
        });
      }
    }

    for (const r of RETAILERS) {
      at(85, () => {
        const ref = r.ref ? db.prepare('SELECT referral_code FROM brands WHERE id = ?').get(brands[r.ref].id).referral_code : undefined;
        const userId = signupRetailer(
          db,
          {
            name: r.name, email: r.email, phone: `97${String(Math.abs(hashCode(r.email))).padStart(8, '0').slice(0, 8)}`, password: DEMO_PASSWORD,
            shop_name: r.shop, shop_type: r.type, city: r.city, pincode: r.pin, address: r.address, gstin: r.pan ? makeGstin(r.state, r.pan) : '', udyam: r.udyam || '', state_code: r.state,
          },
          { referralCode: ref },
        );
        retailers[r.key] = loadActor(db, userId).retailer;
      });
      if (!r.pending) at(84, () => decideRetailer(db, admin, retailers[r.key].id, { approve: true, limit: String(r.limit) }));
    }

    const brandUser = (name) => ({ brand: db.prepare('SELECT * FROM brands WHERE id = ?').get(brands[name].id), userId: brands[name].user_id });
    const place = (daysAgo, key, lines, terms = 'net60') =>
      at(daysAgo, () => {
        const r = retailers[key];
        for (const [sku, qty] of lines) addToCart(db, r.id, productIds[sku], qty);
        return checkout(db, r.id, { terms }).orderIds[0];
      });
    const accept = (d, name, id) => at(d, () => acceptOrder(db, brandUser(name).brand, brandUser(name).userId, id));
    const ship = (d, name, id, courier = 'Delhivery') =>
      at(d, () => shipOrder(db, brandUser(name).brand, brandUser(name).userId, id, { courier, tracking: `${courier.slice(0, 3).toUpperCase()}${700000 + id * 37}` }));
    const deliver = (d, id) => at(d, () => markDelivered(db, { by: 'system' }, id));
    const pay = (d, id) => at(d, () => recordPayment(db, id, { userId: admin, method: 'neft', reference: `UTR${900000 + id}` }));

    // The Gift Box, Pune (demo shop)
    const g1 = place(72, 'gift', [['IL-CUS-16', 20], ['IL-RUN-72', 6], ['IL-NAP-4', 6]]);
    accept(71, 'Indigo Loom', g1); ship(70, 'Indigo Loom', g1); deliver(66, g1); pay(32, g1);
    const g2 = place(58, 'gift', [['MP-PEP-100', 12], ['MP-CAR-50', 12], ['MP-GM-100', 12]]);
    ship(56, 'Malabar Pantry', g2, 'DTDC'); deliver(51, g2);
    const g3 = place(50, 'gift', [['KP-JRN-A5', 12], ['KP-CRD-10', 10]]);
    ship(48, 'Kaagaz Press', g3, 'Shadowfax'); deliver(46, g3);
    const g4 = place(10, 'gift', [['CT-CTC-250', 20], ['CT-GFT-3', 4]], 'upfront');
    ship(8, 'Chai Theory', g4, 'India Post');
    place(1, 'gift', [['MS-PLN-M', 8], ['MS-WCH-01', 4]]); // still inside the 48 h acceptance window

    // Nook & Nest, Pune
    const n1 = place(40, 'nook', [['IL-THR-01', 3], ['IL-CUS-16', 8]]);
    ship(38, 'Indigo Loom', n1); deliver(34, n1); pay(20, n1);
    const n2 = place(20, 'nook', [['MS-HRS-2', 4], ['MS-BWL-3', 4]]);
    ship(17, 'Mitti Studio', n2); deliver(13, n2);

    // Chai & Chapter, Bengaluru (joined via Little Ghoomar's link → Direct)
    const c1 = place(80, 'chai', [['KC-PLT-11', 4]]);
    ship(66, 'Kansa & Co', c1, 'BlueDart'); deliver(60, c1); // overdue now
    const c2 = place(30, 'chai', [['LG-STK-01', 8], ['LG-TOP-3', 12]]);
    ship(28, 'Little Ghoomar', c2); deliver(25, c2);
    const c3 = place(3, 'chai', [['IL-TOT-01', 10], ['IL-COA-6', 6]], 'upfront'); // Net 60 paused: c1 is overdue
    accept(2, 'Indigo Loom', c3);

    // Kala Concept Store, New Delhi
    const k1 = place(26, 'kala', [['BB-KUM-30', 12], ['BB-ROS-100', 12]]);
    ship(24, 'Bindu Botanicals', k1, 'Xpressbees'); deliver(20, k1);
    at(6, () => requestReturn(db, retailers.kala, retailers.kala.user_id, k1, { reason: 'Rose mist did not move in our store', [`qty_${db.prepare('SELECT id FROM order_items WHERE order_id = ? AND sku = ?').get(k1, 'BB-ROS-100').id}`]: '6' }));
    place(1, 'kala', [['IL-THR-01', 4], ['IL-CUS-16', 12]]);
    const k3 = place(15, 'kala', [['PP-HON-250', 24], ['PP-JAM-APR', 12]], 'upfront');
    ship(13, 'Pahadi Pantry', k3); deliver(9, k3);

    // Seasonal picks for Discover
    at(4, () => {
      savePick(db, admin, { title: 'Diwali & festive gifting', description: 'Diyas, tea tins, kansa and block prints that sell fast in October–November.', arrive_by: '2027-10-20', active: '1', products: ['KC-DIY-3', 'CT-GFT-3', 'IL-CUS-16', 'KC-TUM-2', 'MS-HRS-2', 'KP-CRD-10', 'PP-HON-250', 'BB-KUM-30'].join('\n') });
      savePick(db, admin, { title: 'Under ₹499 MRP', description: 'Impulse buys for the billing counter.', active: '1', products: ['MP-PEP-100', 'CT-CTC-250', 'KP-JRN-A5', 'BB-SOP-NT', 'LG-TOP-3', 'PP-JAM-APR', 'MP-GM-100'].join('\n') });
    });

    // One payout already sent to Indigo Loom
    at(5, () => markPayoutSent(db, admin, brands['Indigo Loom'].id, 'UTR6620011'));

    // A paid Pay-now order the brand had to decline: the refund waits in the ops queue.
    const n3 = place(4, 'nook', [['KP-JRN-A5', 12], ['KP-CRD-10', 10]], 'upfront');
    at(3, () => declineOrder(db, brandUser('Kaagaz Press').brand, brandUser('Kaagaz Press').userId, n3, 'Our press is under repair this week, sorry'));
  } finally {
    clock.set(null);
    config.simulatePayments = savedSimulate;
  }
  return { brands, retailers, productIds };
}

function hashCode(s) {
  let h = 0;
  for (const c of s) h = (Math.imul(31, h) + c.charCodeAt(0)) | 0;
  return h;
}
