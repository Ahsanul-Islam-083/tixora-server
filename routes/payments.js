const express = require('express');
const { ObjectId } = require('mongodb');
const Stripe = require('stripe');
const { verifyToken, verifyNotBlocked, requireRole } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { checkoutSchema, sessionIdSchema } = require('../utils/schemas');
const { releaseBookingHold, releaseExpiredHolds } = require('../services/bookingService');

const router = express.Router();
const attendeeOnly = [verifyToken, verifyNotBlocked, requireRole('attendee')];
const organizerOnly = [verifyToken, verifyNotBlocked, requireRole('organizer')];
const authOnly = [verifyToken, verifyNotBlocked];

const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const stripe = stripeSecretKey ? new Stripe(stripeSecretKey) : null;
const clientUrl = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
const premiumPriceId = process.env.STRIPE_PREMIUM_PRICE_ID || null;

const HOLD_MINUTES = 31;
const PREMIUM_PRICE_USD = 49;

const getPaymentIntentId = (session) => {
  if (!session.payment_intent) return null;
  return typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent.id;
};

const paymentInProgress = (res) =>
  res.status(503).json({
    code: 'PAYMENTS_NOT_CONFIGURED',
    message: 'Online payments are not configured yet. Please try again later.',
  });

router.get('/mine', ...authOnly, async (req, res) => {
  const payments = await req.app.locals.db
    .collection('payments')
    .find({ userEmail: req.dbUser.email })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ payments });
});

router.post('/checkout', ...attendeeOnly, validateBody(checkoutSchema), async (req, res) => {
  if (!stripe) return paymentInProgress(res);

  const db = req.app.locals.db;
  const events = db.collection('events');
  const bookings = db.collection('bookings');
  const payments = db.collection('payments');

  const { eventId, quantity } = req.body;
  await releaseExpiredHolds(db);

  const event = await events.findOne({ _id: new ObjectId(eventId), status: 'approved' });
  if (!event) {
    return res.status(404).json({
      code: 'EVENT_NOT_FOUND',
      message: 'This event is not available for booking.',
    });
  }
  if (new Date(event.date).getTime() <= Date.now()) {
    return res.status(409).json({
      code: 'EVENT_ENDED',
      message: 'This event has already taken place.',
    });
  }
  if (event.capacity < quantity) {
    return res.status(409).json({
      code: 'INSUFFICIENT_CAPACITY',
      message: `Only ${event.capacity} seat(s) remain for this event.`,
    });
  }

  const unitAmountCents = Math.round(Number(event.price) * 100);
  const amount = (unitAmountCents * quantity) / 100;
  const now = new Date();

  const reservation = await events.updateOne(
    {
      _id: event._id,
      status: 'approved',
      capacity: { $gte: quantity },
      date: { $gt: now },
    },
    { $inc: { capacity: -quantity }, $set: { updatedAt: now } }
  );
  if (reservation.modifiedCount !== 1) {
    return res.status(409).json({
      code: 'INSUFFICIENT_CAPACITY',
      message: 'Not enough seats remain for this event. Please update your quantity.',
    });
  }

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
    unitPrice: unitAmountCents / 100,
    amount,
    currency: 'usd',
    status: 'pending',
    paymentStatus: 'unpaid',
    transactionId: null,
    stripeSessionId: null,
    stripePaymentIntentId: null,
    holdExpiresAt: new Date(now.getTime() + HOLD_MINUTES * 60 * 1000),
    createdAt: now,
    updatedAt: now,
    paidAt: null,
    cancelledAt: null,
    completedAt: null,
    cancellationReason: null,
  };

  let bookingId;
  try {
    const bookingResult = await bookings.insertOne(bookingDoc);
    bookingId = bookingResult.insertedId;
  } catch (error) {
    await events.updateOne({ _id: event._id }, { $inc: { capacity: quantity } });
    throw error;
  }
  bookingDoc._id = bookingId;

  if (unitAmountCents <= 0) {
    const paidAt = new Date();
    const transactionId = `free_${bookingId.toString()}`;
    await bookings.updateOne(
      { _id: bookingId },
      {
        $set: {
          status: 'paid',
          paymentStatus: 'paid',
          transactionId,
          holdExpiresAt: null,
          paidAt,
          updatedAt: paidAt,
        },
      }
    );
    await payments.insertOne({
      userEmail: req.dbUser.email,
      userName: req.dbUser.name || 'Tixora Attendee',
      amount: 0,
      currency: 'usd',
      paymentType: 'ticket',
      paymentStatus: 'paid',
      transactionId,
      bookingId,
      eventId: event._id,
      eventTitle: event.title,
      organizationEmail: event.organizationEmail || '',
      stripeSessionId: null,
      stripePaymentIntentId: null,
      createdAt: paidAt,
      paidAt,
      updatedAt: paidAt,
    });
    return res.status(201).json({
      free: true,
      bookingId: bookingId.toString(),
      url: `${clientUrl}/payment/success?booking_id=${bookingId.toString()}`,
    });
  }

  let session;
  try {
    session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        payment_method_types: ['card'],
        customer_email: req.dbUser.email,
        client_reference_id: bookingId.toString(),
        line_items: [
          {
            price_data: {
              currency: 'usd',
              product_data: {
                name: event.title,
                description: `Tixora tickets for ${event.title}`,
              },
              unit_amount: unitAmountCents,
            },
            quantity,
          },
        ],
        success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl}/events/${event._id.toString()}?checkout=cancelled&session_id={CHECKOUT_SESSION_ID}`,
        expires_at: Math.floor(bookingDoc.holdExpiresAt.getTime() / 1000),
        metadata: {
          bookingId: bookingId.toString(),
          eventId: event._id.toString(),
          attendeeEmail: req.dbUser.email,
          organizationEmail: event.organizationEmail || '',
          quantity: String(quantity),
          paymentType: 'ticket',
        },
      },
      { idempotencyKey: `tixora-ticket-checkout-${bookingId.toString()}` }
    );
  } catch (error) {
    console.error('Stripe checkout session creation failed:', error.message);
    await releaseBookingHold(db, bookingDoc, 'Unable to start payment session');
    return res.status(502).json({
      code: 'PAYMENT_SESSION_FAILED',
      message: 'Unable to start the payment session. Please try again.',
    });
  }

  await bookings.updateOne(
    { _id: bookingId },
    { $set: { stripeSessionId: session.id, updatedAt: new Date() } }
  );
  await payments.updateOne(
    { stripeSessionId: session.id },
    {
      $setOnInsert: {
        userEmail: req.dbUser.email,
        userName: req.dbUser.name || 'Tixora Attendee',
        amount,
        currency: 'usd',
        paymentType: 'ticket',
        paymentStatus: 'pending',
        transactionId: session.id,
        bookingId,
        eventId: event._id,
        eventTitle: event.title,
        organizationEmail: event.organizationEmail || '',
        stripeSessionId: session.id,
        stripePaymentIntentId: null,
        createdAt: now,
        paidAt: null,
        updatedAt: now,
      },
    },
    { upsert: true }
  );

  return res.status(201).json({
    url: session.url,
    sessionId: session.id,
    bookingId: bookingId.toString(),
  });
});

router.post('/verify', ...attendeeOnly, validateBody(sessionIdSchema), async (req, res) => {
  if (!stripe) return paymentInProgress(res);

  const db = req.app.locals.db;
  const bookings = db.collection('bookings');
  const payments = db.collection('payments');
  const events = db.collection('events');
  const { sessionId } = req.body;

  const booking = await bookings.findOne({ stripeSessionId: sessionId });
  if (!booking) {
    return res.status(404).json({
      code: 'BOOKING_NOT_FOUND',
      message: 'No booking was found for this checkout session.',
    });
  }
  if (booking.attendeeEmail !== req.dbUser.email) {
    return res.status(403).json({
      code: 'FORBIDDEN',
      message: 'You cannot verify a checkout session that belongs to another user.',
    });
  }

  const retrievePayment = async () =>
    payments.findOne({ stripeSessionId: sessionId, paymentType: 'ticket' });

  if (
    booking.paymentStatus === 'paid' ||
    booking.status === 'paid' ||
    booking.status === 'completed'
  ) {
    const payment = await retrievePayment();
    return res.json({
      alreadyProcessed: true,
      booking,
      payment: payment || null,
    });
  }

  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['payment_intent'],
    });
  } catch (error) {
    console.error('Stripe session retrieval failed:', error.message);
    return res.status(502).json({
      code: 'PAYMENT_PROVIDER_ERROR',
      message: 'Unable to verify the payment right now. Please try again.',
    });
  }

  const metaBookingId = session.metadata?.bookingId;
  if (metaBookingId && metaBookingId !== booking._id.toString()) {
    return res.status(409).json({
      code: 'PAYMENT_MISMATCH',
      message: 'This checkout session does not match the booking.',
    });
  }

  if (session.payment_status !== 'paid') {
    if (session.status === 'expired') {
      await releaseBookingHold(db, booking, 'Payment session expired');
    }
    return res.status(409).json({
      code: 'PAYMENT_NOT_COMPLETED',
      message:
        session.status === 'expired'
          ? 'This checkout session expired and the seat hold was released.'
          : 'Payment has not been completed yet.',
    });
  }

  const expectedCents = Math.round(Number(booking.amount) * 100);
  const metaEventId = session.metadata?.eventId;
  if (
    session.amount_total !== expectedCents ||
    session.currency !== booking.currency ||
    (metaEventId && metaEventId !== booking.eventId.toString())
  ) {
    return res.status(409).json({
      code: 'PAYMENT_MISMATCH',
      message: 'The payment details do not match this booking. Please contact support.',
    });
  }

  if (booking.status === 'cancelled') {
    const reserveAgain = await events.updateOne(
      {
        _id: booking.eventId,
        status: 'approved',
        capacity: { $gte: booking.quantity },
      },
      { $inc: { capacity: -booking.quantity }, $set: { updatedAt: new Date() } }
    );
    if (reserveAgain.modifiedCount !== 1) {
      return res.status(409).json({
        code: 'PAYMENT_SUCCEEDED_NO_CAPACITY',
        message:
          'Your payment succeeded, but the seat hold had expired and the event is now sold out. Please contact support for a refund.',
      });
    }
  }

  const paymentIntentId = getPaymentIntentId(session);
  const transactionId = paymentIntentId || session.id;
  const paidAt = new Date();

  const claim = await bookings.updateOne(
    { _id: booking._id, paymentStatus: { $ne: 'paid' } },
    {
      $set: {
        status: 'paid',
        paymentStatus: 'paid',
        transactionId,
        stripePaymentIntentId: paymentIntentId,
        holdExpiresAt: null,
        cancellationReason: null,
        paidAt,
        updatedAt: paidAt,
      },
    }
  );

  if (claim.modifiedCount !== 1) {
    if (booking.status === 'cancelled') {
      await events.updateOne(
        { _id: booking.eventId },
        { $inc: { capacity: booking.quantity } }
      );
    }
    const currentBooking = await bookings.findOne({ _id: booking._id });
    if (currentBooking?.paymentStatus === 'paid') {
      return res.json({
        alreadyProcessed: true,
        booking: currentBooking,
        payment: (await retrievePayment()) || null,
      });
    }
    return res.status(409).json({
      code: 'BOOKING_STATE_CHANGED',
      message: 'The booking state changed while verifying payment. Please refresh.',
    });
  }

  const paymentDoc = {
    userEmail: booking.attendeeEmail,
    userName: booking.attendeeName,
    amount: booking.amount,
    currency: booking.currency,
    paymentType: 'ticket',
    paymentStatus: 'paid',
    transactionId,
    bookingId: booking._id,
    eventId: booking.eventId,
    eventTitle: booking.eventTitle,
    organizationEmail: booking.organizationEmail || '',
    stripeSessionId: session.id,
    stripePaymentIntentId: paymentIntentId,
    paidAt,
    updatedAt: paidAt,
  };
  await payments.updateOne(
    { stripeSessionId: session.id },
    { $set: paymentDoc, $setOnInsert: { createdAt: booking.createdAt || paidAt } },
    { upsert: true }
  );

  const updatedBooking = await bookings.findOne({ _id: booking._id });
  const payment = await retrievePayment();
  return res.json({
    alreadyProcessed: false,
    booking: updatedBooking,
    payment,
  });
});

router.post('/cancel', ...attendeeOnly, validateBody(sessionIdSchema), async (req, res) => {
  const db = req.app.locals.db;
  const bookings = db.collection('bookings');
  const { sessionId } = req.body;

  const booking = await bookings.findOne({ stripeSessionId: sessionId });
  if (!booking) {
    return res.status(404).json({
      code: 'BOOKING_NOT_FOUND',
      message: 'No booking was found for this checkout session.',
    });
  }
  if (booking.attendeeEmail !== req.dbUser.email) {
    return res.status(403).json({
      code: 'FORBIDDEN',
      message: 'You cannot cancel a checkout session that belongs to another user.',
    });
  }
  if (booking.paymentStatus === 'paid' || ['paid', 'completed'].includes(booking.status)) {
    return res.status(409).json({
      code: 'PAYMENT_ALREADY_COMPLETED',
      message: 'This payment is already complete and cannot be cancelled here.',
    });
  }
  if (booking.status === 'cancelled') {
    return res.json({
      code: 'ALREADY_CANCELLED',
      message: 'This checkout session was already cancelled.',
      booking,
    });
  }

  if (stripe) {
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      if (session.status === 'open') {
        await stripe.checkout.sessions.expire(sessionId);
      }
    } catch (error) {
      console.error('Unable to expire Stripe checkout session:', error.message);
    }
  }

  const released = await releaseBookingHold(db, booking, 'Checkout cancelled by attendee');
  if (!released) {
    const latest = await bookings.findOne({ _id: booking._id });
    if (latest?.paymentStatus === 'paid') {
      return res.status(409).json({
        code: 'PAYMENT_ALREADY_COMPLETED',
        message: 'This payment was completed and cannot be cancelled.',
      });
    }
    return res.json({
      code: 'ALREADY_CANCELLED',
      message: 'The seat hold is no longer active.',
      booking: latest,
    });
  }

  return res.json({
    message: 'Checkout cancelled and seats released.',
    booking: released,
  });
});

router.post('/premium/checkout', ...organizerOnly, async (req, res) => {
  if (req.dbUser.isPremium) {
    return res.status(409).json({
      code: 'ALREADY_PREMIUM',
      message: 'Your organizer account is already Premium.',
    });
  }
  if (!stripe) return paymentInProgress(res);

  const lineItem = premiumPriceId
    ? { price: premiumPriceId, quantity: 1 }
    : {
        price_data: {
          currency: 'usd',
          product_data: {
            name: 'Tixora Premium',
            description: 'Unlimited events for organizers',
          },
          unit_amount: PREMIUM_PRICE_USD * 100,
        },
        quantity: 1,
      };

  let session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      customer_email: req.dbUser.email,
      client_reference_id: req.dbUser._id?.toString(),
      line_items: [lineItem],
      success_url: `${clientUrl}/dashboard/organizer/premium?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${clientUrl}/dashboard/organizer/premium?checkout=cancelled`,
      metadata: {
        type: 'premium',
        email: req.dbUser.email,
        userId: req.dbUser._id ? req.dbUser._id.toString() : '',
      },
    });
  } catch (error) {
    console.error('Stripe premium checkout session creation failed:', error.message);
    return res.status(502).json({
      code: 'PAYMENT_SESSION_FAILED',
      message: 'Unable to start the premium checkout. Please try again.',
    });
  }

  const now = new Date();
  const amount =
    typeof session.amount_total === 'number'
      ? session.amount_total / 100
      : PREMIUM_PRICE_USD;

  await req.app.locals.db.collection('payments').updateOne(
    { stripeSessionId: session.id },
    {
      $setOnInsert: {
        userEmail: req.dbUser.email,
        userName: req.dbUser.name || 'Tixora Organizer',
        amount,
        currency: 'usd',
        paymentType: 'premium',
        paymentStatus: 'pending',
        transactionId: session.id,
        bookingId: null,
        eventId: null,
        eventTitle: null,
        organizationEmail: req.dbUser.email,
        stripeSessionId: session.id,
        stripePaymentIntentId: null,
        createdAt: now,
        paidAt: null,
        updatedAt: now,
      },
    },
    { upsert: true }
  );

  return res.status(201).json({ url: session.url, sessionId: session.id });
});

router.post(
  '/premium/verify',
  ...organizerOnly,
  validateBody(sessionIdSchema),
  async (req, res) => {
    if (!stripe) return paymentInProgress(res);

    const db = req.app.locals.db;
    const payments = db.collection('payments');
    const users = db.collection('user');
    const { sessionId } = req.body;

    const payment = await payments.findOne({
      stripeSessionId: sessionId,
      paymentType: 'premium',
    });
    if (!payment) {
      return res.status(404).json({
        code: 'PAYMENT_NOT_FOUND',
        message: 'No premium payment was found for this checkout session.',
      });
    }
    if (payment.userEmail !== req.dbUser.email) {
      return res.status(403).json({
        code: 'FORBIDDEN',
        message: 'You cannot verify a premium upgrade for another user.',
      });
    }

    const markPremium = async () => {
      await users.updateOne(
        { email: req.dbUser.email },
        { $set: { isPremium: true, updatedAt: new Date() } }
      );
    };

    if (payment.paymentStatus === 'paid') {
      await markPremium();
      return res.json({ alreadyProcessed: true, isPremium: true, payment });
    }

    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ['payment_intent'],
      });
    } catch (error) {
      console.error('Stripe premium session retrieval failed:', error.message);
      return res.status(502).json({
        code: 'PAYMENT_PROVIDER_ERROR',
        message: 'Unable to verify the premium payment right now. Please try again.',
      });
    }

    if (
      session.metadata?.type !== 'premium' ||
      session.metadata?.email !== req.dbUser.email
    ) {
      return res.status(409).json({
        code: 'PAYMENT_MISMATCH',
        message: 'This checkout session does not match your premium upgrade.',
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
        message: 'The premium payment details are invalid.',
      });
    }

    const paymentIntentId = getPaymentIntentId(session);
    const paidAt = new Date();
    const claim = await payments.updateOne(
      { _id: payment._id, paymentStatus: { $ne: 'paid' } },
      {
        $set: {
          paymentStatus: 'paid',
          transactionId: paymentIntentId || session.id,
          stripePaymentIntentId: paymentIntentId,
          paidAt,
          updatedAt: paidAt,
        },
      }
    );

    if (claim.modifiedCount !== 1) {
      const latest = await payments.findOne({ _id: payment._id });
      if (latest?.paymentStatus === 'paid') {
        await markPremium();
        return res.json({ alreadyProcessed: true, isPremium: true, payment: latest });
      }
      return res.status(409).json({
        code: 'PAYMENT_STATE_CHANGED',
        message: 'The payment state changed while verifying. Please refresh.',
      });
    }

    await markPremium();
    const updatedPayment = await payments.findOne({ _id: payment._id });
    return res.json({
      alreadyProcessed: false,
      isPremium: true,
      payment: updatedPayment,
    });
  }
);

module.exports = router;
