const express = require('express');
const { ObjectId } = require('mongodb');
const { verifyToken, verifyNotBlocked, requireRole } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { cancelBookingSchema } = require('../utils/schemas');
const {
  releaseExpiredHolds,
  cancelBooking,
  completeBooking,
} = require('../services/bookingService');

const router = express.Router();
const attendeeOnly = [verifyToken, verifyNotBlocked, requireRole('attendee')];
const organizerOnly = [verifyToken, verifyNotBlocked, requireRole('organizer')];

router.get('/mine', ...attendeeOnly, async (req, res) => {
  const db = req.app.locals.db;
  await releaseExpiredHolds(db);
  const bookings = await db
    .collection('bookings')
    .find({ attendeeEmail: req.dbUser.email })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ bookings });
});

router.get('/organizer', ...organizerOnly, async (req, res) => {
  const db = req.app.locals.db;
  await releaseExpiredHolds(db);
  const bookings = await db
    .collection('bookings')
    .find({ organizationEmail: req.dbUser.email })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ bookings });
});

router.get('/:id', ...attendeeOnly, async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    return res.status(400).json({ code: 'INVALID_ID', message: 'Invalid booking id.' });
  }

  const db = req.app.locals.db;
  await releaseExpiredHolds(db);
  const booking = await db.collection('bookings').findOne({ _id: new ObjectId(id) });
  if (!booking) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Booking not found.' });
  }
  if (booking.attendeeEmail !== req.dbUser.email) {
    return res.status(403).json({
      code: 'FORBIDDEN',
      message: 'You can only view your own bookings.',
    });
  }

  const payment = await db.collection('payments').findOne({ bookingId: booking._id });
  return res.json({ booking, payment: payment || null });
});

router.patch(
  '/:id/cancel',
  ...attendeeOnly,
  validateBody(cancelBookingSchema),
  async (req, res) => {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ code: 'INVALID_ID', message: 'Invalid booking id.' });
    }

    const db = req.app.locals.db;
    const booking = await db.collection('bookings').findOne({ _id: new ObjectId(id) });
    if (!booking) {
      return res.status(404).json({ code: 'NOT_FOUND', message: 'Booking not found.' });
    }
    if (booking.attendeeEmail !== req.dbUser.email) {
      return res.status(403).json({
        code: 'FORBIDDEN',
        message: 'You can only cancel your own bookings.',
      });
    }
    if (!['pending', 'paid'].includes(booking.status)) {
      return res.status(409).json({
        code: 'INVALID_BOOKING_TRANSITION',
        message:
          booking.status === 'completed'
            ? 'Completed bookings cannot be cancelled.'
            : 'This booking has already been cancelled.',
      });
    }

    const updated = await cancelBooking(db, booking, {
      reason: req.body.reason || 'Cancelled by attendee',
      cancelledBy: req.dbUser.email,
    });
    if (!updated) {
      return res.status(409).json({
        code: 'INVALID_BOOKING_TRANSITION',
        message: 'The booking status changed before cancellation. Please refresh.',
      });
    }

    return res.json({
      message: 'Booking cancelled and seats released.',
      booking: updated,
    });
  }
);

router.patch('/:id/complete', ...organizerOnly, async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    return res.status(400).json({ code: 'INVALID_ID', message: 'Invalid booking id.' });
  }

  const db = req.app.locals.db;
  const booking = await db.collection('bookings').findOne({ _id: new ObjectId(id) });
  if (!booking) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Booking not found.' });
  }

  let organizationEmail = booking.organizationEmail;
  if (!organizationEmail) {
    const event = await db.collection('events').findOne({ _id: booking.eventId });
    organizationEmail = event?.organizationEmail;
  }
  if (organizationEmail !== req.dbUser.email) {
    return res.status(403).json({
      code: 'FORBIDDEN',
      message: 'You can only complete bookings for your own events.',
    });
  }
  if (booking.status !== 'paid') {
    return res.status(409).json({
      code: 'INVALID_BOOKING_TRANSITION',
      message: 'Only paid bookings can be marked as completed.',
    });
  }

  const updated = await completeBooking(db, booking);
  if (!updated) {
    return res.status(409).json({
      code: 'INVALID_BOOKING_TRANSITION',
      message: 'The booking status changed before completion. Please refresh.',
    });
  }

  return res.json({ message: 'Booking marked as completed.', booking: updated });
});

module.exports = router;
