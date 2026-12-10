const cron = require('node-cron');
const prisma = require('../prisma/client');
const { ensureManualPayouts } = require('../services/payoutSchedule.service');
const { sendAdminPayoutAlert } = require('../utils/email');

// Safety net: switches any connected account that is not on manual payouts back
// to manual (accounts created before the manual-payout design, a failed update
// at onboarding, or a change made in a Stripe dashboard). Runs at startup and
// then hourly, and alerts admins whenever it had to correct something.
async function runEnforcement() {
  const experts = await prisma.expert.findMany({
    where:  { stripe_account_id: { not: null } },
    select: { id: true, stripe_account_id: true },
  });

  const corrected = [];
  for (const e of experts) {
    try {
      const { before, changed } = await ensureManualPayouts(e.stripe_account_id);
      if (changed) {
        corrected.push(e.stripe_account_id);
        console.warn(`[PayoutSchedule] ${e.stripe_account_id} was "${before.interval}" (delay_days=${before.delay_days}) → set to manual`);
      }
    } catch (err) {
      console.error(`[PayoutSchedule] ${e.stripe_account_id}: could not verify/update schedule:`, err.message);
    }
  }

  if (corrected.length > 0) {
    sendAdminPayoutAlert({
      subject:         `Payout schedule corrected on ${corrected.length} connected account(s)`,
      body:            `These accounts were not on manual payouts and have been switched back: ${corrected.join(', ')}. Any payout Stripe already made automatically before the session can't be undone — check them against their bookings.`,
      stripeAccountId: corrected[0],
      bookingId:       null,
    }).catch((e) => console.error('[Email] payout-schedule alert failed:', e.message));
  }
  return corrected;
}

let running = false;
async function guarded() {
  if (running) return;
  running = true;
  try { await runEnforcement(); }
  catch (err) { console.error('[PayoutSchedule] Unexpected error:', err); }
  finally { running = false; }
}

function startEnforceManualPayoutsJob() {
  cron.schedule('5 * * * *', guarded);
  guarded();
  console.log('[PayoutSchedule] Manual-payout enforcement scheduled (startup + hourly)');
}

module.exports = { startEnforceManualPayoutsJob, runEnforcement };
