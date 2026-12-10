/**
 * READ-ONLY. For one connected account, lists every Stripe payout and every
 * booking, and flags any payout created before the session end + 24h.
 *
 *   node src/scripts/checkExpertPayouts.js acct_xxx
 *   node src/scripts/checkExpertPayouts.js --all     # every account, flagged payouts only
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const prisma = require('../prisma/client');
const { PAYOUT_HOLD_MS } = require('../constants/payouts');

const arg = process.argv[2];
const iso = (s) => new Date(s * 1000).toISOString();

async function check(expert, verbose) {
  const id = expert.stripe_account_id;
  const payouts = await stripe.payouts.list({ limit: 100 }, { stripeAccount: id }).autoPagingToArray({ limit: 2000 });
  const bookings = await prisma.booking.findMany({
    where: { expert_id: expert.id, status: { in: ['CONFIRMED', 'COMPLETED', 'REFUNDED', 'CANCELLED'] } },
    orderBy: { scheduled_at: 'asc' },
  });
  const byPayout = new Map(bookings.filter((b) => b.stripe_payout_id).map((b) => [b.stripe_payout_id, b]));
  let flagged = 0;

  if (verbose) console.log(`\n== ${id}: ${payouts.length} payout(s), ${bookings.length} booking(s)`);
  for (const po of payouts) {
    const b = byPayout.get(po.id) || bookings.find((x) => String(po.metadata?.booking_id) === String(x.id));
    let verdict = 'NO BOOKING LINK';
    if (b) {
      const due = b.scheduled_at.getTime() + b.duration_minutes * 60000 + PAYOUT_HOLD_MS;
      verdict = po.created * 1000 >= due ? 'OK' : 'EARLY';
    }
    if (verdict !== 'OK') flagged++;
    if (verbose || verdict !== 'OK') {
      console.log(`${verdict.padEnd(15)} ${id} payout ${po.id} ${(po.amount/100).toFixed(2)} ${po.currency} automatic=${po.automatic} status=${po.status} created=${iso(po.created)}` +
        (b ? ` | booking #${b.id} session=${b.scheduled_at.toISOString()} +${b.duration_minutes}m` : ''));
    }
  }
  if (verbose) {
    console.log('-- bookings');
    for (const b of bookings) {
      console.log(`#${b.id} ${b.format} ${b.status} session=${b.scheduled_at.toISOString()} transfer_status=${b.transfer_status} due=${b.transfer_due_at?.toISOString() || '-'} payout=${b.stripe_payout_id || '-'}`);
    }
  }
  return flagged;
}

async function main() {
  console.log(`Stripe mode: ${process.env.STRIPE_SECRET_KEY.startsWith('sk_live') ? 'LIVE' : 'TEST'} (read-only)`);
  if (!arg) { console.error('usage: acct_xxx | --all'); process.exit(1); }
  const experts = await prisma.expert.findMany({
    where: arg === '--all' ? { stripe_account_id: { not: null } } : { stripe_account_id: arg },
  });
  let total = 0;
  for (const e of experts) {
    try { total += await check(e, arg !== '--all'); }
    catch (err) { console.log(`ERR ${e.stripe_account_id}: ${err.message}`); }
  }
  console.log(`\nFlagged payouts: ${total}`);
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
