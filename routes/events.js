const express = require('express');
const { ObjectId } = require('mongodb');
const { verifyToken, verifyNotBlocked, requireRole } = require('../middleware/auth');
const { validateBody, validateQuery } = require('../middleware/validate');
const {
  eventCreateSchema,
  eventUpdateSchema,
  eventListQuerySchema,
  featuredQuerySchema,
  sessionIdSchema,
} = require('../utils/schemas');
const {
  stripe,
  paymentsNotConfigured,
  getPaymentIntentId,
  isMissingStripeResource,
  retrieveCheckoutSession,
} = require('../services/stripeService');

const router = express.Router();
const organizerOnly = [verifyToken, verifyNotBlocked, requireRole('organizer')];
const attendeeOnly = [verifyToken, verifyNotBlocked, requireRole('attendee')];

const eventsCollection = (req) => req.app.locals.db.collection('events');
const organizationsCollection = (req) => req.app.locals.db.collection('organizations');
const bookingsCollection = (req) => req.app.locals.db.collection('bookings');

const FREE_ORGANIZER_EVENT_LIMIT = 3;

const getLineItemQuantity = (session) => {
  const items = session.line_items?.data;
  if (!Array.isArray(items) || items.length !== 1) return null;
  const quantity = items[0].quantity;
  return Number.isInteger(quantity) && quantity >= 1 ? quantity : null;
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const findOwnedEvent = async (req) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    return { error: { status: 400, code: 'INVALID_ID', message: 'Invalid event id.' } };
  }

  const event = await eventsCollection(req).findOne({ _id: new ObjectId(id) });
  if (!event) {
    return { error: { status: 404, code: 'NOT_FOUND', message: 'Event not found.' } };
  }
  if (event.organizationEmail !== req.dbUser.email) {
    return {
      error: {
        status: 403,
        code: 'FORBIDDEN',
        message: 'You can only manage events that belong to your organization.',
      },
    };
  }
  return { event };
};

router.get('/mine', ...organizerOnly, async (req, res) => {
  const events = await eventsCollection(req)
    .find({ organizationEmail: req.dbUser.email })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ events });
});

router.get('/featured', validateQuery(featuredQuerySchema), async (req, res) => {
  const { limit } = req.validatedQuery;
  const events = await eventsCollection(req)
    .find({ status: 'approved', date: { $gte: new Date() } })
    .sort({ date: 1 })
    .limit(limit)
    .toArray();
  res.json({ events });
});

router.get('/', validateQuery(eventListQuerySchema), async (req, res) => {
  const query = req.validatedQuery;
  const filter = { status: 'approved' };

  if (query.search) {
    const pattern = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [
      { title: pattern },
      { organizationName: pattern },
      { location: pattern },
      { category: pattern },
    ];
  }

  if (query.category) {
    const categories = query.category
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
      .slice(0, 10);
    if (categories.length > 0) {
      filter.category = {
        $in: categories.map((value) => new RegExp(`^${escapeRegex(value)}$`, 'i')),
      };
    }
  }

  if (query.location) {
    filter.location = new RegExp(`^${escapeRegex(query.location)}$`, 'i');
  }

  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    filter.price = {};
    if (query.minPrice !== undefined) filter.price.$gte = query.minPrice;
    if (query.maxPrice !== undefined) filter.price.$lte = query.maxPrice;
  }

  if (query.dateFrom || query.dateTo) {
    filter.date = {};
    if (query.dateFrom) filter.date.$gte = query.dateFrom;
    if (query.dateTo) filter.date.$lte = query.dateTo;
  }

  const sortMap = {
    date_asc: { date: 1 },
    date_desc: { date: -1 },
    price_asc: { price: 1 },
    price_desc: { price: -1 },
    title_asc: { title: 1 },
    newest: { createdAt: -1 },
  };
  const sort = { ...sortMap[query.sort], _id: -1 };
  const skip = (query.page - 1) * query.limit;

  const collection = eventsCollection(req);
  const [events, total] = await Promise.all([
    collection.find(filter).sort(sort).skip(skip).limit(query.limit).toArray(),
    collection.countDocuments(filter),
  ]);

  const pages = total === 0 ? 0 : Math.ceil(total / query.limit);
  res.json({
    events,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      pages,
      hasNextPage: query.page < pages,
      hasPrevPage: query.page > 1 && pages > 0,
    },
  });
});

router.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    return res.status(400).json({ code: 'INVALID_ID', message: 'Invalid event id.' });
  }

  const event = await eventsCollection(req).findOne({
    _id: new ObjectId(id),
    status: 'approved',
  });
  if (!event) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Event not found.' });
  }
  return res.json({ event });
});

router.post(
  '/booking',
  ...attendeeOnly,
  validateBody(sessionIdSchema),
  async (req, res) => {
    if (!stripe) return paymentsNotConfigured(res);

    const db = req.app.locals.db;
    const events = db.collection('events');
    const bookings = db.collection('bookings');
    const payments = db.collection('payments');
    const { sessionId } = req.body;

    let session;
    try {
      session = await retrieveCheckoutSession(sessionId, ['payment_intent', 'line_items']);
    } catch (error) {
      if (isMissingStripeResource(error)) {
        return res.status(404).json({
          code: 'CHECKOUT_SESSION_NOT_FOUND',
          message: 'Checkout session not found.',
        });
      }
      console.error('Stripe booking session retrieval failed:', error.message);
      return res.status(502).json({
        code: 'PAYMENT_PROVIDER_ERROR',
        message: 'Unable to verify the payment right now. Please try again.',
      });
    }

    const metadata = session.metadata || {};
    const currentEmail = String(req.dbUser.email || '').trim().toLowerCase();
    const metaEmail = String(metadata.email || '').trim().toLowerCase();
    const quantity = getLineItemQuantity(session);

    if (
      session.mode !== 'payment' ||
      metadata.paymentType !== 'booking' ||
      metaEmail !== currentEmail ||
      !ObjectId.isValid(metadata.eventId || '') ||
      quantity === null ||
      Number(metadata.quantity) !== quantity
    ) {
      return res.status(409).json({
        code: 'PAYMENT_MISMATCH',
        message: 'This checkout session does not match a ticket booking for your account.',
      });
    }
    if (session.payment_status !== 'paid') {
      return res.status(409).json({
        code: 'PAYMENT_NOT_COMPLETED',
        message: 'Payment has not been completed yet.',
      });
    }
    if (session.currency !== 'usd' || !(session.amount_total > 0)) {
      return res.status(409).json({
        code: 'PAYMENT_MISMATCH',
        message: 'The payment details are invalid.',
      });
    }

    const eventId = new ObjectId(metadata.eventId);
    const respondWithExisting = async (booking) => {
      if (booking.attendeeEmail !== req.dbUser.email) {
        return res.status(403).json({
          code: 'FORBIDDEN',
          message: 'This checkout session belongs to another attendee.',
        });
      }
      const payment = await payments.findOne({
        stripeSessionId: session.id,
        paymentType: 'ticket',
      });
      return res.json({
        alreadyProcessed: true,
        booking,
        payment: payment || null,
      });
    };

    const existing = await bookings.findOne({ stripeSessionId: session.id });
    if (existing) return respondWithExisting(existing);

    const event = await events.findOne({ _id: eventId, status: 'approved' });
    if (!event) {
      return res.status(404).json({
        code: 'EVENT_NOT_AVAILABLE',
        message:
          'This event is no longer available for booking. Please contact support about your payment.',
      });
    }

    const expectedCents = Math.round(Number(event.price) * 100) * quantity;
    if (expectedCents <= 0 || session.amount_total !== expectedCents) {
      return res.status(409).json({
        code: 'PAYMENT_MISMATCH',
        message: 'The amount paid does not match this event. Please contact support.',
      });
    }
    if (new Date(event.date).getTime() <= Date.now()) {
      return res.status(409).json({
        code: 'EVENT_ENDED',
        message: 'This event has already taken place. Please contact support about your payment.',
      });
    }

    const now = new Date();
    const reservation = await events.updateOne(
      { _id: event._id, status: 'approved', capacity: { $gte: quantity } },
      { $inc: { capacity: -quantity }, $set: { updatedAt: now } }
    );
    if (reservation.modifiedCount !== 1) {
      const raced = await bookings.findOne({ stripeSessionId: session.id });
      if (raced) return respondWithExisting(raced);
      return res.status(409).json({
        code: 'INSUFFICIENT_CAPACITY',
        message:
          'Your payment succeeded, but not enough seats remain for this event. Please contact support for a refund.',
      });
    }

    const paymentIntentId = getPaymentIntentId(session);
    const transactionId = paymentIntentId || session.id;
    const amount = session.amount_total / 100;
    const bookingDoc = {
      eventId: event._id,
      eventTitle: event.title,
      eventDate: event.date,
      eventLocation: event.location || '',
      organizationEmail: event.organizationEmail || '',
      organizationName: event.organizationName || '',
      attendeeEmail: req.dbUser.email,
      attendeeName: req.dbUser.name || 'Tixora Attendee',
      quantity,
      unitPrice: Number(event.price),
      amount,
      currency: session.currency,
      status: 'paid',
      paymentStatus: 'paid',
      transactionId,
      stripeSessionId: session.id,
      stripePaymentIntentId: paymentIntentId,
      holdExpiresAt: null,
      createdAt: now,
      updatedAt: now,
      paidAt: now,
      cancelledAt: null,
      cancelledBy: '',
      completedAt: null,
      cancellationReason: null,
    };

    let bookingId;
    try {
      const insert = await bookings.insertOne(bookingDoc);
      bookingId = insert.insertedId;
    } catch (error) {
      await events.updateOne({ _id: event._id }, { $inc: { capacity: quantity } });
      if (error?.code === 11000) {
        const duplicate = await bookings.findOne({ stripeSessionId: session.id });
        if (duplicate) return respondWithExisting(duplicate);
      }
      throw error;
    }
    bookingDoc._id = bookingId;

    const paymentDoc = {
      userEmail: req.dbUser.email,
      userName: req.dbUser.name || 'Tixora Attendee',
      amount,
      currency: session.currency,
      paymentType: 'ticket',
      paymentStatus: 'paid',
      transactionId,
      bookingId,
      eventId: event._id,
      eventTitle: event.title,
      organizationEmail: event.organizationEmail || '',
      stripeSessionId: session.id,
      stripePaymentIntentId: paymentIntentId,
      paidAt: now,
      updatedAt: now,
    };
    await payments.updateOne(
      { stripeSessionId: session.id, paymentType: 'ticket' },
      { $set: paymentDoc, $setOnInsert: { createdAt: now } },
      { upsert: true }
    );
    const payment = await payments.findOne({
      stripeSessionId: session.id,
      paymentType: 'ticket',
    });

    return res.status(201).json({
      alreadyProcessed: false,
      booking: bookingDoc,
      payment: payment || null,
    });
  }
);

router.post('/', ...organizerOnly, validateBody(eventCreateSchema), async (req, res) => {
  const collection = eventsCollection(req);

  if (!req.dbUser.isPremium) {
    const eventCount = await collection.countDocuments({
      organizationEmail: req.dbUser.email,
    });
    if (eventCount >= FREE_ORGANIZER_EVENT_LIMIT) {
      return res.status(403).json({
        code: 'PREMIUM_LIMIT_REACHED',
        message:
          'Free organizers can create up to 3 events. Upgrade to Tixora Premium for unlimited events.',
      });
    }
  }

  const organization = await organizationsCollection(req).findOne({
    organizerEmail: req.dbUser.email,
  });
  const now = new Date();
  const event = {
    ...req.body,
    organizationEmail: req.dbUser.email,
    organizationName: organization?.organizationName || req.dbUser.name || 'Tixora Organizer',
    organizationId: organization?._id || null,
    status: 'pending',
    rejectionReason: null,
    createdAt: now,
    updatedAt: now,
  };

  const result = await collection.insertOne(event);
  return res.status(201).json({
    message: 'Event submitted for admin approval.',
    insertedId: result.insertedId,
    event: { ...event, _id: result.insertedId },
  });
});

router.patch('/:id', ...organizerOnly, validateBody(eventUpdateSchema), async (req, res) => {
  const { event, error } = await findOwnedEvent(req);
  if (error) {
    return res.status(error.status).json({ code: error.code, message: error.message });
  }

  if (Object.keys(req.body).length === 0) {
    return res.status(400).json({
      code: 'VALIDATION_ERROR',
      message: 'Provide at least one field to update.',
    });
  }

  const updates = {
    ...req.body,
    status: 'pending',
    rejectionReason: null,
    updatedAt: new Date(),
  };

  await eventsCollection(req).updateOne({ _id: event._id }, { $set: updates });
  const updated = await eventsCollection(req).findOne({ _id: event._id });
  return res.json({
    message: 'Event updated and submitted for admin approval.',
    event: updated,
  });
});

router.delete('/:id', ...organizerOnly, async (req, res) => {
  const { event, error } = await findOwnedEvent(req);
  if (error) {
    return res.status(error.status).json({ code: error.code, message: error.message });
  }

  const activeBookings = await bookingsCollection(req).countDocuments({
    eventId: event._id,
    status: { $in: ['pending', 'paid'] },
  });
  if (activeBookings > 0) {
    return res.status(409).json({
      code: 'EVENT_HAS_ACTIVE_BOOKINGS',
      message: 'This event has active bookings and cannot be deleted.',
    });
  }

  await eventsCollection(req).deleteOne({ _id: event._id });
  return res.json({ message: 'Event deleted successfully.', deletedId: event._id.toString() });
});

module.exports = router;
