const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const prisma = require("../prisma/client");
const { logAudit } = require("../utils/auditLog");
const { normalizeConsentLanguage } = require("../utils/language");
const { getConsentWording, getHealthConsentWording, HEALTH_CONSENT_VERSION } = require("../utils/legalConsentWording");
const { normalizeFiscalCode, isValidItalianFiscalCode } = require("../utils/fiscalCode");
const { getLegalDocLinks } = require("../utils/legalDocLinks");
const { SERVICE_FORMATS, usesExpertAddress, isHomeVisit } = require("../constants/format");
const { practiceAddressLine } = require("../utils/countryName");
const { upsertMarketingConsent, syncMarketingConsentToBrevo } = require("../utils/marketingConsent");
const { createRefundWithFallback } = require("../utils/stripeRefund");
const { refundTierPercent } = require("../utils/refundPolicy");
const { shouldReopenAfterCancellation } = require("../utils/eventCapacity");
const { PAYOUT_HOLD_MS } = require("../constants/payouts");
const { expertBookingView, parentBookingView } = require("../utils/bookingView");
const {
  sendBookingCancellationNotification,
  sendParentCancellationConfirmationEmail,
  sendBookingConfirmationEmail,
  sendNewBookingNotificationEmail,
  sendRescheduleNotificationEmail,
  sendExpertCancelledSessionEmail,
  sendExpertCancellationConfirmationEmail,
  sendExpertEventCancelledConfirmationEmail,
  sendImLateNotification,
  sendEventBookingConfirmationEmail,
  sendEventNewBookingNotificationEmail,
  sendEventParentCancelledNotificationEmail,
  sendEventCancelledByExpertEmail,
  sendEventReminderEmail,
} = require("../utils/email");

// Billing details are a per-booking snapshot on BookingConsent (spec v1.7 §8) —
// never read live from the parent's profile. Shared select shape for every
// site that surfaces "invoice to" info to the assigned expert/admin.
const BILLING_SNAPSHOT_SELECT = {
  billing_invoice_holder: true,
  billing_address: true,
  billing_postcode: true,
  billing_town: true,
  billing_province: true,
  billing_country: true,
  billing_fiscal_code: true,
  billing_no_fiscal_code: true,
};

// Service and practice-address fields for parent-facing booking responses. No video_link:
// the join link is emailed once a booking is paid.
const PARENT_SERVICE_SELECT = {
  title: true,
  duration_minutes: true,
  is_active: true,
  format: true,
  price: true,
  currency: true,
  // Tells event bookings from session bookings (policy, cancel copy, labels, venue).
  cluster: true,
  event_venue_name: true,
  event_address: true,
  event_postcode: true,
  event_city: true,
};
const PARENT_EXPERT_SELECT = {
  profile_image: true,
  address_street: true,
  address_city: true,
  address_postcode: true,
  address_country: true,
  business_info: { select: { address_country: true } },
};

// ─── Helper ───────────────────────────────────────────────────────────────────
async function getExpertIdForUser(userId) {
  const expert = await prisma.expert.findUnique({ where: { user_id: userId } });
  return expert ? expert.id : null;
}

// ─── POST /bookings — parent creates a booking + payment intent ───────────────
//
// Body: { expertId, serviceId, scheduledAt (ISO string), format }
// Returns: { bookingId, clientSecret }
//
const WITHDRAWAL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

// Thrown inside the createBooking transaction when an event has no spots
// left — distinguishes "event full" from a generic P2002 slot conflict.
class EventFullError extends Error {}

async function createBooking(req, res) {
  const {
    expertId, serviceId, scheduledAt, format, lockId, tcAccepted, withdrawalAccepted, marketingConsent, language,
    billingInvoiceHolder, billingAddress, billingPostcode, billingTown, billingProvince, billingCountry,
    billingFiscalCode, billingNoFiscalCode, healthConsentGiven,
  } = req.body;

  if (!expertId || !serviceId || !scheduledAt || !format || !lockId) {
    return res
      .status(400)
      .json({
        error:
          "expertId, serviceId, scheduledAt, format, and lockId are required",
      });
  }

  const scheduledDate = new Date(scheduledAt);
  if (isNaN(scheduledDate.getTime())) {
    return res.status(400).json({ error: "Invalid scheduledAt date" });
  }
  if (scheduledDate <= new Date()) {
    return res
      .status(400)
      .json({ error: "Scheduled time must be in the future" });
  }
  if (!SERVICE_FORMATS.includes(format)) {
    return res
      .status(400)
      .json({ error: `format must be one of ${SERVICE_FORMATS.join(", ")}` });
  }

  try {
    // ── Load expert (need stripe_account_id) ────────────────────────────────
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(expertId) },
      include: {
        user: { select: { name: true } },
        business_info: { select: { address_country: true } },
      },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });
    if (expert.status !== "APPROVED") {
      return res
        .status(400)
        .json({
          error: "This specialist is not currently accepting bookings.",
        });
    }
    if (!expert.stripe_account_id) {
      return res
        .status(400)
        .json({ error: "Expert has not connected their Stripe account yet" });
    }

    // ── Load service ────────────────────────────────────────────────────────
    const service = await prisma.service.findUnique({
      where: { id: parseInt(serviceId) },
    });
    if (!service || service.expert_id !== expert.id) {
      return res.status(404).json({ error: "Service not found" });
    }

    // Enforce the expert's minimum-notice window server-side — the slot list
    // already hides these times, but that's client-side only, so a request sent
    // straight to this endpoint must be checked independently. Not applied to
    // events: their date is fixed by the organiser, and late booking is
    // supported (the reminder/video link goes out immediately).
    if (service.cluster !== "EVENT") {
      const noticeMs = (expert.min_notice_hours ?? 24) * 60 * 60 * 1000;
      if (scheduledDate.getTime() - Date.now() < noticeMs) {
        return res.status(400).json({
          error: "This slot is inside the expert's minimum notice window. Please choose a later time.",
        });
      }
    }
    // An event that filled up is auto-deactivated (is_active=false). If the seat that
    // filled it is this same parent's own unpaid hold, they must still be able to retry —
    // that hold is replaced below, which frees the seat for them.
    let ownHoldFillsEvent = false;
    if (!service.is_active && service.cluster === "EVENT" && service.capacity && service.review_status === "APPROVED") {
      const [booked, ownHold] = await Promise.all([
        prisma.booking.count({
          where: { service_id: service.id, status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT"] } },
        }),
        prisma.booking.findFirst({
          where: { service_id: service.id, parent_id: req.user.id, status: "PENDING_PAYMENT" },
          select: { id: true },
        }),
      ]);
      ownHoldFillsEvent = !!ownHold && booked >= service.capacity;
    }
    if ((!service.is_active && !ownHoldFillsEvent) || service.review_status !== "APPROVED") {
      return res
        .status(400)
        .json({ error: "This service is no longer available" });
    }
    // Defense-in-depth, checked a second time right before the PaymentIntent
    // is created below: service currency must match the expert's confirmed
    // Stripe account currency (service.controller.js is the first check, at
    // create/edit time). Guards against a stale or manually altered record
    // slipping through — charging a Connect account in a currency it doesn't
    // settle in either fails at Stripe or triggers silent FX conversion on
    // payout.
    if (service.currency !== expert.currency) {
      console.error(
        `[createBooking] Currency mismatch — service=${service.id} attempted=${service.currency} expected=${expert.currency ?? "(unconfirmed)"} expert=${expert.id}`
      );
      logAudit(req.user.id, "BOOKING_CURRENCY_REJECTED", "SERVICE", service.id,
        `Booking blocked — service currency ${service.currency} does not match expert's confirmed account currency ${expert.currency ?? "(unconfirmed)"}.`);
      return res.status(400).json({
        error: "This service's currency doesn't match the expert's account currency. Please contact support.",
      });
    }

    const isEvent = service.cluster === "EVENT";
    const isFreeBooking = Number(service.price) === 0;

    // Fast pre-check for an obviously-full event — saves the Stripe round
    // trip below. The authoritative check (final race guard) is re-run
    // inside the transaction right before the booking commits.
    if (isEvent) {
      // The parent's own unpaid hold (if any) is excluded: it is replaced further
      // down, so it must not make a full event look full to the person holding it.
      const bookedCount = await prisma.booking.count({
        where: {
          service_id: service.id,
          status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT"] },
          NOT: { parent_id: req.user.id, status: "PENDING_PAYMENT" },
        },
      });
      if (service.capacity && bookedCount >= service.capacity) {
        return res.status(409).json({ error: "This event is fully booked." });
      }
    }

    // Verify the connected account has card_payments active — required for
    // on_behalf_of (destination charge with expert as Merchant of Record).
    // Irrelevant for a free booking: nothing is ever charged, so a lagging
    // or unconfirmed capability must not block it.
    if (!isFreeBooking) {
      try {
        const stripeAccount = await stripe.v2.core.accounts.retrieve(
          expert.stripe_account_id,
          { include: ["configuration.merchant"] },
        );
        if (stripeAccount.configuration?.merchant?.capabilities?.card_payments?.status !== "active") {
          return res.status(400).json({
            error:
              "This expert's payment account is not fully activated yet. They may need to complete their Stripe onboarding. Please try again later or choose another specialist.",
          });
        }
      } catch (e) {
        console.warn(
          "[createBooking] Could not retrieve Stripe account capabilities:",
          e.message,
        );
        // If Stripe is unreachable, let the PI creation fail naturally with a clear error.
      }
    }

    // ── Verify booking-level consent ─────────────────────────────────────────
    // Every booking is its own contract — a past acceptance (even of the same
    // T&C version) never satisfies this booking. The checkbox must be freshly
    // ticked every time.
    if (tcAccepted !== true) {
      return res
        .status(400)
        .json({
          error:
            "You must accept the Terms & Conditions and Cancellation Policy before proceeding.",
        });
    }

    const [currentTcDoc, currentEventTermsDoc, currentPpDoc, currentCancellationDoc] = await Promise.all([
      prisma.legalDocument.findFirst({
        where: { type: "TERMS_CONDITIONS" },
        orderBy: { effective_from: "desc" },
      }),
      // Events are booked under the Consumer Terms plus the Event Terms, which
      // replace the Cancellation Policy for events.
      isEvent
        ? prisma.legalDocument.findFirst({ where: { type: "EVENT_TERMS" }, orderBy: { effective_from: "desc" } })
        : null,
      prisma.legalDocument.findFirst({
        where: { type: "PRIVACY_POLICY" },
        orderBy: { effective_from: "desc" },
      }),
      prisma.legalDocument.findFirst({
        where: { type: "CANCELLATION_POLICY" },
        orderBy: { effective_from: "desc" },
      }),
    ]);

    // Sessions: 14-day cooling-off consent, only where money changes hands.
    // Events: the right of withdrawal never applies (Art. 16(l) Dir. 2011/83/EU),
    // so a paid event instead needs an acknowledgement of that fact. Either way
    // it's stored in the withdrawal_* columns; `withdrawal_applicable` stays
    // false for events so emails don't show withdrawal instructions.
    const withdrawalApplicable =
      !isEvent && !isFreeBooking && scheduledDate.getTime() - Date.now() <= WITHDRAWAL_WINDOW_MS;
    const withdrawalAcknowledgementRequired = isEvent && !isFreeBooking;
    if ((withdrawalApplicable || withdrawalAcknowledgementRequired) && withdrawalAccepted !== true) {
      return res.status(400).json({
        error: withdrawalAcknowledgementRequired
          ? "You must acknowledge that the right of withdrawal does not apply to events before proceeding."
          : "You must confirm the early-performance / withdrawal consent before proceeding.",
        withdrawal_required: true,
      });
    }
    const withdrawalRecorded = withdrawalApplicable || withdrawalAcknowledgementRequired;

    // ── Billing details (booking flow spec v1.7 §5.1) ───────────────────────
    // Billing trigger is the EXPERT's country, never the parent's — an Italian
    // expert needs Italian invoice data from every parent, a non-Italian expert
    // needs none of it. Collected fresh every booking, never read from/saved to
    // the parent profile, snapshotted verbatim onto BookingConsent below.
    const isItalianExpert = expert.business_info?.address_country === "it";

    let invoiceHolder = "";
    let normalizedFiscalCode = null;
    if (!isFreeBooking) {
      invoiceHolder = (billingInvoiceHolder || "").trim();
      if (!invoiceHolder) {
        return res.status(400).json({ error: "Invoice holder name is required." });
      }

      if (isItalianExpert) {
        if (!(billingAddress || "").trim() || !(billingPostcode || "").trim() ||
            !(billingTown || "").trim() || !(billingProvince || "").trim()) {
          return res.status(400).json({
            error: "Address, postcode, town, and province are required for this expert's invoicing.",
          });
        }
        if (billingNoFiscalCode !== true) {
          normalizedFiscalCode = normalizeFiscalCode(billingFiscalCode);
          if (!normalizedFiscalCode) {
            return res.status(400).json({ error: "Please enter your fiscal code — it is required on the invoice." });
          }
          if (!isValidItalianFiscalCode(normalizedFiscalCode)) {
            return res.status(400).json({ error: "This does not look like a valid fiscal code. Please check it for a typo." });
          }
        }
      }
    }

    // ── Health-data consent (booking flow spec v1.7 §5.2) ───────────────────
    // Required only when the expert is admin-flagged as a regulated health
    // profession. Flow (A = parent, B = baby) is derived server-side from the
    // service's category tag — never trusted from the client. Any tag other
    // than FOR_BABY (For Parents, Family, Package, Gift, Event) defaults to
    // Flow A.
    const healthConsentRequired = expert.is_health_professional === true;
    const healthConsentFlow = service.cluster === "FOR_BABY" ? "B" : "A";
    if (healthConsentRequired && healthConsentGiven !== true) {
      return res.status(400).json({ error: "Please confirm your consent to continue." });
    }

    // ── Verify slot lock ────────────────────────────────────────────────────
    const now = new Date();
    const lock = await prisma.slotLock.findUnique({
      where: { id: parseInt(lockId) },
    });
    if (
      !lock ||
      lock.parent_id !== req.user.id ||
      lock.expert_id !== expert.id
    ) {
      return res
        .status(400)
        .json({
          error: "Invalid slot reservation. Please select your slot again.",
        });
    }
    if (lock.expires_at <= now) {
      await prisma.slotLock.delete({ where: { id: lock.id } }).catch(() => {});
      return res
        .status(400)
        .json({
          error:
            "Your slot reservation has expired. Please select your slot again.",
        });
    }
    if (lock.slot_start.getTime() !== scheduledDate.getTime()) {
      return res
        .status(400)
        .json({ error: "Slot reservation does not match the selected time." });
    }

    // ── Replace this parent's own unpaid hold on the same booking ───────────
    // A parent who left checkout (browser Back / closed tab) still has a
    // PENDING_PAYMENT booking holding the slot for up to ~35 min, which would make
    // this attempt fail on @@unique([expert_id, scheduled_at, parent_id]) with "slot
    // no longer available". Release it now: cancel its PaymentIntent, then delete the
    // row. Never release one whose payment is processing or already succeeded.
    const staleHold = await prisma.booking.findFirst({
      where: {
        parent_id: req.user.id,
        expert_id: expert.id,
        service_id: service.id,
        scheduled_at: scheduledDate,
        status: "PENDING_PAYMENT",
      },
      select: { id: true, stripe_payment_intent_id: true },
    });
    if (staleHold) {
      const inProgress = () => res.status(409).json({
        error: "Your previous payment for this booking is still being processed. Please check My Bookings in a minute before trying again.",
        payment_in_progress: true,
      });
      let releasable = true;
      if (staleHold.stripe_payment_intent_id) {
        try {
          await stripe.paymentIntents.cancel(staleHold.stripe_payment_intent_id);
        } catch (cancelErr) {
          // Couldn't cancel: only safe to continue if Stripe confirms it's already
          // cancelled / doesn't exist. Anything else (succeeded, processing, Stripe
          // unreachable) → leave the booking alone; the webhook owns it.
          let piStatus = null;
          try {
            piStatus = (await stripe.paymentIntents.retrieve(staleHold.stripe_payment_intent_id)).status;
          } catch (retrieveErr) {
            if (retrieveErr.code === "resource_missing") piStatus = "canceled";
          }
          releasable = piStatus === "canceled";
          console.warn(
            `[createBooking] Stale hold ${staleHold.id}: PI cancel failed (${cancelErr.message}) — PI status=${piStatus} releasable=${releasable}`,
          );
        }
      }
      if (!releasable) return inProgress();
      // Status guard: if the webhook confirmed it between the cancel and now, delete nothing.
      const deleted = await prisma.booking.deleteMany({ where: { id: staleHold.id, status: "PENDING_PAYMENT" } });
      if (deleted.count === 0) return inProgress();
      console.log(`[createBooking] Replaced stale unpaid hold booking=${staleHold.id} for parent=${req.user.id}`);
    }

    // ── Create booking + release lock atomically ────────────────────────────
    // Both in one transaction: @@unique([expert_id, scheduled_at, parent_id])
    // is the final race-condition guard against this same parent double-
    // booking; the capacity re-check just below is the guard against an
    // event overselling past its last spot. The lock is consumed only once
    // the booking is committed.
    const platformFee = (Number(service.price) * 0.2).toFixed(2);
    const currency = (service.currency || "EUR").toLowerCase();

    const consentLanguage = normalizeConsentLanguage(language);
    const consentWording  = getConsentWording(consentLanguage, isEvent);
    const healthConsentWording = healthConsentRequired ? getHealthConsentWording(consentLanguage, healthConsentFlow, isEvent) : null;

    let booking;
    let eventNowFull = false;
    let eventBookedCount = null;
    try {
      ({ booking, eventNowFull, eventBookedCount } = await prisma.$transaction(async (tx) => {
        if (isEvent && service.capacity) {
          const bookedCount = await tx.booking.count({
            where: {
              service_id: service.id,
              status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT"] },
            },
          });
          if (bookedCount >= service.capacity) {
            throw new EventFullError();
          }
        }

        const created = await tx.booking.create({
          data: {
            expert_id: expert.id,
            parent_id: req.user.id,
            service_id: service.id,
            scheduled_at: scheduledDate,
            duration_minutes: service.duration_minutes,
            // An event's format is set by the expert, never chosen by the parent —
            // and it decides the refund deadline (online 48 h, in-person 7 days).
            format: isEvent && service.format ? service.format : format,
            status: isFreeBooking ? "CONFIRMED" : "PENDING_PAYMENT",
            amount: service.price,
            currency: currency.toUpperCase(),
            platform_fee: platformFee,
            payment_expires_at: isFreeBooking ? null : new Date(now.getTime() + 30 * 60 * 1000),
          },
        });
        await tx.slotLock.delete({ where: { id: lock.id } });

        // This booking may have just taken the event's last spot — stop
        // accepting new ones automatically rather than relying on the expert
        // to notice and deactivate it manually.
        let justFilled = false;
        let eventBookedCount = null;
        if (isEvent && service.capacity) {
          eventBookedCount = await tx.booking.count({
            where: {
              service_id: service.id,
              status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT"] },
            },
          });
          if (eventBookedCount >= service.capacity) {
            await tx.service.update({ where: { id: service.id }, data: { is_active: false } });
            justFilled = true;
          }
        }

        // Durable per-version ledger (still used by admin acceptance counts) —
        // kept alongside, but no longer what gates the checkbox on the frontend.
        // Sessions only: this ledger drives the admin "Terms & Conditions
        // (1:1 Sessions)" count and the parent's per-booking terms history, so
        // event bookings stay out of it. Events record the Consumer Terms
        // version on BookingConsent.tc_version and the Event Terms version on
        // BookingConsent.event_terms_version instead.
        if (currentTcDoc && !isEvent) {
          await tx.tcAcceptance.upsert({
            where: {
              user_id_version: { user_id: req.user.id, version: currentTcDoc.version },
            },
            create: { user_id: req.user.id, version: currentTcDoc.version, language: consentLanguage },
            update: {},
          });
        }

        // Full per-booking consent audit trail (spec: booking is its own contract).
        // Wording is snapshotted verbatim (backend-owned copy, not client-submitted)
        // so the record remains proof of what was shown even if the checkout copy
        // changes later.
        await tx.bookingConsent.create({
          data: {
            booking_id: created.id,
            user_id: req.user.id,
            tc_accepted: true,
            tc_version: currentTcDoc?.version ?? "unversioned",
            tc_accepted_at: now,
            event_terms_version: isEvent ? (currentEventTermsDoc?.version ?? "unversioned") : null,
            terms_wording_snapshot: consentWording.terms,
            // Events have no Cancellation Policy — Event Terms §6–7 apply instead.
            cancellation_policy_version: isEvent ? null : (currentCancellationDoc?.version ?? null),
            withdrawal_applicable: withdrawalApplicable,
            withdrawal_accepted: withdrawalRecorded,
            withdrawal_accepted_at: withdrawalRecorded ? now : null,
            withdrawal_wording_snapshot: withdrawalRecorded ? consentWording.withdrawal : null,
            withdrawal_expander_snapshot: withdrawalRecorded ? consentWording.withdrawalExpander : null,
            privacy_policy_version_displayed: currentPpDoc?.version ?? null,
            marketing_consent: marketingConsent === true,
            language: consentLanguage,
            billing_invoice_holder: isFreeBooking ? null : invoiceHolder,
            billing_address: !isFreeBooking && isItalianExpert ? (billingAddress || "").trim() : null,
            billing_postcode: !isFreeBooking && isItalianExpert ? (billingPostcode || "").trim() : null,
            billing_town: !isFreeBooking && isItalianExpert ? (billingTown || "").trim() : null,
            billing_province: !isFreeBooking && isItalianExpert ? (billingProvince || "").trim() : null,
            billing_country: !isFreeBooking && isItalianExpert ? (billingCountry || "").trim() || null : null,
            billing_fiscal_code: normalizedFiscalCode,
            billing_no_fiscal_code: !isFreeBooking && isItalianExpert && billingNoFiscalCode === true,
            health_consent_required: healthConsentRequired,
            health_consent_flow: healthConsentRequired ? healthConsentFlow : null,
            health_consent_given: healthConsentRequired && healthConsentGiven === true,
            health_consent_accepted_at: healthConsentRequired ? now : null,
            health_consent_wording_snapshot: healthConsentWording?.body ?? null,
            health_consent_helper_snapshot: healthConsentWording?.helper ?? null,
            health_consent_version: healthConsentRequired ? HEALTH_CONSENT_VERSION : null,
          },
        });

        // Grant-only: an unchecked box here should never silently withdraw a
        // preference the parent granted elsewhere (registration/settings) —
        // withdrawal is a deliberate action, only done via the settings toggle.
        if (marketingConsent === true) {
          await upsertMarketingConsent(tx, req.user.id, { consent: true, source: "BOOKING" });
        }

        return { booking: created, eventNowFull: justFilled, eventBookedCount };
      }));
    } catch (err) {
      if (err instanceof EventFullError) {
        return res.status(409).json({ error: "This event is fully booked." });
      }
      if (err.code === "P2002") {
        return res
          .status(409)
          .json({
            error:
              "This time slot is no longer available. Please choose another.",
          });
      }
      throw err;
    }

    if (marketingConsent === true) {
      syncMarketingConsentToBrevo(req.user.id, true);
    }

    // ── Free booking: nothing to charge, so there's no PaymentIntent and no
    // webhook to confirm it later — the booking is already CONFIRMED, so send
    // the same notifications the webhook sends for a paid booking, right now.
    if (isFreeBooking) {
      const fullBooking = await prisma.booking.findUnique({
        where: { id: booking.id },
        include: {
          parent: { select: { name: true, email: true, phone: true, language: true, timezone: true, notify_booking_confirmation: true, notify_session_reminder: true } },
          expert: { select: { address_street: true, address_city: true, address_postcode: true, address_country: true, business_info: { select: { address_country: true } }, timezone: true, notify_new_booking: true, user: { select: { name: true, email: true, language: true } } } },
          service: { select: { title: true } },
          consent: { select: { language: true, withdrawal_applicable: true } },
        },
      });

      const parentConfirmationLanguage = fullBooking.consent?.language || fullBooking.parent.language || "en";
      if (fullBooking.parent.notify_booking_confirmation !== false) {
        if (isEvent) {
          getLegalDocLinks(parentConfirmationLanguage).then(({ eventTermsUrl }) => {
            sendEventBookingConfirmationEmail({
              to: fullBooking.parent.email,
              parentName: fullBooking.parent.name,
              expertName: fullBooking.expert.user.name,
              eventTitle: service.title,
              eventDescription: service.description,
              format: fullBooking.format,
              scheduledAt: fullBooking.scheduled_at,
              durationMinutes: fullBooking.duration_minutes,
              eventVenueName: service.event_venue_name,
              eventAddress: service.event_address,
              eventPostcode: service.event_postcode,
              eventCity: service.event_city,
              amount: fullBooking.amount,
              currency: fullBooking.currency,
              bookingId: fullBooking.id,
              recipientTimezone: fullBooking.parent.timezone || fullBooking.expert.timezone,
              language: parentConfirmationLanguage,
              eventTermsUrl,
            });
          }).catch((e) => console.error("[Email] Free-event parent confirmation failed:", e.message));
        } else {
          const parentExpertAddress = practiceAddressLine(fullBooking.expert, parentConfirmationLanguage);
          getLegalDocLinks(parentConfirmationLanguage).then((legalLinks) => {
            sendBookingConfirmationEmail({
              to: fullBooking.parent.email,
              name: fullBooking.parent.name,
              expertName: fullBooking.expert.user.name,
              serviceTitle: fullBooking.service.title,
              format: fullBooking.format,
              scheduledAt: fullBooking.scheduled_at,
              durationMinutes: fullBooking.duration_minutes,
              location: usesExpertAddress(fullBooking.format) ? (parentExpertAddress || undefined) : undefined,
              language: parentConfirmationLanguage,
              amount: fullBooking.amount,
              currency: fullBooking.currency,
              userTimezone: fullBooking.parent.timezone || fullBooking.expert.timezone,
              withdrawalApplicable: fullBooking.consent?.withdrawal_applicable,
              bookingId: fullBooking.id,
              ...legalLinks,
            });
          }).catch((e) => console.error("[Email] Free-booking parent confirmation failed:", e.message));
        }
      }

      // Late booking: the 24h reminder cron will never catch this one (it's
      // already inside its own window), so send it — with the video
      // link/venue — right now instead, and mark the flag so the cron
      // doesn't also send it once the booking crosses back under 24h... it
      // never will, but the flag is the same one the cron checks regardless.
      if (isEvent && fullBooking.scheduled_at.getTime() - Date.now() < 24 * 60 * 60 * 1000) {
        await prisma.booking.update({ where: { id: fullBooking.id }, data: { reminder_24h_sent: true } });
        if (fullBooking.parent.notify_session_reminder !== false) {
          sendEventReminderEmail({
            to: fullBooking.parent.email,
            parentName: fullBooking.parent.name,
            expertName: fullBooking.expert.user.name,
            eventTitle: service.title,
            format: fullBooking.format,
            scheduledAt: fullBooking.scheduled_at,
            eventVenueName: service.event_venue_name,
            eventAddress: service.event_address,
            eventPostcode: service.event_postcode,
            eventCity: service.event_city,
            videoLink: service.video_link,
            bookingId: fullBooking.id,
            recipientTimezone: fullBooking.parent.timezone || fullBooking.expert.timezone,
            language: parentConfirmationLanguage,
          }).catch((e) => console.error("[Email] Late-booking event reminder failed:", e.message));
        }
      }

      if (fullBooking.expert.notify_new_booking !== false) {
        const expertLanguage = fullBooking.expert.user.language || "en";
        if (isEvent) {
          const totalSpots = service.capacity;
          const spotsRemaining = Math.max(0, totalSpots - (eventBookedCount ?? 0));
          sendEventNewBookingNotificationEmail({
            to: fullBooking.expert.user.email,
            eventId: service.id,
            expertName: fullBooking.expert.user.name,
            parentName: fullBooking.parent.name,
            eventTitle: service.title,
            format: fullBooking.format,
            scheduledAt: fullBooking.scheduled_at,
            durationMinutes: fullBooking.duration_minutes,
            eventVenueName: service.event_venue_name,
            eventAddress: service.event_address,
            eventPostcode: service.event_postcode,
            eventCity: service.event_city,
            spotsRemaining,
            totalSpots,
            eventNowFull,
            videoLink: service.video_link,
            amount: fullBooking.amount,
            currency: fullBooking.currency,
            bookingId: fullBooking.id,
            timezone: fullBooking.expert.timezone,
            language: expertLanguage,
          }).catch((e) => console.error("[Email] Free-event expert notification failed:", e.message));
        } else {
          const notifyExpertAddress = practiceAddressLine(fullBooking.expert, expertLanguage);
          getLegalDocLinks(expertLanguage).then(({ policyUrl }) => {
            sendNewBookingNotificationEmail({
              to: fullBooking.expert.user.email,
              expertName: fullBooking.expert.user.name,
              parentName: fullBooking.parent.name,
              parentEmail: fullBooking.parent.email,
              parentPhone: isHomeVisit(fullBooking.format) ? fullBooking.parent.phone : null,
              serviceTitle: fullBooking.service.title,
              format: fullBooking.format,
              scheduledAt: fullBooking.scheduled_at,
              durationMinutes: fullBooking.duration_minutes,
              location: usesExpertAddress(fullBooking.format) ? (notifyExpertAddress || undefined) : undefined,
              amount: fullBooking.amount,
              currency: fullBooking.currency,
              bookingId: fullBooking.id,
              timezone: fullBooking.expert.timezone,
              language: expertLanguage,
              policyUrl,
            });
          }).catch((e) => console.error("[Email] Free-booking expert notification failed:", e.message));
        }
      }

      console.log(`[createBooking] Free booking ${booking.id} confirmed — no payment required`);
      return res.status(201).json({
        bookingId: booking.id,
        confirmed: true,
        currency: currency.toUpperCase(),
      });
    }

    // ── Create Stripe PaymentIntent (Destination Charge) ───────────────────
    // on_behalf_of makes the expert the Merchant of Record — the charge appears
    // on their connected account and their statement descriptor is used.
    // application_fee_amount is Sage Nest's 20% platform fee collected at source.
    // transfer_data.destination routes the net amount to the expert's balance
    // immediately; the expert's account is set to manual payouts so those funds
    // stay in their Stripe balance until our processPayouts job releases them
    // 24 hours after the session ends.
    const amountInPence = Math.round(Number(service.price) * 100);
    const applicationFeePence = Math.round(Number(platformFee) * 100);

    console.log(
      `[Payment] Creating PaymentIntent — booking=${booking.id} expert=${expert.id} amount=${amountInPence}p fee=${applicationFeePence}p`,
    );

    let paymentIntent;
    try {
      paymentIntent = await stripe.paymentIntents.create(
        {
          amount: amountInPence,
          currency,
          on_behalf_of: expert.stripe_account_id,
          transfer_data: { destination: expert.stripe_account_id },
          application_fee_amount: applicationFeePence,
          metadata: {
            booking_id: booking.id.toString(),
            expert_id: expert.id.toString(),
            parent_id: req.user.id.toString(),
          },
        },
        { idempotencyKey: `booking-pi-${booking.id}` },
      );
      console.log(
        `[Payment] PaymentIntent created — id=${paymentIntent.id} status=${paymentIntent.status}`,
      );
    } catch (stripeErr) {
      // Clean up the booking if PaymentIntent creation fails
      await prisma.booking
        .delete({ where: { id: booking.id } })
        .catch(() => {});
      console.error(
        "[Payment] Stripe PaymentIntent creation failed:",
        stripeErr.message,
      );
      return res
        .status(500)
        .json({ error: "Could not initiate payment. Please try again." });
    }

    // ── Store the payment intent ID on the booking ──────────────────────────
    await prisma.booking.update({
      where: { id: booking.id },
      data: { stripe_payment_intent_id: paymentIntent.id },
    });

    console.log(
      `[Payment] Booking ${booking.id} ready — clientSecret issued to parent`,
    );

    return res.status(201).json({
      bookingId: booking.id,
      clientSecret: paymentIntent.client_secret,
      currency: currency.toUpperCase(),
      paymentExpiresAt: booking.payment_expires_at,
    });
  } catch (err) {
    console.error("[createBooking] Error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── GET /bookings/:id — get single booking (parent owner or expert owner) ───
async function getBookingById(req, res) {
  const { id } = req.params;

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
      include: {
        parent: {
          select: { id: true, name: true, email: true },
        },
        expert: {
          select: {
            ...PARENT_EXPERT_SELECT,
            user_id: true,
            user: { select: { name: true, account_deleted: true } },
          },
        },
        service: { select: PARENT_SERVICE_SELECT },
        consent: { select: BILLING_SNAPSHOT_SELECT },
      },
    });

    if (!booking) return res.status(404).json({ error: "Booking not found" });

    // Only allow parent who owns it, or expert who owns it
    const isParent = booking.parent_id === req.user.id;
    const isExpert = booking.expert.user_id === req.user.id;
    if (!isParent && !isExpert) {
      return res.status(403).json({ error: "Access denied" });
    }

    delete booking.expert.user_id;
    return res.json(isExpert ? expertBookingView(booking) : parentBookingView(booking));
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── GET /bookings/my — parent's own bookings ─────────────────────────────────
async function getMyBookings(req, res) {
  try {
    const bookings = await prisma.booking.findMany({
      where: { parent_id: req.user.id },
      orderBy: { scheduled_at: "desc" },
      include: {
        expert: {
          select: {
            ...PARENT_EXPERT_SELECT,
            user: { select: { name: true, account_deleted: true } },
          },
        },
        service: { select: PARENT_SERVICE_SELECT },
        // The parent's own saved time zone — times on the dashboard are shown
        // in it (named), same rule as the transactional emails.
        parent: { select: { timezone: true } },
        late_notifications: {
          where:  { email_status: 'sent' },
          select: { id: true },
          take:   1,
        },
      },
    });
    return res.json(bookings.map(parentBookingView));
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── POST /bookings/:id/im-late — parent notifies expert they're running late ─
//
// Rules:
//   • Booking must be CONFIRMED and belong to the requesting parent.
//   • Session must be between 0 and 2 hours away (exclusive upper bound).
//   • If a prior successful notification (email_status='sent') already exists
//     for this booking, a second one cannot be sent — return 409.
//   • Email is the primary channel (always attempted); SMS is secondary
//     (only if expert has a phone and BREVO_SMS_SENDER is configured).
//   • Every attempt is logged in LateNotification regardless of outcome.
//   • If email fails the endpoint returns 502 so the frontend can show a retry.
async function reportImLate(req, res) {
  const bookingId = parseInt(req.params.id, 10);
  const { delay_minutes, note } = req.body;
  const parentId = req.user.id;

  if (![5, 10, 15].includes(delay_minutes)) {
    return res
      .status(400)
      .json({ error: "delay_minutes must be 5, 10, or 15." });
  }

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        expert: {
          select: {
            timezone: true,
            user: { select: { email: true, phone: true, name: true, language: true } },
          },
        },
        service: { select: { title: true } },
        parent: { select: { name: true } },
      },
    });

    if (!booking) return res.status(404).json({ error: "Booking not found." });
    if (booking.parent_id !== parentId)
      return res.status(403).json({ error: "Not your booking." });
    if (booking.status !== "CONFIRMED")
      return res.status(400).json({ error: "Booking is not confirmed." });

    const msUntil = new Date(booking.scheduled_at) - Date.now();
    if (msUntil <= 0)
      return res
        .status(400)
        .json({ error: "Session has already started or passed." });
    if (msUntil > 2 * 60 * 60 * 1000)
      return res
        .status(400)
        .json({
          error:
            "Notification is only available within 2 hours of the session.",
        });

    // Idempotency guard — only one successful notification per booking
    const prior = await prisma.lateNotification.findFirst({
      where: { booking_id: bookingId, email_status: "sent" },
    });
    if (prior)
      return res
        .status(409)
        .json({
          error: "A notification has already been sent for this booking.",
        });

    const { emailStatus, smsStatus, emailError, smsError } =
      await sendImLateNotification({
        expertEmail: booking.expert.user.email,
        expertPhone: booking.expert.user.phone,
        expertName: booking.expert.user.name,
        expertTimezone: booking.expert.timezone,
        parentName: booking.parent.name,
        serviceTitle: booking.service.title,
        scheduledAt: booking.scheduled_at,
        delayMinutes: delay_minutes,
        note: note?.trim() || null,
        language: booking.expert.user.language,
      });

    await prisma.lateNotification.create({
      data: {
        booking_id: bookingId,
        parent_id: parentId,
        delay_minutes,
        note: note?.trim() || null,
        email_status: emailStatus,
        sms_status: smsStatus,
        email_error: emailError,
        sms_error: smsError,
      },
    });

    if (emailStatus === "failed") {
      return res
        .status(502)
        .json({ error: "Failed to send notification. Please try again." });
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error("[reportImLate] error:", err);
    return res.status(500).json({ error: "Server error." });
  }
}

// ─── DELETE /bookings/:id — parent cancels their booking ─────────────────────
//
// Three-tier cancellation policy for 1:1 sessions — boundary is the
// request-received timestamp, NOT the Stripe processing timestamp:
//
//   ≥ 24 h before session        → full refund  (100%)
//   ≥ 12 h and < 24 h before     → 50% refund
//   < 12 h before session        → no refund    (0%)
//
// Events use a separate, simpler binary policy (client spec):
//
//   Online event:    ≥ 48 h before   → full refund (100%)
//   In-person event: ≥ 7 days before → full refund (100%)
//   Later than that, or a no-show    → no refund   (0%)
//
// Edge-case rules:
//   • Exactly 24 h / 48 h / 7 days → treated as meeting the threshold (full refund)
//   • Exactly 12 h  → treated as ≥ 12 h  (50% refund, 1:1 sessions only)
//   • No-show       → 0% (below the refund threshold; no active cancellation
//                     issued by parent, so this is the natural fallthrough,
//                     not a separately tracked status)
//   • Expert cancel → always 100% (handled separately, see performExpertCancellation)
//   • Free events (price = 0) → the tier is computed the same way for audit/
//                     email wording, but there is never anything to refund
//   • System delay  → cancelledAt is stamped at request arrival, before any
//                     async work, so processing latency never moves a boundary
//
async function cancelBooking(req, res) {
  const { id } = req.params;
  const { reason } = req.body;

  if (!reason || !reason.trim()) {
    return res
      .status(400)
      .json({ error: "A cancellation reason is required." });
  }

  // Stamp the request-received time immediately — this is the authoritative
  // timestamp used for both the tier calculation and the DB audit field.
  // Any subsequent async work (DB fetch, Stripe call) cannot shift the boundary.
  const cancelledAt = new Date();

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
      include: {
        parent: { select: { name: true, email: true, language: true, timezone: true } },
        expert: { include: { user: { select: { name: true, email: true, language: true } } } },
        service: { select: { id: true, title: true, cluster: true, capacity: true, is_active: true, event_venue_name: true, event_address: true, event_postcode: true, event_city: true } },
      },
    });

    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.parent_id !== req.user.id) {
      return res.status(403).json({ error: "Access denied" });
    }
    if (!["CONFIRMED", "PENDING_PAYMENT"].includes(booking.status)) {
      return res
        .status(400)
        .json({
          error: `Booking cannot be cancelled (current status: ${booking.status})`,
        });
    }

    const hoursUntilSession =
      (booking.scheduled_at.getTime() - cancelledAt.getTime()) /
      (1000 * 60 * 60);
    const wasConfirmed = booking.status === "CONFIRMED";
    const isEvent = booking.service.cluster === "EVENT";

    // Determine refund tier. Boundaries are inclusive on the more-favourable side:
    //   Events:      online >= 48 h, in-person >= 7 days → 100%, else → 0% (binary)
    //   1:1 sessions: >= 24 h → 100%, >= 12 h → 50%, < 12 h → 0%
    // min_refund_percent is the worst tier this booking ever reached across all
    // reschedules. Taking the minimum of the two values ensures a reschedule can
    // never improve the tier: if the parent was already in the 50% band when they
    // rescheduled, the floor stays at 50% even if the new slot is far in the future.
    // (Events can't be rescheduled at all, so min_refund_percent stays at its
    // default of 100 for them and this min() is a no-op.)
    const tierAtCancellation = refundTierPercent({ isEvent, format: booking.format, hoursUntil: hoursUntilSession });
    const refundPercent = Math.min(
      tierAtCancellation,
      booking.min_refund_percent,
    );

    console.log(
      `[cancelBooking] booking=${booking.id} status=${booking.status} hoursUntilSession=${hoursUntilSession.toFixed(4)} refundPercent=${refundPercent}% wasConfirmed=${wasConfirmed} paymentIntentId=${booking.stripe_payment_intent_id} chargeId=${booking.stripe_charge_id}`,
    );

    // ── Cancel the booking ──────────────────────────────────────────────────
    // transfer_status → 'skipped' prevents the transfer cron from paying out
    // a cancelled session even if transfer_due_at has already passed.
    await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status: "CANCELLED",
        cancellation_reason: reason.trim(),
        cancelled_at: cancelledAt, // request-received time, not now()
        transfer_status: "skipped",
      },
    });
    console.log(`[cancelBooking] booking=${booking.id} marked CANCELLED`);

    // An event auto-deactivates once full (see createBooking) — cancelling an
    // attendee's spot should reopen it for new sign-ups, same as the client
    // asked: "the spot should reopen and spots left should update." The live
    // count is also what the expert-notification email (E/F) reports as
    // spots remaining, so it's computed unconditionally for events, not only
    // when the event happened to be full.
    let stillBookedCount = null;
    if (isEvent && booking.service.capacity) {
      stillBookedCount = await prisma.booking.count({
        where: {
          service_id: booking.service.id,
          status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT"] },
        },
      });
      if (shouldReopenAfterCancellation({ isActive: booking.service.is_active, capacity: booking.service.capacity, stillBookedCount })) {
        await prisma.service.update({ where: { id: booking.service.id }, data: { is_active: true } });
      }
    }

    // ── Initiate Stripe refund based on tier ────────────────────────────────
    // Idempotency key: stable per booking + refund tier so a network-timeout
    // retry always returns the same Stripe refund object, never a duplicate.
    let refundInitiated = false;
    if (refundPercent > 0 && wasConfirmed && booking.stripe_payment_intent_id) {
      console.log(
        `[cancelBooking] Initiating ${refundPercent}% refund for booking=${booking.id}`,
      );
      try {
        let chargeId = booking.stripe_charge_id;
        if (!chargeId) {
          console.log(
            `[cancelBooking] No stored chargeId — retrieving from PaymentIntent ${booking.stripe_payment_intent_id}`,
          );
          const pi = await stripe.paymentIntents.retrieve(
            booking.stripe_payment_intent_id,
          );
          chargeId = pi.latest_charge;
          console.log(`[cancelBooking] Retrieved chargeId=${chargeId}`);
        }
        if (chargeId) {
          const refundAmountPence = Math.round(
            (Number(booking.amount) * 100 * refundPercent) / 100,
          );
          const shouldReverseTransfer = booking.transfer_status !== "completed";
          const idempotencyKey = `booking-${booking.id}-cancel-${refundPercent}pct`;

          const { refund: stripeRefund, platformFunded } =
            await createRefundWithFallback({
              bookingId: booking.id,
              chargeId,
              amountPence: refundAmountPence,
              idempotencyKey,
              shouldReverseTransfer,
            });

          refundInitiated = true;
          await prisma.booking.update({
            where: { id: booking.id },
            data: {
              stripe_refund_id: stripeRefund.id,
              refund_status: stripeRefund.status,
              refund_amount: refundAmountPence / 100,
              refunded_at: new Date(),
              ...(platformFunded
                ? {
                    internal_admin_note: `Platform-funded refund (${refundPercent}%): expert transfer reversal failed — expert balance recovery required.`,
                  }
                : {}),
            },
          });
          if (platformFunded) {
            logAudit(
              req.user.id,
              "REFUND_PLATFORM_FUNDED",
              "PARENT",
              booking.expert_id,
              `Booking #${booking.id}: ${refundPercent}% refund platform-funded — expert balance/account issue. Manual recovery needed.`,
            );
          }
          console.log(
            `[cancelBooking] Stripe refund ${stripeRefund.id} (${refundAmountPence}p, ${refundPercent}%) — platform_funded=${platformFunded}`,
          );
        } else {
          console.warn(
            `[cancelBooking] No chargeId found — refund skipped for booking=${booking.id}`,
          );
        }
      } catch (stripeErr) {
        // Refund failure must not block the cancellation — booking is already CANCELLED.
        // Admin must manually process the refund.
        console.error(
          "[cancelBooking] Stripe refund failed:",
          stripeErr.message,
          stripeErr.code,
        );
        await prisma.booking
          .update({
            where: { id: booking.id },
            data: {
              internal_admin_note: `Stripe refund failed (${stripeErr.code || stripeErr.message}) — manual refund required.`,
            },
          })
          .catch(() => {});
      }
    } else {
      console.log(
        `[cancelBooking] No refund — refundPercent=${refundPercent}% wasConfirmed=${wasConfirmed} hasPaymentIntent=${!!booking.stripe_payment_intent_id}`,
      );
    }

    // ── Audit trail ────────────────────────────────────────────────────────
    logAudit(
      req.user.id,
      "BOOKING_CANCELLED",
      "PARENT",
      req.user.id,
      `Booking #${booking.id} cancelled · ${refundPercent}% refund`,
    );
    if (refundInitiated) {
      const refundAmountStr = (
        (Number(booking.amount) * refundPercent) /
        100
      ).toFixed(2);
      logAudit(
        req.user.id,
        "REFUND_ISSUED",
        "PARENT",
        req.user.id,
        `Booking #${booking.id} · ${booking.currency || "EUR"} ${refundAmountStr} refunded (${refundPercent}%)`,
      );
    }

    // ── Notify expert immediately ───────────────────────────────────────────
    if (isEvent) {
      sendEventParentCancelledNotificationEmail({
        to: booking.expert.user.email,
        expertName: booking.expert.user.name,
        parentName: booking.parent.name,
        eventTitle: booking.service.title,
        scheduledAt: booking.scheduled_at,
        durationMinutes: booking.duration_minutes,
        spotsRemaining: booking.service.capacity != null && stillBookedCount != null
          ? Math.max(0, booking.service.capacity - stillBookedCount)
          : null,
        totalSpots: booking.service.capacity,
        eventWasFull,
        isFree: Number(booking.amount) === 0,
        refundPercent,
        bookingId: booking.id,
        timezone: booking.expert.timezone,
        language: booking.expert.user.language,
      }).catch((e) =>
        console.error("[Email] Event cancellation notification failed:", e.message),
      );
    } else {
      sendBookingCancellationNotification({
        to: booking.expert.user.email,
        expertName: booking.expert.user.name,
        parentName: booking.parent.name,
        serviceTitle: booking.service.title,
        format: booking.format,
        scheduledAt: booking.scheduled_at,
        cancellationReason: reason || null,
        refundPercent,
        amount: booking.amount,
        currency: booking.currency || "EUR",
        bookingId: booking.id,
        timezone: booking.expert.timezone,
        language: booking.expert.user.language,
      }).catch((e) =>
        console.error("[Email] Cancellation notification failed:", e.message),
      );
    }

    // ── Confirm cancellation to the parent ──────────────────────────────────
    sendParentCancellationConfirmationEmail({
      to: booking.parent.email,
      parentName: booking.parent.name,
      expertName: booking.expert.user.name,
      serviceTitle: booking.service.title,
      format: booking.format,
      scheduledAt: booking.scheduled_at,
      cancellationReason: reason || null,
      refundPercent,
      amount: booking.amount,
      currency: booking.currency || "EUR",
      bookingId: booking.id,
      timezone: booking.parent.timezone || booking.expert.timezone,
      language: booking.parent.language,
      isEvent,
      isFree: Number(booking.amount) === 0,
      eventVenueName: booking.service.event_venue_name,
      eventAddress: booking.service.event_address,
      eventPostcode: booking.service.event_postcode,
      eventCity: booking.service.event_city,
    }).catch((e) =>
      console.error("[Email] Cancellation confirmation failed:", e.message),
    );

    return res.json({
      success: true,
      refund_initiated: refundInitiated,
      refund_percent: refundPercent,
    });
  } catch (err) {
    console.error("[cancelBooking] Error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── PATCH /bookings/:id/reschedule — parent moves booking to a new slot ─────
//
// Rules:
//   • Only CONFIRMED bookings can be rescheduled
//   • Must be > 12 h before the CURRENT session start (same lockout as cancel)
//   • New slot must be different from the current slot
//   • No payment change: no new charge, no refund — Stripe is never touched
//   • is_reschedule is set to true so the audit trail is clear and the cancel
//     refund logic can never misfire during a reschedule operation
//   • Reminder flags are reset so reminders fire correctly for the new time
//   • transfer_due_at is recalculated for the new session end time
//
async function rescheduleBooking(req, res) {
  const { id } = req.params;
  const { newScheduledAt, withdrawalAccepted } = req.body;

  if (!newScheduledAt) {
    return res.status(400).json({ error: "newScheduledAt is required" });
  }

  const newDate = new Date(newScheduledAt);
  if (isNaN(newDate.getTime())) {
    return res.status(400).json({ error: "Invalid newScheduledAt date" });
  }
  if (newDate <= new Date()) {
    return res
      .status(400)
      .json({ error: "New scheduled time must be in the future" });
  }

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
      include: {
        parent: {
          select: { name: true, email: true, language: true, timezone: true, notify_reschedule: true },
        },
        expert: {
          select: {
            address_street: true,
            address_city: true,
            address_postcode: true,
            address_country: true,
            business_info: { select: { address_country: true } },
            timezone: true,
            user: { select: { name: true, email: true, language: true } },
          },
        },
        service: { select: { title: true, duration_minutes: true, cluster: true } },
      },
    });

    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.parent_id !== req.user.id) {
      return res.status(403).json({ error: "Access denied" });
    }
    if (booking.status !== "CONFIRMED") {
      return res
        .status(400)
        .json({ error: "Only confirmed bookings can be rescheduled" });
    }
    if (booking.is_reschedule) {
      return res
        .status(400)
        .json({ error: "This booking has already been rescheduled once" });
    }
    if (booking.service.cluster === "EVENT") {
      // An event happens at one fixed time for every attendee — an individual
      // can't move it without leaving the event they actually signed up for.
      return res.status(400).json({
        error: "Event bookings can't be rescheduled. Please cancel and book another event if you can no longer attend this date.",
      });
    }

    // Enforce the 12 h window using the same boundary as cancellation
    const hoursUntilCurrent =
      (booking.scheduled_at.getTime() - Date.now()) / (1000 * 60 * 60);
    if (hoursUntilCurrent < 12) {
      return res
        .status(400)
        .json({
          error:
            "Bookings cannot be rescheduled within 12 hours of the session",
        });
    }

    // Prevent no-op reschedules
    if (booking.scheduled_at.getTime() === newDate.getTime()) {
      return res
        .status(400)
        .json({
          error: "New time must be different from the current session time",
        });
    }

    // Withdrawal (14-day cooling-off) consent, re-checked for the new session date.
    // Measured from the ORIGINAL booking date, not the session date or "now" —
    // the statutory withdrawal window is anchored to when the contract was formed.
    const withdrawalApplicable =
      newDate.getTime() - booking.created_at.getTime() <= WITHDRAWAL_WINDOW_MS;
    if (withdrawalApplicable && withdrawalAccepted !== true) {
      return res.status(400).json({
        error:
          "You must confirm the early-performance / withdrawal consent before rescheduling.",
        withdrawal_required: true,
      });
    }

    // Check the target slot is free for this expert (any status — unique constraint
    // on expert_id + scheduled_at applies table-wide, so even CANCELLED rows block)
    const conflict = await prisma.booking.findFirst({
      where: {
        expert_id: booking.expert_id,
        scheduled_at: newDate,
        id: { not: booking.id },
      },
    });
    if (conflict) {
      return res
        .status(409)
        .json({
          error:
            "That time slot is no longer available. Please choose another.",
        });
    }

    // Recalculate transfer_due_at (earliest payout time) for the new session end
    const newSessionEnd = new Date(
      newDate.getTime() + booking.duration_minutes * 60 * 1000,
    );
    const newTransferDueAt = new Date(
      newSessionEnd.getTime() + PAYOUT_HOLD_MS,
    );

    // Snapshot the refund tier at this moment (before moving scheduled_at).
    // hoursUntilCurrent is already computed above; reschedule is blocked at <12h
    // so only 100 or 50 is possible here. Take the worst of the stored floor and
    // the current tier so the floor can only ratchet down, never up.
    const tierNow = hoursUntilCurrent >= 24 ? 100 : 50;
    const newMinRefundPercent = Math.min(booking.min_refund_percent, tierNow);

    const previousScheduledAt = booking.scheduled_at;
    const now = new Date();

    // Re-shown at reschedule in whatever language the original consent was
    // captured in, so the wording snapshot matches what's actually on screen.
    const existingConsent = await prisma.bookingConsent.findUnique({
      where: { booking_id: booking.id },
      select: { language: true },
    });
    const consentWording = getConsentWording(existingConsent?.language ?? "en");

    await prisma.$transaction([
      prisma.booking.update({
        where: { id: booking.id },
        data: {
          scheduled_at: newDate,
          is_reschedule: true, // guards against refund logic misfiring
          rescheduled_at: now,
          transfer_due_at: newTransferDueAt,
          reminder_1h_sent: false, // reset so reminders fire for the new time
          reminder_24h_sent: false,
          min_refund_percent: newMinRefundPercent,
        },
      }),
      prisma.bookingConsent.updateMany({
        where: { booking_id: booking.id },
        data: {
          withdrawal_applicable: withdrawalApplicable,
          withdrawal_accepted: withdrawalApplicable,
          withdrawal_accepted_at: withdrawalApplicable ? now : null,
          withdrawal_wording_snapshot: withdrawalApplicable ? consentWording.withdrawal : null,
          withdrawal_expander_snapshot: withdrawalApplicable ? consentWording.withdrawalExpander : null,
        },
      }),
    ]);

    console.log(
      `[rescheduleBooking] booking=${booking.id} rescheduled ${booking.scheduled_at.toISOString()} → ${newDate.toISOString()}`,
    );

    // ── Notify parent (updated confirmation) ───────────────────────────────
    if (booking.parent.notify_reschedule !== false) {
      const confirmationLanguage = existingConsent?.language || booking.parent.language || "en";
      const expertAddress = practiceAddressLine(booking.expert, confirmationLanguage);
      getLegalDocLinks(confirmationLanguage).then((legalLinks) => {
        sendBookingConfirmationEmail({
          to: booking.parent.email,
          name: booking.parent.name,
          expertName: booking.expert.user.name,
          serviceTitle: booking.service.title,
          format: booking.format,
          scheduledAt: newDate,
          durationMinutes: booking.duration_minutes,
          location:
            usesExpertAddress(booking.format)
              ? expertAddress || undefined
              : undefined,
          language: confirmationLanguage,
          amount: booking.amount,
          currency: booking.currency,
          userTimezone: booking.parent.timezone || booking.expert.timezone,
          withdrawalApplicable,
          bookingId: booking.id,
          ...legalLinks,
        });
      }).catch((e) =>
        console.error(
          "[Email] Reschedule parent confirmation failed:",
          e.message,
        ),
      );
    }

    // ── Notify expert (reschedule-specific notification) ───────────────────
    sendRescheduleNotificationEmail({
      to: booking.expert.user.email,
      expertName: booking.expert.user.name,
      parentName: booking.parent.name,
      parentEmail: booking.parent.email,
      serviceTitle: booking.service.title,
      format: booking.format,
      previousScheduledAt,
      newScheduledAt: newDate,
      durationMinutes: booking.duration_minutes,
      // Calendar invite update: without it the expert's event would lose its address.
      location: usesExpertAddress(booking.format)
        ? practiceAddressLine(booking.expert, booking.expert.user.language || "en") || undefined
        : undefined,
      bookingId: booking.id,
      timezone: booking.expert.timezone,
      language: booking.expert.user.language,
    }).catch((e) =>
      console.error(
        "[Email] Reschedule expert notification failed:",
        e.message,
      ),
    );

    return res.json({ success: true, scheduled_at: newDate.toISOString() });
  } catch (err) {
    if (err.code === "P2002") {
      // Unique constraint race — another booking was created between our check and update
      return res
        .status(409)
        .json({
          error:
            "That time slot is no longer available. Please choose another.",
        });
    }
    console.error("[rescheduleBooking] Error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── GET /bookings/upcoming — next 10 upcoming CONFIRMED bookings (expert) ───
async function getUpcomingAppointments(req, res) {
  try {
    const expert_id = await getExpertIdForUser(req.user.id);
    if (!expert_id)
      return res.status(404).json({ error: "Expert profile not found" });

    const now = new Date();
    const bookings = await prisma.booking.findMany({
      where: {
        expert_id,
        scheduled_at: { gt: now },
        status: "CONFIRMED",
        // Events have their own tab (GET /bookings/events)
        service: { OR: [{ cluster: null }, { cluster: { not: "EVENT" } }] },
      },
      orderBy: { scheduled_at: "asc" },
      take: 10,
      include: {
        // Invoicing fields are scoped to this expert's own bookings only — never
        // exposed on cross-expert list/search/export endpoints.
        parent: {
          select: { name: true, email: true },
        },
        service: {
          select: { title: true, duration_minutes: true, format: true },
        },
        consent: { select: BILLING_SNAPSHOT_SELECT },
      },
    });

    return res.json(bookings.map(expertBookingView));
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── GET /bookings/calendar — CONFIRMED bookings in date range (expert view) ──
async function getCalendarBookings(req, res) {
  const { from, to } = req.query;

  try {
    const expert_id = await getExpertIdForUser(req.user.id);
    if (!expert_id)
      return res.status(404).json({ error: "Expert profile not found" });

    const where = {
      expert_id,
      status: "CONFIRMED", // only confirmed bookings appear on calendar
    };

    if (from || to) {
      where.scheduled_at = {};
      if (from) where.scheduled_at.gte = new Date(from);
      if (to) where.scheduled_at.lte = new Date(to);
    }

    const bookings = await prisma.booking.findMany({
      where,
      orderBy: { scheduled_at: "asc" },
      include: {
        parent: { select: { name: true, email: true } },
        service: { select: { title: true, format: true } },
      },
    });

    return res.json(bookings.map(expertBookingView));
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── GET /bookings/events/:serviceId/attendees — expert's attendee list ──────
//
// Every parent currently booked into one event (any non-cancelled booking).
// Attendees never see each other — this is an expert-only view.
async function getExpertEvents(req, res) {
  try {
    const expertId = await getExpertIdForUser(req.user.id);
    if (!expertId) return res.status(404).json({ error: "Expert profile not found" });

    const events = await prisma.service.findMany({
      where: {
        expert_id: expertId,
        cluster: "EVENT",
        event_starts_at: { gt: new Date() },
        OR: [{ review_status: "APPROVED" }, { bookings: { some: {} } }],
      },
      orderBy: { event_starts_at: "asc" },
      select: {
        id: true,
        title: true,
        format: true,
        capacity: true,
        is_active: true,
        event_starts_at: true,
        duration_minutes: true,
        bookings: {
          where: { status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT", "CANCELLED", "REFUNDED"] } },
          orderBy: { created_at: "asc" },
          include: {
            parent: { select: { name: true, email: true } },
            service: {
              select: {
                title: true, duration_minutes: true, format: true, cluster: true,
                event_venue_name: true, event_address: true, event_postcode: true, event_city: true,
              },
            },
            consent: { select: BILLING_SNAPSHOT_SELECT },
          },
        },
      },
    });

    return res.json(events.map((e) => ({ ...e, bookings: e.bookings.map(expertBookingView) })));
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function getEventAttendees(req, res) {
  const { serviceId } = req.params;

  try {
    const expertId = await getExpertIdForUser(req.user.id);
    if (!expertId) return res.status(404).json({ error: "Expert profile not found" });

    const service = await prisma.service.findUnique({ where: { id: parseInt(serviceId) } });
    if (!service || service.expert_id !== expertId) {
      return res.status(404).json({ error: "Service not found" });
    }
    if (service.cluster !== "EVENT") {
      return res.status(400).json({ error: "This service is not an event." });
    }

    const bookings = await prisma.booking.findMany({
      where: {
        service_id: service.id,
        status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT", "CANCELLED", "REFUNDED"] },
      },
      orderBy: { created_at: "asc" },
      select: {
        id: true,
        status: true,
        amount: true,
        currency: true,
        created_at: true,
        parent: { select: { name: true, email: true } },
      },
    });

    return res.json({
      service: { id: service.id, title: service.title, capacity: service.capacity, eventStartsAt: service.event_starts_at },
      attendees: bookings,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── PATCH /bookings/:id/complete — save expert session note (status unchanged) ─
// Status is managed automatically by the markCompletedBookings cron job.
async function markBookingComplete(req, res) {
  const { id } = req.params;
  const { note } = req.body;

  if (typeof note !== "string") {
    return res.status(400).json({ error: "note must be a string" });
  }

  try {
    const expert_id = await getExpertIdForUser(req.user.id);
    if (!expert_id)
      return res.status(404).json({ error: "Expert profile not found" });

    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
    });
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.expert_id !== expert_id)
      return res.status(403).json({ error: "Access denied" });
    if (!["CONFIRMED", "COMPLETED"].includes(booking.status)) {
      return res
        .status(400)
        .json({
          error: "Notes can only be added to confirmed or completed bookings",
        });
    }

    const updated = await prisma.booking.update({
      where: { id: parseInt(id) },
      data: { expert_note: note.trim() || null },
    });
    return res.json({
      status: updated.status,
      expert_note: updated.expert_note,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── PATCH /bookings/:id/expert-note — save/update expert private notes ───────
async function saveExpertNote(req, res) {
  const { id } = req.params;
  const { note } = req.body;

  if (typeof note !== "string") {
    return res.status(400).json({ error: "note must be a string" });
  }

  try {
    const expert_id = await getExpertIdForUser(req.user.id);
    if (!expert_id)
      return res.status(404).json({ error: "Expert profile not found" });

    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
    });
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.expert_id !== expert_id)
      return res.status(403).json({ error: "Access denied" });

    const updated = await prisma.booking.update({
      where: { id: parseInt(id) },
      data: { expert_note: note.trim() || null },
    });
    return res.json({ expert_note: updated.expert_note });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── GET /bookings/past — paginated session history for the expert ────────────
async function getPastAppointments(req, res) {
  try {
    const expert_id = await getExpertIdForUser(req.user.id);
    if (!expert_id)
      return res.status(404).json({ error: "Expert profile not found" });

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = 20;
    const skip = (page - 1) * limit;
    const now = new Date();

    const where = {
      expert_id,
      OR: [
        { status: "CONFIRMED", scheduled_at: { lt: now } },
        { status: "COMPLETED" },
        { status: "CANCELLED" },
        { status: "REFUNDED" },
      ],
    };

    const [total, bookings] = await Promise.all([
      prisma.booking.count({ where }),
      prisma.booking.findMany({
        where,
        orderBy: { scheduled_at: "desc" },
        skip,
        take: limit,
        include: {
          parent: { select: { name: true, email: true } },
          service: { select: { title: true, duration_minutes: true } },
          consent: { select: BILLING_SNAPSHOT_SELECT },
        },
      }),
    ]);

    return res.json({ bookings: bookings.map(expertBookingView), total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── POST /bookings/:id/verify-payment — reconcile if webhook was missed ──────
//
// Called by BookingStatusPage after polling times out with status still
// PENDING_PAYMENT. Checks the PaymentIntent status directly with Stripe
// and confirms the booking if the payment succeeded.  Safe to call multiple
// times — the status guard makes it idempotent.
//
async function verifyPayment(req, res) {
  const { id } = req.params;

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
      include: {
        parent: {
          select: {
            id: true,
            name: true,
            email: true,
            // Forwarded to the expert for home-visit bookings only — the
            // gating lives at the send site, not here.
            phone: true,
            language: true,
            timezone: true,
            notify_booking_confirmation: true,
            notify_session_reminder: true,
          },
        },
        expert: {
          select: {
            address_street: true,
            address_city: true,
            address_postcode: true,
            address_country: true,
            business_info: { select: { address_country: true } },
            timezone: true,
            notify_new_booking: true,
            user: { select: { name: true, email: true, language: true } },
          },
        },
        service: { select: { title: true, description: true, cluster: true, capacity: true, event_venue_name: true, event_address: true, event_postcode: true, event_city: true, video_link: true } },
        consent: { select: { language: true, withdrawal_applicable: true, ...BILLING_SNAPSHOT_SELECT } },
      },
    });

    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.parent_id !== req.user.id)
      return res.status(403).json({ error: "Access denied" });

    // Already resolved — nothing to do
    if (booking.status !== "PENDING_PAYMENT") {
      return res.json({ status: booking.status });
    }

    if (!booking.stripe_payment_intent_id) {
      return res
        .status(400)
        .json({ error: "No payment intent on record for this booking" });
    }

    const pi = await stripe.paymentIntents.retrieve(
      booking.stripe_payment_intent_id,
    );

    if (pi.status !== "succeeded") {
      // Payment genuinely not completed — return current state
      return res.json({ status: booking.status, pi_status: pi.status });
    }

    // Payment succeeded but webhook was missed — self-heal
    console.log(
      `[verifyPayment] Reconciling booking ${booking.id} — PI ${pi.id} succeeded but webhook not received`,
    );

    const sessionEndTime = new Date(
      booking.scheduled_at.getTime() + booking.duration_minutes * 60 * 1000,
    );
    const transferDueAt = new Date(
      sessionEndTime.getTime() + PAYOUT_HOLD_MS,
    );

    await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status: "CONFIRMED",
        stripe_charge_id: pi.latest_charge || null,
        transfer_status: "pending",
        transfer_due_at: transferDueAt,
      },
    });

    logAudit(
      booking.parent_id,
      "BOOKING_CONFIRMED",
      "PARENT",
      booking.parent_id,
      `Booking #${booking.id} confirmed (reconciled)`,
    );

    // Fire confirmation emails (same as webhook handler). Practice address is
    // localised per recipient (country name follows the email language).
    // Billing details are a per-booking snapshot (spec v1.7 §8) — collected
    // fresh for every booking, never read live from the parent's profile.
    const parentAddressVerify = [
      booking.consent?.billing_address,
      booking.consent?.billing_postcode,
      booking.consent?.billing_town,
      booking.consent?.billing_province,
      booking.consent?.billing_country,
    ]
      .filter(Boolean)
      .join(", ");
    const isEventBooking = booking.service.cluster === "EVENT";

    if (booking.parent.notify_booking_confirmation !== false) {
      const confirmationLanguage = booking.consent?.language || booking.parent.language || "en";
      if (isEventBooking) {
        getLegalDocLinks(confirmationLanguage).then(({ eventTermsUrl }) => {
          sendEventBookingConfirmationEmail({
            to: booking.parent.email,
            parentName: booking.parent.name,
            expertName: booking.expert.user.name,
            eventTitle: booking.service.title,
            eventDescription: booking.service.description,
            format: booking.format,
            scheduledAt: booking.scheduled_at,
            durationMinutes: booking.duration_minutes,
            eventVenueName: booking.service.event_venue_name,
            eventAddress: booking.service.event_address,
            eventPostcode: booking.service.event_postcode,
            eventCity: booking.service.event_city,
            amount: booking.amount,
            currency: booking.currency,
            bookingId: booking.id,
            recipientTimezone: booking.parent.timezone || booking.expert.timezone,
            language: confirmationLanguage,
            eventTermsUrl,
          });
        }).catch((e) => console.error("[verifyPayment] Event parent confirmation email failed:", e.message));
      } else {
        const expertAddressVerify = practiceAddressLine(booking.expert, confirmationLanguage);
        getLegalDocLinks(confirmationLanguage).then((legalLinks) => {
          sendBookingConfirmationEmail({
            to: booking.parent.email,
            name: booking.parent.name,
            expertName: booking.expert.user.name,
            serviceTitle: booking.service.title,
            format: booking.format,
            scheduledAt: booking.scheduled_at,
            durationMinutes: booking.duration_minutes,
            location:
              usesExpertAddress(booking.format)
                ? expertAddressVerify || undefined
                : undefined,
            language: confirmationLanguage,
            amount: booking.amount,
            currency: booking.currency,
            userTimezone: booking.parent.timezone || booking.expert.timezone,
            withdrawalApplicable: booking.consent?.withdrawal_applicable,
            bookingId: booking.id,
            ...legalLinks,
          });
        }).catch((e) =>
          console.error(
            "[verifyPayment] Parent confirmation email failed:",
            e.message,
          ),
        );
      }
    }

    // Late booking: the 24h reminder cron will never catch this one (it's
    // already inside its own window), so send it — with the video
    // link/venue — right now instead.
    if (isEventBooking && booking.scheduled_at.getTime() - Date.now() < 24 * 60 * 60 * 1000) {
      await prisma.booking.update({ where: { id: booking.id }, data: { reminder_24h_sent: true } });
      if (booking.parent.notify_session_reminder !== false) {
        const reminderLanguage = booking.consent?.language || booking.parent.language || "en";
        sendEventReminderEmail({
          to: booking.parent.email,
          parentName: booking.parent.name,
          expertName: booking.expert.user.name,
          eventTitle: booking.service.title,
          format: booking.format,
          scheduledAt: booking.scheduled_at,
          eventVenueName: booking.service.event_venue_name,
          eventAddress: booking.service.event_address,
          eventPostcode: booking.service.event_postcode,
          eventCity: booking.service.event_city,
          videoLink: booking.service.video_link,
          bookingId: booking.id,
          recipientTimezone: booking.parent.timezone || booking.expert.timezone,
          language: reminderLanguage,
        }).catch((e) => console.error("[verifyPayment] Late-booking event reminder failed:", e.message));
      }
    }

    if (booking.expert.notify_new_booking !== false) {
      const expertLanguage = booking.expert.user.language || "en";
      if (isEventBooking) {
        prisma.booking.count({
          where: {
            service_id: booking.service_id,
            status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT"] },
          },
        }).then((bookedCount) => {
          const totalSpots = booking.service.capacity;
          const spotsRemaining = Math.max(0, totalSpots - bookedCount);
          return sendEventNewBookingNotificationEmail({
            to: booking.expert.user.email,
            eventId: booking.service_id,
            expertName: booking.expert.user.name,
            parentName: booking.parent.name,
            eventTitle: booking.service.title,
            format: booking.format,
            scheduledAt: booking.scheduled_at,
            durationMinutes: booking.duration_minutes,
            eventVenueName: booking.service.event_venue_name,
            eventAddress: booking.service.event_address,
            eventPostcode: booking.service.event_postcode,
            eventCity: booking.service.event_city,
            spotsRemaining,
            totalSpots,
            eventNowFull: spotsRemaining <= 0,
            videoLink: booking.service.video_link,
            amount: booking.amount,
            currency: booking.currency,
            bookingId: booking.id,
            timezone: booking.expert.timezone,
            language: expertLanguage,
          });
        }).catch((e) => console.error("[verifyPayment] Event expert notification email failed:", e.message));
      } else {
        const expertAddressVerify = practiceAddressLine(booking.expert, expertLanguage);
        getLegalDocLinks(expertLanguage).then(({ policyUrl }) => {
          sendNewBookingNotificationEmail({
            to: booking.expert.user.email,
            expertName: booking.expert.user.name,
            parentName: booking.parent.name,
            parentEmail: booking.parent.email,
            // Home visits only — the expert travels to the parent, so they need
            // to reach them to agree the address. Withheld for every other format.
            parentPhone: isHomeVisit(booking.format) ? booking.parent.phone : null,
            serviceTitle: booking.service.title,
            format: booking.format,
            scheduledAt: booking.scheduled_at,
            durationMinutes: booking.duration_minutes,
            location:
              usesExpertAddress(booking.format)
                ? expertAddressVerify || undefined
                : undefined,
            amount: booking.amount,
            currency: booking.currency,
            bookingId: booking.id,
            timezone: booking.expert.timezone,
            language: expertLanguage,
            policyUrl,
            parentAddress: parentAddressVerify || undefined,
            parentFiscalCode: booking.consent?.billing_fiscal_code || undefined,
            parentInvoiceHolder: booking.consent?.billing_invoice_holder || undefined,
          });
        }).catch((e) =>
          console.error(
            "[verifyPayment] Expert notification email failed:",
            e.message,
          ),
        );
      }
    }

    return res.json({ status: "CONFIRMED" });
  } catch (err) {
    console.error("[verifyPayment]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── PATCH /bookings/:id/link-sent — expert marks session link as sent ───────
async function markSessionLinkSent(req, res) {
  const { id } = req.params;

  try {
    const expert_id = await getExpertIdForUser(req.user.id);
    if (!expert_id)
      return res.status(404).json({ error: "Expert profile not found" });

    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
    });
    if (!booking || booking.expert_id !== expert_id) {
      return res.status(404).json({ error: "Booking not found" });
    }

    const updated = await prisma.booking.update({
      where: { id: parseInt(id) },
      data: { session_link_sent: true },
    });

    return res.json(expertBookingView(updated));
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── POST /bookings/:id/expert-cancel — expert cancels a confirmed booking ─────
//
// Always issues a full refund regardless of timing, then emails the parent.
//
// Shared by expertCancelBooking (one booking, HTTP) and expertCancelEvent
// (every attendee of an event, looped) — everything from issuing the refund
// through notifying the parent/expert. Expects `booking` already loaded with
// the includes both callers use. Returns { stripeRefund, platformFunded } or
// throws (caller decides how to translate that into a response).
async function performExpertCancellation(booking, actingUserId, { sendExpertConfirmation = true, wholeEventCancel = false, reason = null } = {}) {
  const cancelledAt = new Date();
  let stripeRefund = null;
    let platformFunded = false;
    const refundedAmount = parseFloat(booking.amount) || 0;
    // Only an explicitly-given reason is ever shown to the parent — the
    // internal DB fallback string below is never surfaced as "a message from
    // the expert".
    const givenReason = reason && reason.trim() ? reason.trim() : null;

    if (booking.status === "CONFIRMED" && booking.stripe_payment_intent_id) {
      let chargeId = booking.stripe_charge_id;
      if (!chargeId) {
        try {
          const pi = await stripe.paymentIntents.retrieve(
            booking.stripe_payment_intent_id,
          );
          chargeId = pi.latest_charge;
        } catch (piErr) {
          console.error(
            "[expertCancelBooking] Failed to retrieve PaymentIntent:",
            piErr.message,
          );
        }
      }
      if (chargeId) {
        // Expert cancellations always issue a full refund (no amount = full charge).
        // Idempotency key is stable per booking so a retry returns the same refund.
        try {
          const result = await createRefundWithFallback({
            bookingId: booking.id,
            chargeId,
            amountPence: undefined, // full refund
            idempotencyKey: `booking-${booking.id}-expert-cancel`,
            shouldReverseTransfer: booking.transfer_status !== "completed",
          });
          stripeRefund = result.refund;
          platformFunded = result.platformFunded;
        } catch (refundErr) {
          // Refund failure must NOT block the cancellation — the booking is still
          // marked CANCELLED below. Admin must manually process the refund.
          console.error(
            "[expertCancelBooking] Stripe refund failed:",
            refundErr.message,
            refundErr.code,
          );
          await prisma.booking
            .update({
              where: { id: booking.id },
              data: {
                internal_admin_note: `Expert cancel: Stripe refund failed (${refundErr.code || refundErr.message}) — manual full refund required for parent.`,
              },
            })
            .catch(() => {});
        }
      }
    } else if (
      booking.status === "PENDING_PAYMENT" &&
      booking.stripe_payment_intent_id
    ) {
      try {
        await stripe.paymentIntents.cancel(booking.stripe_payment_intent_id);
      } catch (_) {
        /* may already be expired */
      }
    }

    await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status: booking.status === "CONFIRMED" ? "REFUNDED" : "CANCELLED",
        cancellation_reason: givenReason || "Cancelled by expert",
        cancelled_at: cancelledAt,
        transfer_status: "skipped",
        ...(stripeRefund
          ? {
              stripe_refund_id: stripeRefund.id,
              refund_status: stripeRefund.status,
              refund_amount: refundedAmount,
              refunded_at: new Date(),
              ...(platformFunded
                ? {
                    internal_admin_note:
                      "Expert cancel: platform-funded full refund — expert balance/account issue. Manual recovery required.",
                  }
                : {}),
            }
          : {}),
      },
    });

    console.log(
      `[expertCancelBooking] booking=${booking.id} cancelled by expert user=${actingUserId} refund=${stripeRefund?.id || "none"} platform_funded=${platformFunded}`,
    );

    // Same as a parent self-cancelling: freeing one attendee's spot on an
    // event that auto-closed because it was full should reopen it (an event the
    // expert switched off by hand stays off), unless the
    // caller is cancelling the whole event (expertCancelEvent forces
    // is_active back to false once its loop finishes).
    if (booking.service.cluster === "EVENT" && !booking.service.is_active && booking.service.capacity) {
      const stillBookedCount = await prisma.booking.count({
        where: {
          service_id: booking.service.id,
          status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT"] },
        },
      });
      if (shouldReopenAfterCancellation({ isActive: booking.service.is_active, capacity: booking.service.capacity, stillBookedCount })) {
        await prisma.service.update({ where: { id: booking.service.id }, data: { is_active: true } });
      }
    }

    logAudit(
      actingUserId,
      "BOOKING_CANCELLED_BY_EXPERT",
      "PARENT",
      booking.parent_id,
      `Booking #${booking.id} cancelled by specialist${stripeRefund ? " · full refund issued" : " · refund pending manual action"}`,
    );
    if (platformFunded) {
      logAudit(
        actingUserId,
        "REFUND_PLATFORM_FUNDED",
        "PARENT",
        booking.expert_id,
        `Booking #${booking.id}: expert-cancel full refund platform-funded — expert balance/account issue. Manual recovery needed.`,
      );
    }

    // Email the parent — fire-and-forget. Sent once the refund has actually
    // succeeded, OR there was never anything to refund in the first place
    // (a free booking never had a payment intent) — never claim "a full
    // refund has been issued" when a paid booking's refund attempt failed.
    const nothingToRefund = !booking.stripe_payment_intent_id;
    if (
      booking.status === "CONFIRMED" &&
      booking.parent.notify_expert_cancellation !== false &&
      (stripeRefund || nothingToRefund)
    ) {
      const parentLanguage = booking.consent?.language || booking.parent.language || "en";
      if (wholeEventCancel && booking.service.cluster === "EVENT") {
        sendEventCancelledByExpertEmail({
          to: booking.parent.email,
          parentName: booking.parent.name,
          expertName: booking.expert.user.name,
          eventTitle: booking.service.title,
          scheduledAt: booking.scheduled_at,
          format: booking.format,
          cancellationReason: givenReason,
          isFree: refundedAmount === 0,
          amount: refundedAmount,
          currency: booking.currency || "EUR",
          bookingId: booking.id,
          recipientTimezone: booking.parent.timezone || booking.expert.timezone,
          language: parentLanguage,
        }).catch((e) =>
          console.error("[Email] Event cancelled-by-expert email failed:", e.message),
        );
      } else {
        sendExpertCancelledSessionEmail({
          to: booking.parent.email,
          parentName: booking.parent.name,
          expertName: booking.expert.user.name,
          serviceTitle: booking.service.title,
          scheduledAt: booking.scheduled_at,
          amount: refundedAmount,
          currency: booking.currency || "EUR",
          bookingId: booking.id,
          timezone: booking.parent.timezone || booking.expert.timezone,
          language: parentLanguage,
          isEvent: booking.service.cluster === "EVENT",
        }).catch((e) =>
          console.error("[Email] Expert cancel parent email failed:", e.message),
        );
      }
    }

    // Confirm to the expert what their cancellation caused — same trigger
    // point and same free-booking allowance as the parent email above,
    // independent of the parent's own notification preference. Suppressed
    // for a bulk whole-event cancel, which sends one summary instead of one
    // email per attendee.
    if (sendExpertConfirmation && booking.status === "CONFIRMED" && (stripeRefund || nothingToRefund)) {
      sendExpertCancellationConfirmationEmail({
        to: booking.expert.user.email,
        expertName: booking.expert.user.name,
        parentName: booking.parent.name,
        serviceTitle: booking.service.title,
        scheduledAt: booking.scheduled_at,
        bookingId: booking.id,
        timezone: booking.expert.timezone,
        language: booking.expert.user.language,
        isFree: refundedAmount === 0,
      }).catch((e) =>
        console.error("[Email] Expert cancellation confirmation email failed:", e.message),
      );
    }

    return { stripeRefund, platformFunded };
}

// ─── POST /bookings/:id/expert-cancel — expert cancels a confirmed booking ────
//
// Always issues a full refund regardless of timing, then emails the parent.
//
async function expertCancelBooking(req, res) {
  const { id } = req.params;

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
      include: {
        parent: {
          select: { name: true, email: true, notify_expert_cancellation: true, timezone: true, language: true },
        },
        expert: {
          select: {
            user_id: true,
            timezone: true,
            user: { select: { name: true, email: true, language: true } },
          },
        },
        service: { select: { id: true, title: true, cluster: true, capacity: true, is_active: true } },
        consent: { select: { language: true } },
      },
    });

    if (!booking) return res.status(404).json({ error: "Booking not found" });

    // Only the expert who owns this booking can cancel it
    if (booking.expert.user_id !== req.user.id) {
      return res.status(403).json({ error: "Access denied" });
    }

    if (!["CONFIRMED", "PENDING_PAYMENT"].includes(booking.status)) {
      return res
        .status(400)
        .json({
          error: `Booking cannot be cancelled (current status: ${booking.status})`,
        });
    }

    await performExpertCancellation(booking, req.user.id);
    return res.json({ success: true });
  } catch (err) {
    console.error("[expertCancelBooking] Error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── POST /services/:serviceId/cancel-event — expert cancels an entire event ──
//
// Cancels every still-active booking against this event, refunding each
// attendee through the same path as a single expert-cancel (one booking's
// refund failing never blocks the others). Leaves the service deactivated —
// the event is off, not merely down one attendee.
async function expertCancelEvent(req, res) {
  const { serviceId } = req.params;
  const { reason } = req.body || {};

  try {
    const service = await prisma.service.findUnique({ where: { id: parseInt(serviceId) } });
    if (!service) return res.status(404).json({ error: "Service not found" });

    const expertId = await getExpertIdForUser(req.user.id);
    if (!expertId || service.expert_id !== expertId) {
      return res.status(403).json({ error: "Access denied" });
    }
    if (service.cluster !== "EVENT") {
      return res.status(400).json({ error: "This service is not an event." });
    }

    const bookings = await prisma.booking.findMany({
      where: { service_id: service.id, status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT"] } },
      include: {
        parent: {
          select: { name: true, email: true, notify_expert_cancellation: true, timezone: true, language: true },
        },
        expert: {
          select: {
            user_id: true,
            timezone: true,
            user: { select: { name: true, email: true, language: true } },
          },
        },
        service: { select: { id: true, title: true, cluster: true, capacity: true, is_active: true } },
        consent: { select: { language: true } },
      },
    });

    let cancelled = 0;
    let failed = 0;
    for (const booking of bookings) {
      try {
        await performExpertCancellation(booking, req.user.id, { sendExpertConfirmation: false, wholeEventCancel: true, reason });
        cancelled += 1;
      } catch (err) {
        failed += 1;
        console.error(`[expertCancelEvent] booking=${booking.id} failed:`, err.message);
      }
    }

    // The whole event is off — force this regardless of what the per-booking
    // reactivation logic did while the loop was running.
    await prisma.service.update({ where: { id: service.id }, data: { is_active: false } });

    // Cancelled events are archived off the website (the 5-min event job would also catch this).
    require("../services/webflow.service").syncEvent(service.id, { source: "edit" })
      .catch(err => console.error("[Webflow] Event archive after cancel failed:", err.message));

    // One confirmation for the whole event (the per-booking expert email is
    // suppressed above). It also removes the event from the expert's calendar.
    if (bookings.length > 0 && cancelled > 0) {
      const { expert } = bookings[0];
      sendExpertEventCancelledConfirmationEmail({
        to: expert.user.email,
        expertName: expert.user.name,
        eventTitle: service.title,
        eventId: service.id,
        scheduledAt: bookings[0].scheduled_at,
        attendeeCount: cancelled,
        timezone: expert.timezone,
        language: expert.user.language,
      }).catch((e) =>
        console.error("[Email] Expert event cancellation confirmation failed:", e.message),
      );
    }

    logAudit(req.user.id, "EVENT_CANCELLED_BY_EXPERT", "SERVICE", service.id,
      `Event #${service.id} cancelled — ${cancelled} attendee(s) refunded${failed ? `, ${failed} failed and need manual follow-up` : ""}.`);

    return res.json({ success: true, cancelled, failed });
  } catch (err) {
    console.error("[expertCancelEvent] Error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── POST /bookings/:id/abandon — parent exits checkout, releases the slot ────
//
// Called when the parent clicks "Edit booking" on the payment screen.
// Cancels the Stripe PaymentIntent (so no money is collected) and deletes the
// PENDING_PAYMENT booking row so the slot is immediately available for others.
// Deletion (not cancellation) is intentional — same pattern as PaymentIntent
// failure cleanup — so the unique-constraint slot is truly freed.
//
async function abandonBooking(req, res) {
  const { id } = req.params;

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
    });

    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.parent_id !== req.user.id) {
      return res.status(403).json({ error: "Access denied" });
    }
    if (booking.status !== "PENDING_PAYMENT") {
      return res
        .status(400)
        .json({ error: "Only pending-payment bookings can be abandoned" });
    }

    // Cancel the PaymentIntent so Stripe never charges the card
    if (booking.stripe_payment_intent_id) {
      try {
        await stripe.paymentIntents.cancel(booking.stripe_payment_intent_id);
      } catch (e) {
        // PI may already be expired/cancelled — log and continue
        console.warn(
          `[abandonBooking] PI cancel skipped for ${booking.stripe_payment_intent_id}:`,
          e.message,
        );
      }
    }

    // Delete the row — frees the unique (expert_id, scheduled_at) slot
    await prisma.booking.delete({ where: { id: booking.id } });

    console.log(
      `[abandonBooking] booking=${booking.id} deleted — slot released for parent=${req.user.id}`,
    );
    return res.json({ success: true });
  } catch (err) {
    console.error("[abandonBooking] Error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

module.exports = {
  createBooking,
  getBookingById,
  getMyBookings,
  verifyPayment,
  cancelBooking,
  abandonBooking,
  rescheduleBooking,
  expertCancelBooking,
  expertCancelEvent,
  getEventAttendees,
  getExpertEvents,
  getUpcomingAppointments,
  getPastAppointments,
  getCalendarBookings,
  markSessionLinkSent,
  markBookingComplete,
  saveExpertNote,
  reportImLate,
};
