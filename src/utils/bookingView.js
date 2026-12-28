// What parents and experts may see of a booking. Booking rows carry admin-only and
// payment-processor fields, so never send one to them without passing it through here.
// (Admin endpoints are separate and return the full row.)
const { usesExpertAddress } = require('../constants/format');

const INTERNAL_FIELDS = [
  'internal_admin_note',
  'dispute_reason',
  'stripe_charge_id',
  'stripe_payment_intent_id',
  'stripe_transfer_id',
  'stripe_payout_id',
  'stripe_refund_id',
  'transfer_attempts',
];

// The expert's own earnings and notes, plus invoicing details collected for the expert.
const EXPERT_ONLY_FIELDS = ['expert_note', 'platform_fee', 'transfer_status', 'transfer_due_at', 'consent'];

// The practice address can be a home address: share it only once an in-person booking is confirmed.
const ADDRESS_STATUSES = ['CONFIRMED', 'COMPLETED'];
const ADDRESS_FIELDS = ['address_street', 'address_city', 'address_postcode', 'address_country'];

const without = (object, fields) => {
  const copy = { ...object };
  for (const field of fields) delete copy[field];
  return copy;
};

const expertBookingView = (booking) => without(booking, INTERNAL_FIELDS);

const parentBookingView = (booking) => {
  const view = without(booking, [...INTERNAL_FIELDS, ...EXPERT_ONLY_FIELDS]);
  const showAddress = usesExpertAddress(booking.format) && ADDRESS_STATUSES.includes(booking.status);
  if (view.expert && !showAddress) view.expert = without(view.expert, ADDRESS_FIELDS);
  return view;
};

module.exports = { expertBookingView, parentBookingView };
