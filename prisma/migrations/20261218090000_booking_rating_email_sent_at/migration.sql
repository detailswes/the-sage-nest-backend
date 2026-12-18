-- One post-consultation rating email per booking.
ALTER TABLE "Booking" ADD COLUMN "rating_email_sent_at" TIMESTAMP(3);

-- Don't email historical bookings when this ships: anything whose send time
-- (end of session + 24h) has already passed is marked as handled. Upcoming and
-- recently finished bookings remain eligible.
UPDATE "Booking"
SET "rating_email_sent_at" = NOW()
WHERE "scheduled_at" + ("duration_minutes" + 1440) * INTERVAL '1 minute' <= NOW();
