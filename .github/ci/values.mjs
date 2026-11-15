// CI only: a complete, made-up go-live form for the deploy rehearsal (same values as test/golive.test.js).
import { makeGstin } from '../../src/lib/gstin.js';

process.stdout.write(`SITE_DOMAIN=www.thokly-example.in
COMPANY_LEGAL_NAME=Thokly Commerce Private Limited
COMPANY_GSTIN=${makeGstin('29', 'AAICT1234K')}
COMPANY_ADDRESS=2nd Floor, 12 MG Road, Bengaluru 560001
COURT_CITY=Bengaluru
PAY_UPI_ID=thokly.collect@hdfcbank
PAY_ACCOUNT_NAME="Thokly Commerce Private Limited"
PAY_ACCOUNT_NUMBER=5020 0012 3456 78
PAY_IFSC=hdfc0001234
SUPPORT_WHATSAPP=98123 45678
SUPPORT_EMAIL=help@thokly-example.in
GRIEVANCE_NAME=A. Sharma
GRIEVANCE_EMAIL=grievance@thokly-example.in
GRIEVANCE_PHONE=+91 80 1234 5678
ADMIN_EMAIL=founder@thokly-example.in
ADMIN_NAME=Founder
ADMIN_MOBILE=98765 43210
NET60=off
`);
