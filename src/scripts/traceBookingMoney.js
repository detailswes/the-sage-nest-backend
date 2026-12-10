/**
 * READ-ONLY. Traces where a booking's money went in Stripe:
 * platform charge → transfer → expert's payment → which payout carried it out.
 *
 *   node src/scripts/traceBookingMoney.js 118 116
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const prisma = require('../prisma/client');
const iso = (s) => new Date(s * 1000).toISOString();

async function trace(id) {
  const b = await prisma.booking.findUnique({ where: { id }, include: { expert: { select: { stripe_account_id: true } } } });
  if (!b) return console.log(`#${id}: not found`);
  const acct = b.expert.stripe_account_id;
  const end = new Date(b.scheduled_at.getTime() + b.duration_minutes * 60000);
  console.log(`\n#${id} ${b.format} ${b.status} amount=${b.amount} fee=${b.platform_fee} ${b.currency} session=${b.scheduled_at.toISOString()} end=${end.toISOString()} transfer_status=${b.transfer_status} refund_status=${b.refund_status}`);
  if (!b.stripe_charge_id) return console.log('  no stripe_charge_id');

  const charge = await stripe.charges.retrieve(b.stripe_charge_id);
  console.log(`  platform charge ${charge.id} created=${iso(charge.created)} refunded=${charge.refunded} amount_refunded=${charge.amount_refunded}`);
  if (!charge.transfer) return console.log('  no transfer on charge');
  const tr = await stripe.transfers.retrieve(charge.transfer);
  console.log(`  transfer ${tr.id} ${tr.amount / 100} ${tr.currency} reversed=${tr.reversed} dest_payment=${tr.destination_payment}`);

  const py = await stripe.charges.retrieve(tr.destination_payment, { expand: ['balance_transaction'] }, { stripeAccount: acct });
  const bt = py.balance_transaction;
  console.log(`  expert payment ${py.id} net=${bt.net / 100} ${bt.currency} became_available=${iso(bt.available_on)} bt_status=${bt.status}`);

  const payouts = await stripe.payouts.list({ limit: 100 }, { stripeAccount: acct }).autoPagingToArray({ limit: 2000 });
  let found = false;
  for (const po of payouts) {
    if (!po.automatic) continue; // balance-transaction filtering only works for automatic payouts
    const txns = await stripe.balanceTransactions.list({ payout: po.id, limit: 100 }, { stripeAccount: acct }).autoPagingToArray({ limit: 5000 });
    if (txns.some((t) => t.source === py.id)) {
      found = true;
      const early = po.created * 1000 < end.getTime() + 24 * 3600 * 1000;
      console.log(`  >>> PAID OUT in AUTOMATIC payout ${po.id} created=${iso(po.created)} ${po.amount / 100} ${po.currency} → ${early ? 'EARLY (before session end + 24h)' : 'after session end + 24h'}`);
    }
  }
  if (!found) console.log('  not found in any automatic payout (still in balance, or in a manual payout)');
}

(async () => {
  console.log(`Stripe mode: ${process.env.STRIPE_SECRET_KEY.startsWith('sk_live') ? 'LIVE' : 'TEST'} (read-only)`);
  for (const a of process.argv.slice(2)) {
    try { await trace(Number(a)); } catch (e) { console.log(`#${a}: ERROR ${e.message}`); }
  }
})().finally(() => prisma.$disconnect());
