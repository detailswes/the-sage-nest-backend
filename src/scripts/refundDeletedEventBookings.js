/**
 * One-off (Dec 2026): Valentina Pusceddu's 19 Dec event was deleted instead of
 * cancelled, which erased its bookings without refunding or emailing anyone.
 * Refunds the six paid bookings the same way an expert cancellation does (full
 * refund, taken back from the expert's balance) and emails each parent.
 *
 *   node src/scripts/refundDeletedEventBookings.js                 # dry run
 *   node src/scripts/refundDeletedEventBookings.js --confirm       # refund + email
 *   node src/scripts/refundDeletedEventBookings.js --emails-only   # resend emails for refunded ones
 *   optional: --reason="Message from the expert to the parents"
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const prisma = require('../prisma/client');
const { createRefundWithFallback } = require('../utils/stripeRefund');
const { sendEventCancelledByExpertEmail } = require('../utils/email');

const EXPERT_ID = 29;
const BOOKING_IDS = [128, 129, 130, 131, 136, 137];
const EVENT = {
  title: 'Il tuo villaggio per la prima infanzia: incontro con i professionisti',
  startsAt: new Date('2026-12-19T08:45:00.000Z'),
  format: 'IN_PERSON',
};

const CONFIRM = process.argv.includes('--confirm');
const EMAILS_ONLY = process.argv.includes('--emails-only');
const REASON = process.argv.find((a) => a.startsWith('--reason='))?.slice('--reason='.length) || null;
const mask = (e) => e.replace(/^(.{2})[^@]*/, '$1***');

async function main() {
  console.log(`Stripe mode: ${process.env.STRIPE_SECRET_KEY.startsWith('sk_live') ? 'LIVE' : 'TEST'} — ${CONFIRM ? 'REFUNDING' : EMAILS_ONLY ? 'emails only' : 'dry run'}\n`);
  const expert = await prisma.expert.findUnique({ where: { id: EXPERT_ID }, include: { user: { select: { name: true } } } });
  const intents = await stripe.paymentIntents
    .search({ query: `metadata['expert_id']:'${EXPERT_ID}'`, limit: 100, expand: ['data.latest_charge'] })
    .autoPagingToArray({ limit: 1000 });

  for (const id of BOOKING_IDS) {
    try {
      const pi = intents.find((p) => p.metadata.booking_id === String(id) && p.status === 'succeeded');
      if (!pi) { console.log(`#${id}: no successful payment found — skipped`); continue; }
      if (await prisma.booking.findUnique({ where: { id } })) { console.log(`#${id}: booking exists in the database — skipped, cancel it in the app`); continue; }
      const user = await prisma.user.findUnique({ where: { id: Number(pi.metadata.parent_id) } });
      if (!user) { console.log(`#${id}: parent not found — skipped`); continue; }

      const charge = pi.latest_charge;
      const refunded = charge.amount_refunded >= charge.amount;
      const line = `#${id} ${charge.amount / 100} ${charge.currency} ${mask(user.email)} lang=${user.language || 'en'}`;

      if (EMAILS_ONLY) {
        if (!refunded) { console.log(`${line}: not refunded — no email`); continue; }
      } else {
        if (refunded) { console.log(`${line}: already refunded — skipped`); continue; }
        if (!CONFIRM) { console.log(`${line}: would refund in full and send the cancellation email`); continue; }
        const { refund, platformFunded } = await createRefundWithFallback({
          bookingId: id,
          chargeId: charge.id,
          amountPence: undefined,
          idempotencyKey: `booking-${id}-expert-cancel`,
          shouldReverseTransfer: true,
        });
        console.log(`${line}: refunded ${refund.id} status=${refund.status}${platformFunded ? ' (PLATFORM FUNDED — check expert balance)' : ''}`);
      }

      try {
        await sendEventCancelledByExpertEmail({
          to: user.email,
          parentName: user.name,
          expertName: expert.user.name,
          eventTitle: EVENT.title,
          scheduledAt: EVENT.startsAt,
          format: EVENT.format,
          cancellationReason: REASON,
          isFree: false,
          amount: charge.amount / 100,
          currency: charge.currency.toUpperCase(),
          bookingId: id,
          recipientTimezone: user.timezone || expert.timezone,
          language: user.language || 'en',
        });
        console.log(`#${id}: cancellation email sent`);
      } catch (err) {
        console.log(`#${id}: EMAIL FAILED (${err.message}) — run again with --emails-only`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    } catch (err) {
      console.log(`#${id}: ERROR ${err.message}`);
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
