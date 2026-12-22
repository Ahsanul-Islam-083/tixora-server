const express = require('express');
const { ObjectId } = require('mongodb');
const { verifyToken, verifyNotBlocked, requireRole } = require('../middleware/auth');
const { validateBody, validateQuery } = require('../middleware/validate');
const {
  adminUsersQuerySchema,
  adminEventsQuerySchema,
  adminPaymentsQuerySchema,
  adminBookingsQuerySchema,
  updateRoleSchema,
  blockUserSchema,
  rejectEventSchema,
  cancelBookingSchema,
} = require('../utils/schemas');
const { cancelBooking } = require('../services/bookingService');

const router = express.Router();

router.use(verifyToken, verifyNotBlocked, requireRole('admin'));

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const paginationMeta = (total, page, limit) => {
  const pages = total === 0 ? 0 : Math.ceil(total / limit);
  return {
    page,
    limit,
    total,
    pages,
    hasNextPage: page < pages,
    hasPrevPage: page > 1 && pages > 0,
  };
};

const serializeUser = (user) => ({
  id: user._id ? user._id.toString() : user.id,
  name: user.name || '',
  email: user.email,
  image: user.image || null,
  role: user.role || 'attendee',
  isBlocked: Boolean(user.isBlocked),
  isPremium: Boolean(user.isPremium),
  createdAt: user.createdAt || null,
  updatedAt: user.updatedAt || null,
});

const findUser = async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ code: 'INVALID_ID', message: 'Invalid user id.' });
    return null;
  }
  const user = await req.app.locals.db.collection('user').findOne({ _id: new ObjectId(id) });
  if (!user) {
    res.status(404).json({ code: 'NOT_FOUND', message: 'User not found.' });
    return null;
  }
  return user;
};

router.get('/stats', async (req, res) => {
  const db = req.app.locals.db;
  const users = db.collection('user');
  const events = db.collection('events');
  const bookings = db.collection('bookings');
  const payments = db.collection('payments');
  const now = new Date();

  const [
    totalUsers,
    attendees,
    organizers,
    admins,
    blockedUsers,
    premiumOrganizers,
    totalOrganizations,
    totalEvents,
    pendingEvents,
    approvedEvents,
    rejectedEvents,
    upcomingEvents,
    totalBookings,
    pendingBookings,
    paidBookings,
    completedBookings,
    cancelledBookings,
    ticketTotalsAgg,
    totalPayments,
    pendingPayments,
    premiumTotalsAgg,
  ] = await Promise.all([
    users.countDocuments({}),
    users.countDocuments({
      $or: [{ role: 'attendee' }, { role: { $exists: false } }],
    }),
    users.countDocuments({ role: 'organizer' }),
    users.countDocuments({ role: 'admin' }),
    users.countDocuments({ isBlocked: true }),
    users.countDocuments({ role: 'organizer', isPremium: true }),
    db.collection('organizations').countDocuments({}),
    events.countDocuments({}),
    events.countDocuments({ status: 'pending' }),
    events.countDocuments({ status: 'approved' }),
    events.countDocuments({ status: 'rejected' }),
    events.countDocuments({ status: 'approved', date: { $gte: now } }),
    bookings.countDocuments({}),
    bookings.countDocuments({ status: 'pending' }),
    bookings.countDocuments({ status: 'paid' }),
    bookings.countDocuments({ status: 'completed' }),
    bookings.countDocuments({ status: 'cancelled' }),
    bookings
      .aggregate([
        { $match: { status: { $in: ['paid', 'completed'] } } },
        {
          $group: {
            _id: null,
            totalRevenue: { $sum: '$amount' },
            ticketsSold: { $sum: '$quantity' },
          },
        },
      ])
      .toArray(),
    payments.countDocuments({}),
    payments.countDocuments({ paymentStatus: 'pending' }),
    payments
      .aggregate([
        { $match: { paymentType: 'premium', paymentStatus: 'paid' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ])
      .toArray(),
  ]);

  const ticketTotals = ticketTotalsAgg[0] || {};
  const premiumTotals = premiumTotalsAgg[0] || {};
  const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;

  res.json({
    stats: {
      totalUsers,
      attendees,
      organizers,
      admins,
      blockedUsers,
      premiumOrganizers,
      totalOrganizations,
      totalEvents,
      pendingEvents,
      approvedEvents,
      rejectedEvents,
      upcomingEvents,
      totalBookings,
      pendingBookings,
      paidBookings,
      completedBookings,
      cancelledBookings,
      ticketsSold: ticketTotals.ticketsSold || 0,
      totalRevenue: roundMoney(ticketTotals.totalRevenue),
      totalPayments,
      pendingPayments,
      premiumPayments: premiumTotals.count || 0,
      premiumRevenue: roundMoney(premiumTotals.total),
    },
  });
});

router.get('/users', validateQuery(adminUsersQuerySchema), async (req, res) => {
  const query = req.validatedQuery;
  const filter = {};

  if (query.role) filter.role = query.role;
  if (query.blocked === true) filter.isBlocked = true;
  if (query.blocked === false) filter.isBlocked = { $ne: true };
  if (query.search) {
    const pattern = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [{ name: pattern }, { email: pattern }];
  }

  const sortMap = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    name_asc: { name: 1 },
    email_asc: { email: 1 },
  };
  const sort = { ...sortMap[query.sort], _id: 1 };
  const skip = (query.page - 1) * query.limit;
  const users = req.app.locals.db.collection('user');

  const [items, total] = await Promise.all([
    users.find(filter).sort(sort).skip(skip).limit(query.limit).toArray(),
    users.countDocuments(filter),
  ]);

  res.json({
    users: items.map(serializeUser),
    pagination: paginationMeta(total, query.page, query.limit),
  });
});

router.patch(
  '/users/:id/role',
  validateBody(updateRoleSchema),
  async (req, res) => {
    const target = await findUser(req, res);
    if (!target) return;

    if (target._id.toString() === req.dbUser._id?.toString()) {
      return res.status(400).json({
        code: 'CANNOT_CHANGE_OWN_ROLE',
        message: 'You cannot change your own admin role.',
      });
    }

    const currentRole = target.role || 'attendee';
    if (currentRole === 'admin' && req.body.role !== 'admin') {
      const adminCount = await req.app.locals.db
        .collection('user')
        .countDocuments({ role: 'admin' });
      if (adminCount <= 1) {
        return res.status(409).json({
          code: 'LAST_ADMIN',
          message: 'The last admin account cannot be demoted.',
        });
      }
    }

    const updated = await req.app.locals.db.collection('user').findOneAndUpdate(
      { _id: target._id },
      { $set: { role: req.body.role, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );

    return res.json({
      message: `User role updated to ${req.body.role}.`,
      user: serializeUser(updated || { ...target, role: req.body.role }),
    });
  }
);

router.patch(
  '/users/:id/block',
  validateBody(blockUserSchema),
  async (req, res) => {
    const target = await findUser(req, res);
    if (!target) return;

    if (target._id.toString() === req.dbUser._id?.toString()) {
      return res.status(400).json({
        code: 'CANNOT_BLOCK_SELF',
        message: 'You cannot block your own admin account.',
      });
    }

    const updated = await req.app.locals.db.collection('user').findOneAndUpdate(
      { _id: target._id },
      { $set: { isBlocked: req.body.blocked, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );

    return res.json({
      message: req.body.blocked
        ? 'User blocked successfully.'
        : 'User unblocked successfully.',
      user: serializeUser(updated || { ...target, isBlocked: req.body.blocked }),
    });
  }
);

router.get('/events', validateQuery(adminEventsQuerySchema), async (req, res) => {
  const query = req.validatedQuery;
  const filter = {};

  if (query.status) filter.status = query.status;
  if (query.search) {
    const pattern = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [
      { title: pattern },
      { organizationName: pattern },
      { organizationEmail: pattern },
      { location: pattern },
      { category: pattern },
    ];
  }

  const sortMap = {
    newest: { createdAt: -1 },
    date_asc: { date: 1 },
    date_desc: { date: -1 },
    price_asc: { price: 1 },
    price_desc: { price: -1 },
  };
  const sort = { ...sortMap[query.sort], _id: -1 };
  const skip = (query.page - 1) * query.limit;
  const events = req.app.locals.db.collection('events');

  const [items, total] = await Promise.all([
    events.find(filter).sort(sort).skip(skip).limit(query.limit).toArray(),
    events.countDocuments(filter),
  ]);

  res.json({
    events: items,
    pagination: paginationMeta(total, query.page, query.limit),
  });
});

router.patch('/events/:id/approve', async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    return res.status(400).json({ code: 'INVALID_ID', message: 'Invalid event id.' });
  }

  const events = req.app.locals.db.collection('events');
  const event = await events.findOne({ _id: new ObjectId(id) });
  if (!event) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Event not found.' });
  }
  if (event.status === 'approved') {
    return res.status(409).json({
      code: 'INVALID_EVENT_TRANSITION',
      message: 'This event is already approved.',
    });
  }

  const now = new Date();
  const result = await events.updateOne(
    { _id: event._id, status: { $in: ['pending', 'rejected'] } },
    {
      $set: {
        status: 'approved',
        rejectionReason: null,
        rejectedAt: null,
        rejectedBy: null,
        approvedAt: now,
        approvedBy: req.dbUser.email,
        updatedAt: now,
      },
    }
  );
  if (result.modifiedCount !== 1) {
    return res.status(409).json({
      code: 'INVALID_EVENT_TRANSITION',
      message: 'The event status changed before approval. Please refresh.',
    });
  }

  const updated = await events.findOne({ _id: event._id });
  return res.json({ message: 'Event approved and published.', event: updated });
});

router.patch(
  '/events/:id/reject',
  validateBody(rejectEventSchema),
  async (req, res) => {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ code: 'INVALID_ID', message: 'Invalid event id.' });
    }

    const events = req.app.locals.db.collection('events');
    const event = await events.findOne({ _id: new ObjectId(id) });
    if (!event) {
      return res.status(404).json({ code: 'NOT_FOUND', message: 'Event not found.' });
    }
    if (event.status === 'rejected') {
      return res.status(409).json({
        code: 'INVALID_EVENT_TRANSITION',
        message: 'This event is already rejected.',
      });
    }

    const now = new Date();
    const result = await events.updateOne(
      { _id: event._id, status: { $in: ['pending', 'approved'] } },
      {
        $set: {
          status: 'rejected',
          rejectionReason: req.body.reason || 'Event did not meet Tixora guidelines.',
          rejectedAt: now,
          rejectedBy: req.dbUser.email,
          approvedAt: null,
          approvedBy: null,
          updatedAt: now,
        },
      }
    );
    if (result.modifiedCount !== 1) {
      return res.status(409).json({
        code: 'INVALID_EVENT_TRANSITION',
        message: 'The event status changed before rejection. Please refresh.',
      });
    }

    const updated = await events.findOne({ _id: event._id });
    return res.json({ message: 'Event rejected.', event: updated });
  }
);

router.get('/payments', validateQuery(adminPaymentsQuerySchema), async (req, res) => {
  const query = req.validatedQuery;
  const filter = {};

  if (query.paymentType) filter.paymentType = query.paymentType;
  if (query.paymentStatus) filter.paymentStatus = query.paymentStatus;
  if (query.search) {
    const pattern = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [
      { userEmail: pattern },
      { userName: pattern },
      { transactionId: pattern },
      { eventTitle: pattern },
      { organizationEmail: pattern },
    ];
  }

  const sortMap = {
    newest: { createdAt: -1 },
    amount_desc: { amount: -1 },
    amount_asc: { amount: 1 },
  };
  const sort = { ...sortMap[query.sort], _id: -1 };
  const skip = (query.page - 1) * query.limit;
  const payments = req.app.locals.db.collection('payments');

  const [items, total] = await Promise.all([
    payments.find(filter).sort(sort).skip(skip).limit(query.limit).toArray(),
    payments.countDocuments(filter),
  ]);

  res.json({
    payments: items,
    pagination: paginationMeta(total, query.page, query.limit),
  });
});

router.get('/bookings', validateQuery(adminBookingsQuerySchema), async (req, res) => {
  const query = req.validatedQuery;
  const filter = {};

  if (query.status) filter.status = query.status;
  if (query.search) {
    const pattern = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [
      { attendeeEmail: pattern },
      { attendeeName: pattern },
      { eventTitle: pattern },
      { organizationEmail: pattern },
    ];
  }

  const sortMap = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    amount_desc: { amount: -1 },
  };
  const sort = { ...sortMap[query.sort], _id: -1 };
  const skip = (query.page - 1) * query.limit;
  const bookings = req.app.locals.db.collection('bookings');

  const [items, total] = await Promise.all([
    bookings.find(filter).sort(sort).skip(skip).limit(query.limit).toArray(),
    bookings.countDocuments(filter),
  ]);

  res.json({
    bookings: items,
    pagination: paginationMeta(total, query.page, query.limit),
  });
});

router.patch(
  '/bookings/:id/cancel',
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
      reason: req.body.reason || 'Cancelled by admin',
      cancelledBy: req.dbUser.email,
    });
    if (!updated) {
      return res.status(409).json({
        code: 'INVALID_BOOKING_TRANSITION',
        message: 'The booking status changed before cancellation. Please refresh.',
      });
    }

    return res.json({
      message: 'Booking cancelled and seats released by admin.',
      booking: updated,
    });
  }
);

module.exports = router;
