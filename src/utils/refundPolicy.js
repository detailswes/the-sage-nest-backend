// Single source of truth for the refund tier a cancellation earns.
// Every code path that cancels a booking (parent cancel, admin cancel, parent
// suspension, admin manual-refund guidance) must use this — never re-inline
// the thresholds, or events and sessions drift apart again.
//
//   1:1 sessions:  >= 24 h before → 100%  ·  >= 12 h → 50%  ·  < 12 h → 0%
//   Online events:    >= 48 h before   → 100%  ·  otherwise → 0% (binary)
//   In-person events: >= 7 days before → 100%  ·  otherwise → 0% (binary)
//
// Boundaries are inclusive on the more favourable side (exactly 24 h / 48 h /
// 7 days earns the higher tier). Expert-initiated cancellations always refund 100%
// and don't go through here. Free events have nothing to refund regardless.

const ONLINE_EVENT_FULL_REFUND_HOURS = 48;
const IN_PERSON_EVENT_FULL_REFUND_HOURS = 7 * 24;

// `format` is the booking's own format (fixed to the event's format when it was
// booked), so a later change to the event can't move the deadline a parent
// signed up to.
function eventFullRefundHours(format) {
  return format === "ONLINE" ? ONLINE_EVENT_FULL_REFUND_HOURS : IN_PERSON_EVENT_FULL_REFUND_HOURS;
}

function isEventService(service) {
  return service?.cluster === "EVENT";
}

/** @returns {0 | 50 | 100} */
function refundTierPercent({ isEvent, format, hoursUntil }) {
  if (isEvent) return hoursUntil >= eventFullRefundHours(format) ? 100 : 0;
  return hoursUntil >= 24 ? 100 : hoursUntil >= 12 ? 50 : 0;
}

/** Human label for admin screens / audit notes. */
function refundTierLabel({ isEvent, format, hoursUntil }) {
  if (isEvent) {
    const window = format === "ONLINE" ? "48 h" : "7 days";
    return hoursUntil >= eventFullRefundHours(format) ? `full refund (≥${window})` : `no refund (<${window})`;
  }
  return hoursUntil >= 24 ? "full refund (>24 h)" : hoursUntil >= 12 ? "50% refund (12–24 h)" : "no refund (<12 h)";
}

module.exports = { eventFullRefundHours, isEventService, refundTierPercent, refundTierLabel };
