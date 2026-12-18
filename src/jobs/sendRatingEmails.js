const cron = require('node-cron');
const prisma = require('../prisma/client');
const { sendConsultationRatingEmail } = require('../utils/email');

const RATING_DELAY_MS = 24 * 60 * 60 * 1000;
// If the job was down for a long time, don't send a stale "how was it?" email.
const MAX_LATENESS_MS = 7 * 24 * 60 * 60 * 1000;

// ─── Core logic (exported for testability) ────────────────────────────────────
// Sends one rating email per 1:1 consultation, 24h after its scheduled end.
// Rescheduling updates scheduled_at in place, so the clock automatically
// counts from the new date. Skipped: cancelled/refunded/disputed bookings and
// events. Doesn't touch any other booking field.
async function runRatingEmails() {
  const now = new Date();
  // Coarse DB filter (start must be at least 24h ago); exact end+24h in JS.
  const candidates = await prisma.booking.findMany({
    where: {
      status: 'COMPLETED',
      rating_email_sent_at: null,
      scheduled_at: { lte: new Date(now.getTime() - RATING_DELAY_MS) },
      refunded_at: null,
      refund_status: null,
      stripe_refund_id: null,
      is_disputed: false,
      service: { OR: [{ cluster: null }, { cluster: { not: 'EVENT' } }] },
    },
    select: {
      id: true,
      scheduled_at: true,
      duration_minutes: true,
      parent: { select: { name: true, email: true, language: true, timezone: true } },
    },
  });

  for (const b of candidates) {
    const sendAt = b.scheduled_at.getTime() + b.duration_minutes * 60 * 1000 + RATING_DELAY_MS;
    if (sendAt > now.getTime()) continue;
    if (now.getTime() - sendAt > MAX_LATENESS_MS) {
      await prisma.booking.updateMany({
        where: { id: b.id, rating_email_sent_at: null },
        data: { rating_email_sent_at: now },
      });
      continue;
    }
    if (!b.parent?.email) continue;

    // Atomic claim so concurrent servers / overlapping runs never double-send.
    const claimed = await prisma.booking.updateMany({
      where: { id: b.id, rating_email_sent_at: null, status: 'COMPLETED' },
      data: { rating_email_sent_at: now },
    });
    if (claimed.count === 0) continue;

    try {
      const sent = await sendConsultationRatingEmail({
        to: b.parent.email,
        parentName: b.parent.name,
        scheduledAt: b.scheduled_at,
        bookingId: b.id,
        timezone: b.parent.timezone,
        language: b.parent.language,
      });
      if (!sent) throw new Error('form URL not configured');
      console.log(`[Rating] Rating email sent for booking ${b.id}`);
    } catch (e) {
      // Release the claim so the next tick retries (no reminder is sent either way).
      await prisma.booking.updateMany({ where: { id: b.id }, data: { rating_email_sent_at: null } });
      console.error(`[Rating] Email failed (booking ${b.id}):`, e.message);
    }
  }
}

function startRatingEmailJob() {
  cron.schedule('*/5 * * * *', async () => {
    try {
      await runRatingEmails();
    } catch (err) {
      console.error('[Rating] Unexpected error during rating email run:', err);
    }
  });
  console.log('[Rating] Consultation rating email job scheduled (runs every 5 min)');
}

module.exports = { startRatingEmailJob, runRatingEmails };
