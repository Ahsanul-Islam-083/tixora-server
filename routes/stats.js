const express = require('express');
const { verifyToken, verifyNotBlocked, requireRole } = require('../middleware/auth');
const { releaseExpiredHolds } = require('../services/bookingService');

const router = express.Router();
const attendeeOnly = [verifyToken, verifyNotBlocked, requireRole('attendee')];
const organizerOnly = [verifyToken, verifyNotBlocked, requireRole('organizer')];

const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;

router.get('/public', async (req, res) => {
  const db = req.app.locals.db;
  const [totalEvents, totalOrganizations, totalAttendees, ticketAgg] = await Promise.all([
    db.collection('events').countDocuments({ status: 'approved' }),
    db.collection('organizations').countDocuments({ status: 'active' }),
    db.collection('user').countDocuments({
      isBlocked: { $ne: true },
      $or: [{ role: 'attendee' }, { role: { $exists: false } }],
    }),
    db
      .collection('bookings')
      .aggregate([
        { $match: { status: { $in: ['paid', 'completed'] } } },
        { $group: { _id: null, ticketsSold: { $sum: '$quantity' } } },
      ])
      .toArray(),
  ]);

  res.json({
    stats: {
      totalEvents,
      totalOrganizations,
      totalAttendees,
      ticketsSold: ticketAgg[0]?.ticketsSold || 0,
    },
  });
});

router.get('/attendee', ...attendeeOnly, async (req, res) => {
  const db = req.app.locals.db;
  await releaseExpiredHolds(db);
  const bookings = await db
    .collection('bookings')
    .find({ attendeeEmail: req.dbUser.email })
    .toArray();

  const activeStatuses = ['paid', 'completed'];
  const activeBookings = bookings.filter((booking) => activeStatuses.includes(booking.status));
  const totalSpent = activeBookings.reduce(
    (sum, booking) => sum + (Number(booking.amount) || 0),
    0
  );
  const ticketsBooked = activeBookings.reduce(
    (sum, booking) => sum + (Number(booking.quantity) || 0),
    0
  );

  res.json({
    stats: {
      totalBookings: bookings.length,
      paidBookings: activeBookings.length,
      pendingBookings: bookings.filter((booking) => booking.status === 'pending').length,
      cancelledBookings: bookings.filter((booking) => booking.status === 'cancelled').length,
      completedBookings: bookings.filter((booking) => booking.status === 'completed').length,
      upcomingBookings: activeBookings.filter(
        (booking) => new Date(booking.eventDate).getTime() >= Date.now()
      ).length,
      ticketsBooked,
      totalSpent: roundMoney(totalSpent),
    },
  });
});

router.get('/organizer', ...organizerOnly, async (req, res) => {
  const db = req.app.locals.db;
  const email = req.dbUser.email;
  const events = db.collection('events');
  const bookings = db.collection('bookings');
  const now = new Date();

  const [
    totalEvents,
    approvedEvents,
    pendingEvents,
    rejectedEvents,
    upcomingEvents,
    pendingBookings,
    bookingAgg,
    uniqueAttendeeAgg,
  ] = await Promise.all([
    events.countDocuments({ organizationEmail: email }),
    events.countDocuments({ organizationEmail: email, status: 'approved' }),
    events.countDocuments({ organizationEmail: email, status: 'pending' }),
    events.countDocuments({ organizationEmail: email, status: 'rejected' }),
    events.countDocuments({
      organizationEmail: email,
      status: 'approved',
      date: { $gte: now },
    }),
    bookings.countDocuments({ organizationEmail: email, status: 'pending' }),
    bookings
      .aggregate([
        {
          $match: {
            organizationEmail: email,
            status: { $in: ['paid', 'completed'] },
          },
        },
        {
          $group: {
            _id: null,
            totalRevenue: { $sum: '$amount' },
            ticketsSold: { $sum: '$quantity' },
            paidBookings: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    bookings
      .aggregate([
        {
          $match: {
            organizationEmail: email,
            status: { $in: ['paid', 'completed'] },
          },
        },
        { $group: { _id: '$attendeeEmail' } },
        { $count: 'count' },
      ])
      .toArray(),
  ]);

  const aggregates = bookingAgg[0] || {};
  const isPremium = Boolean(req.dbUser.isPremium);
  const freeEventLimit = 3;

  res.json({
    stats: {
      totalEvents,
      approvedEvents,
      pendingEvents,
      rejectedEvents,
      upcomingEvents,
      ticketsSold: aggregates.ticketsSold || 0,
      totalRevenue: roundMoney(aggregates.totalRevenue),
      paidBookings: aggregates.paidBookings || 0,
      pendingBookings,
      uniqueAttendees: uniqueAttendeeAgg[0]?.count || 0,
      isPremium,
      freeEventLimit: isPremium ? null : freeEventLimit,
      freeEventsRemaining: isPremium
        ? null
        : Math.max(0, freeEventLimit - totalEvents),
    },
  });
});

module.exports = router;
