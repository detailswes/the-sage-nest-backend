/**
 * One-off: booking #118's expert share was already paid out by Stripe's old
 * automatic schedule (payout po_1ULYQNRi3Nsmo44SS1GVQ2YC, 1 Oct 2026), but the
 * booking still says transfer_status='pending', so processPayouts.js would keep
 * trying to pay it a second time. Marks it 'completed' and records the payout.
 *
 *   node src/scripts/markBooking118PaidOut.js            # shows what it would do
 *   node src/scripts/markBooking118PaidOut.js --confirm  # applies
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
const prisma = require('../prisma/client');

const ID = 118;
const PAYOUT_ID = 'po_1ULYQNRi3Nsmo44SS1GVQ2YC';

(async () => {
  const b = await prisma.booking.findUnique({ where: { id: ID } });
  console.log('Before:', { id: b?.id, status: b?.status, amount: b?.amount?.toString(), transfer_status: b?.transfer_status, stripe_payout_id: b?.stripe_payout_id });
  if (!b || b.transfer_status !== 'pending' || b.stripe_payout_id) {
    console.log('Nothing to do (booking missing, not pending, or already has a payout id).');
    return;
  }
  if (!process.argv.includes('--confirm')) return console.log(`Would set transfer_status='completed', stripe_payout_id='${PAYOUT_ID}'. Pass --confirm to apply.`);
  const r = await prisma.booking.updateMany({
    where: { id: ID, transfer_status: 'pending' },
    data: {
      transfer_status:     'completed',
      stripe_payout_id:    PAYOUT_ID,
      internal_admin_note: 'Paid out early by the old automatic payout schedule (po_1ULYQNRi3Nsmo44SS1GVQ2YC, 1 Oct 2026). Record corrected; left as is by decision.',
    },
  });
  console.log(`Updated ${r.count} row(s).`);
})().finally(() => prisma.$disconnect());
