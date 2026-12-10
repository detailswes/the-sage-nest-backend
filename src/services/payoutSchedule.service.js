const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

// Every connected account must be on MANUAL payouts. Stripe's automatic schedule
// (delay_days) counts from the payment date, not the session date, so it would
// pay experts out before the session — jobs/processPayouts.js is the only thing
// allowed to release money, at session end + 24h.
//
// Payout settings aren't in the v2 Core Accounts schema, so this uses the v1
// endpoints, which accept v2 account ids.

async function getPayoutSchedule(accountId) {
  const account = await stripe.accounts.retrieve(accountId);
  const s = account.settings?.payouts?.schedule || {};
  return { interval: s.interval || null, delay_days: s.delay_days ?? null };
}

// Returns { before, changed }. Throws on Stripe errors so callers can report them.
async function ensureManualPayouts(accountId) {
  const before = await getPayoutSchedule(accountId);
  if (before.interval === 'manual') return { before, changed: false };
  await stripe.accounts.update(accountId, {
    settings: { payouts: { schedule: { interval: 'manual' } } },
  });
  return { before, changed: true };
}

module.exports = { getPayoutSchedule, ensureManualPayouts };
