/**
 * Report (and optionally fix) the payout schedule of every connected account.
 * Only manual is correct — see services/payoutSchedule.service.js.
 *
 *   node src/scripts/auditPayoutSchedules.js            # report only
 *   node src/scripts/auditPayoutSchedules.js --confirm  # switch non-manual accounts to manual
 *
 * To find payouts that already left early, run reconcileEarlyPayouts.js (report-only by default).
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
const prisma = require('../prisma/client');
const { getPayoutSchedule, ensureManualPayouts } = require('../services/payoutSchedule.service');

const CONFIRM = process.argv.includes('--confirm');

async function main() {
  console.log(`Stripe mode: ${process.env.STRIPE_SECRET_KEY.startsWith('sk_live') ? 'LIVE' : 'TEST'} — ${CONFIRM ? 'applying fixes' : 'report only'}\n`);
  const experts = await prisma.expert.findMany({
    where:   { stripe_account_id: { not: null } },
    include: { user: { select: { name: true } } },
  });

  let wrong = 0;
  for (const e of experts) {
    const id = e.stripe_account_id;
    try {
      const s = await getPayoutSchedule(id);
      const ok = s.interval === 'manual';
      if (!ok) wrong++;
      console.log(`${ok ? 'OK ' : 'BAD'} ${e.user?.name || e.id} (${id}): interval=${s.interval} delay_days=${s.delay_days}`);
      if (!ok && CONFIRM) {
        await ensureManualPayouts(id);
        console.log('    → switched to manual');
      }
    } catch (err) {
      console.log(`ERR ${id}: ${err.message}`);
    }
  }
  console.log(`\n${experts.length} account(s), ${wrong} not on manual.`);
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
