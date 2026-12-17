const express = require('express');
const router = express.Router();
const { authenticate, requireEmailVerified } = require('../middleware/auth.middleware');
const {
  createBooking,
  getBookingById,
  getMyBookings,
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
  verifyPayment,
  reportImLate,
} = require('../controllers/booking.controller');

router.use(authenticate);

// ── Parent routes ─────────────────────────────────────────────────────────────
router.post('/',               requireEmailVerified, createBooking); // POST   /bookings
router.get('/my',              getMyBookings);           // GET    /bookings/my
router.delete('/:id',          cancelBooking);           // DELETE /bookings/:id
router.post('/:id/abandon',    abandonBooking);           // POST   /bookings/:id/abandon
router.patch('/:id/reschedule', rescheduleBooking);       // PATCH  /bookings/:id/reschedule
router.post('/:id/im-late',    reportImLate);             // POST   /bookings/:id/im-late

// ── Expert routes ─────────────────────────────────────────────────────────────
router.get('/upcoming',              getUpcomingAppointments); // GET    /bookings/upcoming
router.get('/past',                  getPastAppointments);     // GET    /bookings/past
router.get('/calendar',              getCalendarBookings);     // GET    /bookings/calendar
router.patch('/:id/link-sent',       markSessionLinkSent);     // PATCH  /bookings/:id/link-sent
router.patch('/:id/complete',        markBookingComplete);     // PATCH  /bookings/:id/complete
router.patch('/:id/expert-note',     saveExpertNote);          // PATCH  /bookings/:id/expert-note
router.post('/:id/expert-cancel',    expertCancelBooking);     // POST   /bookings/:id/expert-cancel
router.get('/events',                 getExpertEvents);         // GET    /bookings/events
router.post('/events/:serviceId/cancel', expertCancelEvent);   // POST   /bookings/events/:serviceId/cancel
router.get('/events/:serviceId/attendees', getEventAttendees); // GET    /bookings/events/:serviceId/attendees

// ── Shared ────────────────────────────────────────────────────────────────────
router.get('/:id',             getBookingById);          // GET    /bookings/:id
router.post('/:id/verify-payment', verifyPayment);       // POST   /bookings/:id/verify-payment

module.exports = router;
