const prisma = require('../prisma/client');
const webflowService = require('../services/webflow.service');
const { PRICE_LIMITS } = require('../constants/currency');
const { SERVICE_FORMATS } = require('../constants/format');
const { countryKeyFromIso, sanitizeHomeVisitAreas } = require('../constants/homeVisitAreas');
const { logAudit } = require('../utils/auditLog');
const { zonedToUTC, parseWallClockDateTime } = require('../utils/timezone');
const { normaliseLearningPoints } = require('../utils/eventLearningPoints');
const { resendEventLinkToParticipants } = require('../jobs/sendEventReminders');

const VALID_FORMATS    = SERVICE_FORMATS;
const VALID_CLUSTERS   = ['FOR_PARENTS', 'FOR_BABY', 'FOR_FAMILY', 'PACKAGE', 'GIFT', 'EVENT'];
// Events are always a single scheduled occurrence, delivered online or
// in-person — "home visit" has no meaning for a one-off group gathering.
const EVENT_FORMATS = ['ONLINE', 'IN_PERSON'];
const EVENT_FORMAT_ERROR = `Events must be delivered as one of: ${EVENT_FORMATS.join(', ')}.`;
// Minimum lead time between "now" and an event's start — stops an expert
// from publishing something nobody could realistically book in time.
const EVENT_MIN_LEAD_TIME_MS = 24 * 60 * 60 * 1000;
const EVENT_LEAD_TIME_ERROR = 'Event date and time must be at least 24 hours from now.';

// Areas an expert covers for a HOME_VISIT service are picked from a fixed
// region → province/landsdel/county dataset scoped to their practice-address
// country (see constants/homeVisitAreas.js). Home visit is only offered where
// that dataset exists — currently Italy, Denmark, and the United Kingdom.
const HOME_VISIT_COUNTRY_ERROR =
  'Home visit services are only available for experts whose practice address is in Italy, Denmark, or the United Kingdom.';
const HOME_VISIT_AREAS_ERROR =
  'Select at least one region and province you cover for home visit services.';

async function getExpertIdForUser(userId) {
  const expert = await prisma.expert.findUnique({ where: { user_id: userId } });
  return expert ? expert.id : null;
}

// An event sets its own date/time directly rather than drawing from the
// expert's weekly availability, so nothing else automatically keeps it off
// their calendar the way normal service bookings do (those are generated
// from — and therefore already exclude — each other). Checked whenever an
// event's date or duration is set: true overlap (not just an exact-start
// match) against the expert's confirmed/pending bookings, and against any
// other event of theirs. `excludeServiceId` leaves the service being saved
// (and its own attendees' bookings) out of its own conflict check.
async function findEventConflictError(expertId, startDate, durationMinutes, excludeServiceId) {
  const endDate = new Date(startDate.getTime() + durationMinutes * 60 * 1000);
  // 8 hours is the longest a booking or event can run (duration is capped at
  // 480 minutes elsewhere) — so nothing starting earlier than this could
  // still be running into our start time.
  const windowStart = new Date(startDate.getTime() - 8 * 60 * 60 * 1000);

  const [bookings, otherEvents] = await Promise.all([
    prisma.booking.findMany({
      where: {
        expert_id: expertId,
        status: { in: ['PENDING', 'CONFIRMED', 'PENDING_PAYMENT'] },
        scheduled_at: { gte: windowStart, lt: endDate },
        ...(excludeServiceId != null ? { service_id: { not: excludeServiceId } } : {}),
      },
      select: { scheduled_at: true, duration_minutes: true },
    }),
    prisma.service.findMany({
      where: {
        expert_id: expertId,
        cluster: 'EVENT',
        event_starts_at: { gte: windowStart, lt: endDate },
        ...(excludeServiceId != null ? { id: { not: excludeServiceId } } : {}),
      },
      select: { event_starts_at: true, duration_minutes: true },
    }),
  ]);

  const overlaps = (otherStart, otherDuration) => {
    const otherEnd = new Date(otherStart.getTime() + otherDuration * 60 * 1000);
    return otherStart < endDate && otherEnd > startDate;
  };

  if (bookings.some((b) => overlaps(b.scheduled_at, b.duration_minutes))) {
    return 'This time conflicts with an existing booking on your calendar. Please choose a different date and time.';
  }
  if (otherEvents.some((e) => overlaps(e.event_starts_at, e.duration_minutes))) {
    return 'This time conflicts with another event you have scheduled. Please choose a different date and time.';
  }
  return null;
}

// Logged whenever a request tries to write a currency other than the
// expert's confirmed account currency — covers both explicit picks and stale
// records slipping through an edit. Kept in the audit trail so a pattern of
// attempts (e.g. a stale client) is visible to admins.
function logCurrencyRejection(actorUserId, serviceId, attempted, expected) {
  console.error(
    `[Currency] Rejected — service=${serviceId ?? '(new)'} attempted=${attempted} expected=${expected}`
  );
  if (serviceId) {
    logAudit(actorUserId, 'SERVICE_CURRENCY_REJECTED', 'SERVICE', serviceId,
      `Attempted currency ${attempted} does not match confirmed account currency ${expected}.`);
  }
}

async function createService(req, res) {
  const {
    title, description, duration_minutes, price, format, cluster, home_visit_areas,
    event_starts_at, capacity, event_venue_name, event_address, event_postcode, event_city, video_link,
    learning_points, baby_welcome, stroller_access,
  } = req.body;

  if (!title || !description || !duration_minutes || price === undefined || price === null || price === '' || !format || !cluster) {
    return res.status(400).json({ error: 'title, description, duration_minutes, price, format, and cluster are required.' });
  }
  if (title.trim().length > 80) {
    return res.status(400).json({ error: 'Service title must be 80 characters or fewer.' });
  }
  if (description && description.trim().length > 700) {
    return res.status(400).json({ error: 'Description must be 700 characters or fewer.' });
  }
  const dur = parseInt(duration_minutes);
  if (isNaN(dur) || dur < 15 || dur > 480) {
    return res.status(400).json({ error: 'Duration must be between 15 and 480 minutes.' });
  }
  if (!VALID_FORMATS.includes(format)) {
    return res.status(400).json({ error: `Invalid format. Must be one of ${VALID_FORMATS.join(', ')}.` });
  }
  if (!VALID_CLUSTERS.includes(cluster)) {
    return res.status(400).json({ error: 'Invalid cluster. Must be FOR_PARENTS, FOR_BABY, FOR_FAMILY, PACKAGE, GIFT, or EVENT.' });
  }

  const isEvent = cluster === 'EVENT';
  if (isEvent && !EVENT_FORMATS.includes(format)) {
    return res.status(400).json({ error: EVENT_FORMAT_ERROR });
  }

  let eventStartsAtDate = null;
  let eventWallClock = null;
  let capacityVal = null;
  if (isEvent) {
    // The client sends a plain wall-clock string ("YYYY-MM-DDTHH:mm") with no
    // timezone info — it must be interpreted against the expert's registered
    // timezone (fetched below), never the browser's, so the conversion to an
    // absolute UTC instant happens once we have that.
    eventWallClock = parseWallClockDateTime(event_starts_at);
    if (!eventWallClock) {
      return res.status(400).json({ error: 'A valid event date and time is required.' });
    }
    capacityVal = parseInt(capacity);
    if (isNaN(capacityVal) || capacityVal < 1 || capacityVal > 1000) {
      return res.status(400).json({ error: 'Number of spots must be between 1 and 1000.' });
    }
    // In-person events happen at a venue the expert names per event — it has
    // no connection to their registered practice address.
    if (format === 'IN_PERSON') {
      if (!(event_venue_name || '').trim()) {
        return res.status(400).json({ error: 'Venue name is required for in-person events.' });
      }
      if (!(event_address || '').trim()) {
        return res.status(400).json({ error: 'Venue address is required for in-person events.' });
      }
      if (!(event_postcode || '').trim()) {
        return res.status(400).json({ error: 'Postcode is required for in-person events.' });
      }
      if (!(event_city || '').trim()) {
        return res.status(400).json({ error: 'City is required for in-person events.' });
      }
    }
    if (video_link && !/^https?:\/\/.+/i.test(video_link.trim())) {
      return res.status(400).json({ error: 'Video link must be a valid URL starting with http:// or https://.' });
    }
  }

  // Events must say what attendees will learn (at least 2 points, up to 6).
  let learningPointsClean = [];
  if (isEvent) {
    const lp = normaliseLearningPoints(learning_points);
    if (lp.error) return res.status(400).json({ error: lp.error });
    learningPointsClean = lp.points;
  }

  try {
    const expert = await prisma.expert.findUnique({ where: { user_id: req.user.id } });
    if (!expert) return res.status(404).json({ error: 'Expert profile not found' });
    const expert_id = expert.id;

    if (isEvent) {
      eventStartsAtDate = zonedToUTC(
        eventWallClock.year, eventWallClock.month, eventWallClock.day,
        eventWallClock.hour, eventWallClock.minute, expert.timezone || 'UTC',
      );
      if (eventStartsAtDate.getTime() < Date.now() + EVENT_MIN_LEAD_TIME_MS) {
        return res.status(400).json({ error: EVENT_LEAD_TIME_ERROR });
      }
      const conflictError = await findEventConflictError(expert_id, eventStartsAtDate, dur, null);
      if (conflictError) return res.status(409).json({ error: conflictError });
    }

    let sanitizedAreas = [];
    if (format === 'HOME_VISIT') {
      const countryKey = countryKeyFromIso(expert.address_country);
      if (!countryKey) {
        return res.status(400).json({ error: HOME_VISIT_COUNTRY_ERROR });
      }
      sanitizedAreas = sanitizeHomeVisitAreas(home_visit_areas, countryKey);
      if (sanitizedAreas.length === 0) {
        return res.status(400).json({ error: HOME_VISIT_AREAS_ERROR });
      }
    }

    // Currency is never taken from the request — it's anchored to the
    // expert's confirmed Stripe account currency (see expertCurrency.service.js).
    // Until Stripe has reported one, there's no currency to price against
    // that isn't a guess, so service creation is blocked entirely.
    if (!expert.currency) {
      return res.status(400).json({
        error: 'Please finish connecting your Stripe account before adding services — we need your confirmed payout currency first.',
      });
    }
    const currency = expert.currency;

    const priceVal = parseFloat(price);
    const limits   = PRICE_LIMITS[currency] || PRICE_LIMITS.EUR;
    // Events may be free — the per-currency minimum exists to keep 1:1 session
    // pricing sane, but has no bearing on a complimentary workshop.
    const minPrice = isEvent ? 0 : limits.min;
    if (isNaN(priceVal) || priceVal < minPrice || priceVal > limits.max) {
      return res.status(400).json({ error: `Price for ${currency} must be between ${minPrice} and ${limits.max}.` });
    }

    // Place new service at the end of the expert's current list
    const maxOrderResult = await prisma.service.aggregate({
      where: { expert_id },
      _max: { sort_order: true },
    });
    const sort_order = (maxOrderResult._max.sort_order ?? -1) + 1;

    const service = await prisma.service.create({
      data: {
        expert_id,
        title: title.trim(),
        description: description?.trim() || null,
        duration_minutes: parseInt(duration_minutes),
        price: priceVal,
        currency,
        format: format || null,
        home_visit_areas: sanitizedAreas,
        cluster: cluster || null,
        event_starts_at: isEvent ? eventStartsAtDate : null,
        capacity: isEvent ? capacityVal : null,
        event_venue_name: isEvent && format === 'IN_PERSON' ? event_venue_name.trim() : null,
        event_address: isEvent && format === 'IN_PERSON' ? event_address.trim() : null,
        event_postcode: isEvent && format === 'IN_PERSON' ? event_postcode.trim() : null,
        event_city: isEvent && format === 'IN_PERSON' ? event_city.trim() : null,
        video_link: isEvent && video_link ? video_link.trim() : null,
        learning_points: learningPointsClean,
        baby_welcome: isEvent && baby_welcome === true,
        stroller_access: isEvent && format === 'IN_PERSON' && stroller_access === true,
        is_active: false,
        sort_order,
        review_status: 'PENDING_REVIEW',
        submitted_at: new Date(),
      },
    });
    // A brand-new service is always pending admin review — there's no live
    // version yet, so the row itself is the reviewable item.
    return res.status(201).json({ service, pending: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
}

async function listServices(req, res) {
  try {
    const expert_id = await getExpertIdForUser(req.user.id);
    if (!expert_id) return res.status(404).json({ error: 'Expert profile not found' });

    const services = await prisma.service.findMany({
      where: { expert_id },
      orderBy: { sort_order: 'asc' },
      include: {
        draft: true,
        _count: { select: { bookings: { where: { status: { in: ['PENDING', 'CONFIRMED', 'PENDING_PAYMENT'] } } } } },
      },
    });
    return res.json(services);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
}

// Does a proposed content value differ from what the service currently holds?
function contentDiffers(service, key, value) {
  if (key === 'home_visit_areas') return JSON.stringify(value) !== JSON.stringify(service.home_visit_areas);
  if (key === 'learning_points') return JSON.stringify(value) !== JSON.stringify(service.learning_points);
  if (key === 'price') return value !== Number(service.price);
  if (key === 'event_starts_at') return value?.getTime() !== service.event_starts_at?.getTime();
  return value !== service[key];
}

const EVENT_LOCKED_ERROR = "This event already has bookings, so its date, time, format and venue can't be changed. To change them, cancel the event (everyone is refunded and notified) and create a new one.";

async function updateService(req, res) {
  const { id } = req.params;
  const {
    title, description, duration_minutes, price, currency, is_active, format, cluster, home_visit_areas,
    event_starts_at, capacity, event_venue_name, event_address, event_postcode, event_city, video_link,
    learning_points, baby_welcome, stroller_access,
  } = req.body;

  if (title !== undefined && title.trim().length > 80) {
    return res.status(400).json({ error: 'Service title must be 80 characters or fewer.' });
  }
  if (description !== undefined && description && description.trim().length > 700) {
    return res.status(400).json({ error: 'Description must be 700 characters or fewer.' });
  }
  if (duration_minutes !== undefined) {
    const dur = parseInt(duration_minutes);
    if (isNaN(dur) || dur < 15 || dur > 480) {
      return res.status(400).json({ error: 'Duration must be between 15 and 480 minutes.' });
    }
  }
  if (format !== undefined && format !== null && format !== '' && !VALID_FORMATS.includes(format)) {
    return res.status(400).json({ error: `Invalid format. Must be one of ${VALID_FORMATS.join(', ')}.` });
  }
  if (cluster !== undefined && cluster !== null && cluster !== '' && !VALID_CLUSTERS.includes(cluster)) {
    return res.status(400).json({ error: 'Invalid cluster. Must be FOR_PARENTS, FOR_BABY, FOR_FAMILY, PACKAGE, GIFT, or EVENT.' });
  }

  try {
    const expert = await prisma.expert.findUnique({ where: { user_id: req.user.id } });
    if (!expert) return res.status(404).json({ error: 'Expert profile not found' });
    const expert_id = expert.id;

    const service = await prisma.service.findUnique({ where: { id: parseInt(id) }, include: { draft: true } });
    if (!service || service.expert_id !== expert_id) {
      return res.status(404).json({ error: 'Service not found' });
    }

    // Home visit areas are only meaningful while the service's (possibly
    // just-updated) format is HOME_VISIT — required and re-sanitized against
    // whichever areas apply (new ones from this request, or the existing
    // ones if this update doesn't touch them). Switching away from
    // HOME_VISIT clears them so a later switch back doesn't resurrect a
    // stale, no-longer-reviewed list.
    const effectiveFormat = format !== undefined ? (format || null) : service.format;
    let sanitizedAreas;
    if (effectiveFormat === 'HOME_VISIT') {
      // Only (re)validate the area list when this request actually touches it
      // (or the format). A partial update that leaves both alone — an
      // is_active toggle, a price edit — must not trip over a legacy
      // free-text list that predates the region/province picker.
      if (home_visit_areas !== undefined || format !== undefined) {
        const countryKey = countryKeyFromIso(expert.address_country);
        if (!countryKey) {
          return res.status(400).json({ error: HOME_VISIT_COUNTRY_ERROR });
        }
        // Legacy free-text areas won't survive sanitisation — the expert has
        // to re-pick them from the dropdowns when they next edit the service.
        const sourceAreas = home_visit_areas !== undefined ? home_visit_areas : service.home_visit_areas;
        sanitizedAreas = sanitizeHomeVisitAreas(sourceAreas, countryKey);
        if (sanitizedAreas.length === 0) {
          return res.status(400).json({ error: HOME_VISIT_AREAS_ERROR });
        }
      }
    } else if (home_visit_areas !== undefined || (format !== undefined && service.home_visit_areas.length > 0)) {
      sanitizedAreas = [];
    }

    const effectiveCluster = cluster !== undefined ? (cluster || null) : service.cluster;
    const isEvent = effectiveCluster === 'EVENT';
    if (isEvent && !EVENT_FORMATS.includes(effectiveFormat)) {
      return res.status(400).json({ error: EVENT_FORMAT_ERROR });
    }

    let eventStartsAtDate;
    if (event_starts_at !== undefined) {
      // Same plain wall-clock string as createService — reinterpreted against
      // the expert's registered timezone, not the browser's.
      const wallClock = parseWallClockDateTime(event_starts_at);
      if (!wallClock) {
        return res.status(400).json({ error: 'A valid event date and time is required.' });
      }
      eventStartsAtDate = zonedToUTC(
        wallClock.year, wallClock.month, wallClock.day,
        wallClock.hour, wallClock.minute, expert.timezone || 'UTC',
      );
      // The 24h lead time applies to a date being set or moved — not to a date that is
      // simply resent unchanged, or nothing (e.g. adding a missing video link) could
      // be saved in the last 24h before the event.
      const unchanged = [service.event_starts_at, service.draft?.event_starts_at]
        .some((d) => d && d.getTime() === eventStartsAtDate.getTime());
      if (!unchanged && eventStartsAtDate.getTime() < Date.now() + EVENT_MIN_LEAD_TIME_MS) {
        return res.status(400).json({ error: EVENT_LEAD_TIME_ERROR });
      }
    }
    const effectiveEventStartsAt = event_starts_at !== undefined ? eventStartsAtDate : service.event_starts_at;
    if (isEvent && !effectiveEventStartsAt) {
      return res.status(400).json({ error: 'A valid event date and time is required.' });
    }

    let capacityVal;
    if (capacity !== undefined) {
      capacityVal = parseInt(capacity);
      if (isNaN(capacityVal) || capacityVal < 1 || capacityVal > 1000) {
        return res.status(400).json({ error: 'Number of spots must be between 1 and 1000.' });
      }
      // Dropping capacity below what's already booked would leave the event
      // oversold relative to its own stated limit — block it rather than
      // silently creating a service that reads "12 of 8 spots booked".
      if (capacityVal < service.capacity) {
        const bookedCount = await prisma.booking.count({
          where: { service_id: service.id, status: { in: ['PENDING', 'CONFIRMED', 'PENDING_PAYMENT'] } },
        });
        if (capacityVal < bookedCount) {
          return res.status(400).json({
            error: `Number of spots can't be lower than ${bookedCount} — that many people are already booked.`,
          });
        }
      }
    }
    const effectiveCapacity = capacity !== undefined ? capacityVal : service.capacity;
    if (isEvent && !effectiveCapacity) {
      return res.status(400).json({ error: 'Number of spots must be between 1 and 1000.' });
    }

    // In-person events happen at a venue the expert names per event — it has
    // no connection to their registered practice address.
    const effectiveEventVenueName = event_venue_name !== undefined ? (event_venue_name || '').trim() : service.event_venue_name;
    const effectiveEventAddress = event_address !== undefined ? (event_address || '').trim() : service.event_address;
    const effectiveEventPostcode = event_postcode !== undefined ? (event_postcode || '').trim() : service.event_postcode;
    const effectiveEventCity = event_city !== undefined ? (event_city || '').trim() : service.event_city;
    if (isEvent && effectiveFormat === 'IN_PERSON') {
      if (!effectiveEventVenueName) {
        return res.status(400).json({ error: 'Venue name is required for in-person events.' });
      }
      if (!effectiveEventAddress) {
        return res.status(400).json({ error: 'Venue address is required for in-person events.' });
      }
      if (!effectiveEventPostcode) {
        return res.status(400).json({ error: 'Postcode is required for in-person events.' });
      }
      if (!effectiveEventCity) {
        return res.status(400).json({ error: 'City is required for in-person events.' });
      }
    }
    if (video_link !== undefined && video_link && !/^https?:\/\/.+/i.test(video_link.trim())) {
      return res.status(400).json({ error: 'Video link must be a valid URL starting with http:// or https://.' });
    }

    // Learning points are validated whenever they're submitted, and required when a service
    // becomes an event. An older event edited through the API without sending them keeps what
    // it has (the expert portal always sends them, so it asks for them on the next edit).
    let learningPointsClean;
    if (isEvent && (learning_points !== undefined || service.cluster !== 'EVENT')) {
      const lp = normaliseLearningPoints(learning_points);
      if (lp.error) return res.status(400).json({ error: lp.error });
      learningPointsClean = lp.points;
    }

    if (isEvent) {
      const effectiveDurationMinutes = duration_minutes !== undefined ? parseInt(duration_minutes) : service.duration_minutes;
      const conflictError = await findEventConflictError(expert_id, effectiveEventStartsAt, effectiveDurationMinutes, service.id);
      if (conflictError) return res.status(409).json({ error: conflictError });
    }

    // Once an event has bookings, what those people agreed to can't change under
    // them — participants would not be told, and their bookings would keep the old
    // date. To change any of this the professional cancels the event (everyone is
    // refunded and emailed) and creates a new one.
    if (service.cluster === 'EVENT') {
      const liveBookings = await prisma.booking.count({
        where: { service_id: service.id, status: { in: ['PENDING', 'CONFIRMED', 'PENDING_PAYMENT'] } },
      });
      if (liveBookings > 0) {
        const norm = (v) => (v || '').trim();
        const sameDate = eventStartsAtDate === undefined || eventStartsAtDate.getTime() === service.event_starts_at?.getTime();
        const sameVenue = [['event_venue_name', event_venue_name], ['event_address', event_address], ['event_postcode', event_postcode], ['event_city', event_city]]
          .every(([key, value]) => value === undefined || norm(value) === norm(service[key]));
        if (!isEvent || effectiveFormat !== service.format || !sameDate || !sameVenue) {
          return res.status(409).json({ error: EVENT_LOCKED_ERROR, code: 'EVENT_HAS_BOOKINGS' });
        }
      }
    }

    // Currency is locked to the expert's confirmed account currency. The only
    // change ever accepted is realigning a stale service onto that currency
    // (e.g. after a Stripe currency change unpublished it) — anything else,
    // including picking some other currency outright, is rejected and logged.
    const isRealignment = currency !== undefined && currency !== service.currency;
    if (currency !== undefined && currency !== expert.currency) {
      logCurrencyRejection(req.user.id, service.id, currency, expert.currency);
      return res.status(400).json({
        error: `Currency must match your confirmed account currency (${expert.currency ?? 'not yet confirmed'}) and cannot be set to anything else.`,
      });
    }
    // Realigning currency without also resubmitting the price would leave the
    // old numeric amount under a new currency label (e.g. a 500 NOK price
    // becoming a 500 EUR price) — require both together, always.
    if (isRealignment && price === undefined) {
      return res.status(400).json({
        error: 'Please also set the price when changing a service\'s currency — the amount is never carried over automatically.',
      });
    }

    const effectiveCurrency = currency !== undefined ? currency : service.currency;

    if (price !== undefined) {
      const limits   = PRICE_LIMITS[effectiveCurrency] || PRICE_LIMITS.EUR;
      const priceVal = parseFloat(price);
      const minPrice = isEvent ? 0 : limits.min;
      if (isNaN(priceVal) || priceVal < minPrice || priceVal > limits.max) {
        return res.status(400).json({ error: `Price for ${effectiveCurrency} must be between ${minPrice} and ${limits.max}.` });
      }
    }

    // A service can only go live once its currency matches the expert's
    // confirmed account currency — covers both "never confirmed yet" and
    // "unpublished after a Stripe currency change, not yet reconfirmed" —
    // AND once an admin has approved it at least once.
    if (is_active === true && service.review_status !== 'APPROVED') {
      return res.status(400).json({
        error: 'This service must be approved by an admin before it can be activated.',
      });
    }
    if (is_active === true && (!expert.currency || effectiveCurrency !== expert.currency)) {
      logCurrencyRejection(req.user.id, service.id, effectiveCurrency, expert.currency);
      return res.status(400).json({
        error: expert.currency
          ? `This service is priced in ${effectiveCurrency}, but your account currency is ${expert.currency}. Update its currency and price before publishing.`
          : 'Your Stripe payout currency isn\'t confirmed yet — finish connecting Stripe before publishing services.',
      });
    }

    // Content fields go through admin review; operational fields (is_active,
    // and a forced currency realignment together with its paired price) stay
    // instant regardless of review state — see the branching below.
    const contentData = {
      ...(title !== undefined        && { title: title.trim() }),
      ...(description !== undefined  && { description: description?.trim() || null }),
      ...(duration_minutes !== undefined && { duration_minutes: parseInt(duration_minutes) }),
      ...(price !== undefined && !isRealignment && { price: parseFloat(price) }),
      ...(format !== undefined       && { format: format || null }),
      ...(sanitizedAreas !== undefined && { home_visit_areas: sanitizedAreas }),
      ...(cluster !== undefined      && { cluster: cluster || null }),
      ...(event_starts_at !== undefined && { event_starts_at: eventStartsAtDate }),
      ...(capacity !== undefined     && { capacity: capacityVal }),
      ...(event_venue_name !== undefined && { event_venue_name: (event_venue_name || '').trim() || null }),
      ...(event_address !== undefined    && { event_address: (event_address || '').trim() || null }),
      ...(event_postcode !== undefined   && { event_postcode: (event_postcode || '').trim() || null }),
      ...(event_city !== undefined       && { event_city: (event_city || '').trim() || null }),
      ...(video_link !== undefined        && { video_link: (video_link || '').trim() || null }),
      // Switching away from EVENT leaves these fields meaningless — clear
      // them rather than letting a stale date/capacity/venue/link sit
      // dormant (and silently reappear if the service is ever switched
      // back).
      ...(!isEvent && (service.event_starts_at != null || service.capacity != null || service.event_venue_name != null || service.event_address != null || service.event_postcode != null || service.event_city != null || service.video_link != null) && {
        event_starts_at: null, capacity: null,
        event_venue_name: null, event_address: null, event_postcode: null, event_city: null,
        video_link: null,
      }),
      // Still an event, but no longer in-person — the venue is meaningless
      // on its own, so clear it even though the event itself stays.
      ...(isEvent && effectiveFormat !== 'IN_PERSON' && (service.event_venue_name != null || service.event_address != null || service.event_postcode != null || service.event_city != null) && {
        event_venue_name: null, event_address: null, event_postcode: null, event_city: null,
      }),
      // Still an event, but no longer online — the video link is meaningless
      // without an online format.
      ...(isEvent && effectiveFormat !== 'ONLINE' && service.video_link != null && {
        video_link: null,
      }),
      // Learning points and the baby/stroller switches belong to events only.
      ...(isEvent && learningPointsClean !== undefined && { learning_points: learningPointsClean }),
      ...(isEvent && baby_welcome !== undefined     && { baby_welcome: baby_welcome === true }),
      // Stroller access only makes sense in person — forced off otherwise,
      // including when an existing event is switched to online.
      ...(isEvent && (stroller_access !== undefined || effectiveFormat !== 'IN_PERSON') && {
        stroller_access: effectiveFormat === 'IN_PERSON' && (stroller_access !== undefined ? stroller_access === true : service.stroller_access === true),
      }),
      ...(!isEvent && (service.learning_points?.length > 0 || service.baby_welcome || service.stroller_access) && {
        learning_points: [], baby_welcome: false, stroller_access: false,
      }),
    };
    // video_link_alert_sent is internal bookkeeping for the 36h missing-link
    // alert job, not reviewable "content" — it always applies live,
    // independent of the draft/review system, via operationalData below.
    // Any change that touches the link (set, edited, cleared, or format
    // switched away from it) restarts the "already nagged about this" state.
    // An online event's link applies to the live event straight away instead of
    // waiting for admin review: it is only a URL, and the 24h reminder reads the
    // live value — a link stuck in review at that moment would reach no one.
    // (A format change still travels with the rest of the draft.)
    const videoLinkLive = service.review_status === 'APPROVED' && isEvent && service.cluster === 'EVENT'
      && service.format === 'ONLINE' && effectiveFormat === 'ONLINE' && video_link !== undefined;
    const newVideoLink = videoLinkLive ? ((video_link || '').trim() || null) : undefined;
    if (videoLinkLive) delete contentData.video_link;

    // The form resubmits every field on each save; on an approved service with no
    // draft pending, drop the ones that didn't change so a link-only (or no-op)
    // edit doesn't open an empty admin review.
    if (service.review_status === 'APPROVED' && !service.draft) {
      for (const [key, value] of Object.entries(contentData)) {
        if (!contentDiffers(service, key, value)) delete contentData[key];
      }
    }

    const videoLinkTouched = videoLinkLive ? newVideoLink !== service.video_link : 'video_link' in contentData;
    const hasContentFields = Object.keys(contentData).length > 0;
    const operationalData = {
      ...(currency !== undefined     && { currency }),
      ...(isRealignment && price !== undefined && { price: parseFloat(price) }),
      ...(is_active !== undefined    && { is_active }),
      ...(videoLinkLive              && { video_link: newVideoLink }),
      ...(videoLinkTouched           && { video_link_alert_sent: false }),
    };

    let updated;
    let serviceDraft = null;
    let pending = false;

    if (service.review_status !== 'APPROVED') {
      // Never-yet-approved, or previously rejected: there's no live version
      // to protect, so content edits land straight on the row itself. Any
      // real content change resubmits it for review.
      const hasChange = Object.entries(contentData).some(([key, value]) => contentDiffers(service, key, value));
      updated = await prisma.service.update({
        where: { id: parseInt(id) },
        data: {
          ...contentData,
          ...operationalData,
          ...(hasChange && {
            review_status: 'PENDING_REVIEW',
            submitted_at: new Date(),
            reviewed_at: null,
            rejection_note: null,
          }),
        },
      });
      pending = hasChange;
      if (hasChange) {
        logAudit(req.user.id, 'SERVICE_SUBMITTED_FOR_REVIEW', 'SERVICE', service.id);
      }
    } else if (!hasContentFields) {
      // Pure operational update (toggle / currency realignment) on an
      // already-approved service — instant, as before.
      updated = await prisma.service.update({
        where: { id: parseInt(id) },
        data: operationalData,
      });
    } else {
      // Approved service, content edit: stage it as a draft. The live row —
      // what parents/booking see — is untouched until an admin approves it;
      // operational fields in the same request still apply live.
      if (Object.keys(operationalData).length > 0) {
        updated = await prisma.service.update({ where: { id: parseInt(id) }, data: operationalData });
      } else {
        updated = service;
      }
      // The draft always holds a *complete* proposed row — fields this
      // request doesn't touch fall back to the current draft (if one's
      // already pending) or the live service, so a partial edit never
      // appears to blank out the untouched fields for the admin's diff.
      const draftBaseline = service.draft
        ? {
            title: service.draft.title,
            description: service.draft.description,
            duration_minutes: service.draft.duration_minutes,
            price: service.draft.price !== null ? Number(service.draft.price) : null,
            format: service.draft.format,
            cluster: service.draft.cluster,
            home_visit_areas: service.draft.home_visit_areas,
            event_starts_at: service.draft.event_starts_at,
            capacity: service.draft.capacity,
            event_venue_name: service.draft.event_venue_name,
            event_address: service.draft.event_address,
            event_postcode: service.draft.event_postcode,
            event_city: service.draft.event_city,
            video_link: service.draft.video_link,
            // Drafts created before these columns existed hold null — fall back to live.
            learning_points: service.draft.learning_points ?? service.learning_points,
            baby_welcome: service.draft.baby_welcome ?? service.baby_welcome,
            stroller_access: service.draft.stroller_access ?? service.stroller_access,
          }
        : {
            title: service.title,
            description: service.description,
            duration_minutes: service.duration_minutes,
            price: Number(service.price),
            format: service.format,
            cluster: service.cluster,
            home_visit_areas: service.home_visit_areas,
            event_starts_at: service.event_starts_at,
            capacity: service.capacity,
            event_venue_name: service.event_venue_name,
            event_address: service.event_address,
            event_postcode: service.event_postcode,
            event_city: service.event_city,
            video_link: service.video_link,
            learning_points: service.learning_points,
            baby_welcome: service.baby_welcome,
            stroller_access: service.stroller_access,
          };
      const proposedContent = { ...draftBaseline, ...contentData };
      serviceDraft = await prisma.serviceDraft.upsert({
        where: { service_id: service.id },
        create: { service_id: service.id, ...proposedContent },
        update: {
          ...proposedContent,
          status: 'PENDING_REVIEW',
          submitted_at: new Date(),
          reviewed_at: null,
          rejection_note: null,
        },
      });
      pending = true;
      logAudit(req.user.id, 'SERVICE_SUBMITTED_FOR_REVIEW', 'SERVICE', service.id);
    }

    // Link added/changed inside the last 24h: participants who already got the
    // reminder get it again with the right link.
    if (videoLinkLive && newVideoLink && newVideoLink !== service.video_link) {
      resendEventLinkToParticipants(service.id)
        .catch((e) => console.error('[EventReminders] Link update re-send failed:', e.message));
    }

    // Fire-and-forget Webflow sync — only for services on APPROVED experts,
    // and only reflects the live row (content edits pending in a draft don't
    // sync until approved).
    (async () => {
      try {
        const expert = await prisma.expert.findUnique({
          where:  { id: expert_id },
          select: { status: true, webflow_item_id: true },
        });
        if (expert?.status !== 'APPROVED' || !expert?.webflow_item_id) return;

        if (updated.cluster === 'EVENT') {
          // Events are never deleted from Webflow: syncEvent keeps a full event visible
          // (sold out) and archives a cancelled/deactivated one.
          await webflowService.syncEvent(updated.id, { source: 'edit' });
        } else if (updated.is_active) {
          await webflowService.syncService(updated.id, expert_id, expert.webflow_item_id);
        } else if (updated.webflow_item_id) {
          await webflowService.deleteServiceFromWebflow(updated.id, updated.webflow_item_id);
          await prisma.service.update({
            where: { id: updated.id },
            data:  { webflow_item_id: null, webflow_slug: null, webflow_sync_status: 'UNSYNCED' },
          });
        }
      } catch (err) {
        console.error('[Webflow] Service sync after update failed:', err.message);
      }
    })();

    return res.json({ service: updated, ...(serviceDraft && { service_draft: serviceDraft }), pending });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
}

async function deleteService(req, res) {
  const { id } = req.params;

  try {
    const expert_id = await getExpertIdForUser(req.user.id);
    if (!expert_id) return res.status(404).json({ error: 'Expert profile not found' });

    const service = await prisma.service.findUnique({ where: { id: parseInt(id) } });
    if (!service || service.expert_id !== expert_id) {
      return res.status(404).json({ error: 'Service not found' });
    }

    // Deleting a service cascades to its bookings, which are payment records
    // (and would skip refunds, emails and payouts). Any booking at all — past,
    // cancelled or in checkout — blocks deletion.
    const bookingCount = await prisma.booking.count({ where: { service_id: service.id } });
    if (bookingCount > 0) {
      return res.status(409).json({
        error: 'This has bookings, so it cannot be deleted. Cancel the event or appointments first, or switch it to inactive to stop new bookings.',
        code: 'HAS_BOOKINGS',
        booking_count: bookingCount,
      });
    }

    // Events live in their own Webflow collection and are archived, never deleted.
    // Do it while the row still exists, and refuse to delete if it didn't work —
    // otherwise the listing would stay on the website with nothing left to manage it.
    if (service.cluster === 'EVENT' && service.webflow_item_id && !service.webflow_archived_at
        && process.env.WEBFLOW_EVENTS_COLLECTION_ID) {
      await webflowService.archiveEvent(service.id);
      const after = await prisma.service.findUnique({ where: { id: service.id }, select: { webflow_archived_at: true } });
      if (!after?.webflow_archived_at) {
        return res.status(502).json({
          error: "We couldn't remove this event from the website just now, so it has not been deleted. Please try again in a few minutes.",
          code: 'WEBFLOW_ARCHIVE_FAILED',
        });
      }
    }

    const webflowItemId = service.cluster === 'EVENT' ? null : service.webflow_item_id;
    await prisma.service.delete({ where: { id: parseInt(id) } });

    if (webflowItemId) {
      webflowService.deleteServiceFromWebflow(parseInt(id), webflowItemId)
        .catch(err => console.error('[Webflow] Service delete failed:', err.message));
    }

    return res.json({ message: 'Service deleted' });
  } catch (err) {
    // A booking made between the count above and the delete: the database refuses it.
    if (err.code === 'P2003') {
      return res.status(409).json({ error: 'This has bookings, so it cannot be deleted.', code: 'HAS_BOOKINGS' });
    }
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
}

async function reorderServices(req, res) {
  const { ids } = req.body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }

  try {
    const expert_id = await getExpertIdForUser(req.user.id);
    if (!expert_id) return res.status(404).json({ error: 'Expert profile not found' });

    // Verify every ID in the list belongs to this expert
    const owned = await prisma.service.findMany({
      where: { expert_id, id: { in: ids } },
      select: { id: true },
    });
    if (owned.length !== ids.length) {
      return res.status(403).json({ error: 'One or more services not found' });
    }

    // Assign sort_order = position in the submitted array
    await prisma.$transaction(
      ids.map((id, index) =>
        prisma.service.update({
          where: { id },
          data: { sort_order: index },
        })
      )
    );

    // Fire-and-forget: push the new order to Webflow (no-op unless the Services
    // collection has the sort field configured — see WEBFLOW_SERVICE_SORT_FIELD).
    if (process.env.WEBFLOW_SERVICE_SORT_FIELD) {
      (async () => {
        try {
          const expert = await prisma.expert.findUnique({
            where:  { id: expert_id },
            select: { status: true, webflow_item_id: true },
          });
          if (expert?.status !== 'APPROVED' || !expert?.webflow_item_id) return;
          const svcs = await prisma.service.findMany({
            where:  { id: { in: ids }, is_active: true, cluster: { not: 'EVENT' }, webflow_item_id: { not: null } },
            select: { id: true },
          });
          for (const svc of svcs) {
            await webflowService.syncService(svc.id, expert_id, expert.webflow_item_id);
          }
        } catch (err) {
          console.error('[Webflow] Service sync after reorder failed:', err.message);
        }
      })();
    }

    return res.json({ message: 'Services reordered' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
}

module.exports = { createService, listServices, updateService, deleteService, reorderServices };
