const express = require('express');
const { verifyToken, verifyNotBlocked, requireRole } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { sessionIdSchema } = require('../utils/schemas');
const {
  stripe,
  paymentsNotConfigured,
  getPaymentIntentId,
  getSubscriptionId,
  isMissingStripeResource,
  retrieveCheckoutSession,
} = require('../services/stripeService');

const router = express.Router();
const organizerOnly = [verifyToken, verifyNotBlocked, requireRole('organizer')];

router.patch(
  '/upgrade-premium/:email',
  ...organizerOnly,
  validateBody(sessionIdSchema),
  async (req, res) => {
    const requestedEmail = String(req.params.email || '').trim().toLowerCase();
    const currentEmail = String(req.dbUser.email || '').trim().toLowerCase();

    if (!requestedEmail) {
      return res.status(400).json({
        code: 'EMAIL_REQUIRED',
        message: 'An organizer email is required.',
      });
    }
    if (requestedEmail !== currentEmail) {
      return res.status(403).json({
        code: 'FORBIDDEN',
        message: 'You can only upgrade premium for your own account.',
      });
    }
    if (!stripe) return paymentsNotConfigured(res);

    const { sessionId } = req.body;
    let session;
    try {
      session = await retrieveCheckoutSession(sessionId, ['payment_intent']);
    } catch (error) {
      if (isMissingStripeResource(error)) {
        return res.status(404).json({
          code: 'CHECKOUT_SESSION_NOT_FOUND',
          message: 'Checkout session not found.',
        });
      }
      console.error('Stripe premium session retrieval failed:', error.message);
      return res.status(502).json({
        code: 'PAYMENT_PROVIDER_ERROR',
        message: 'Unable to verify the premium payment right now. Please try again.',
      });
    }

    const metadata = session.metadata || {};
    const metaEmail = String(metadata.email || '').trim().toLowerCase();
    if (
      session.mode !== 'subscription' ||
      metadata.paymentType !== 'premium' ||
      metaEmail !== currentEmail
    ) {
      return res.status(409).json({
        code: 'PAYMENT_MISMATCH',
        message: 'This checkout session does not match your premium upgrade.',
      });
    }
    if (session.payment_status !== 'paid') {
      return res.status(409).json({
        code: 'PAYMENT_NOT_COMPLETED',
        message: 'Premium payment has not been completed yet.',
      });
    }
    if (session.currency !== 'usd' || !(session.amount_total > 0)) {
      return res.status(409).json({
        code: 'PAYMENT_MISMATCH',
        message: 'The premium payment details are invalid.',
      });
    }

    const db = req.app.locals.db;
    const payments = db.collection('payments');
    const users = db.collection('user');

    const existingPaid = await payments.findOne({
      stripeSessionId: session.id,
      paymentType: 'premium',
      paymentStatus: 'paid',
    });

    const now = new Date();
    const subscriptionId = getSubscriptionId(session);
    const paymentIntentId = getPaymentIntentId(session);
    const transactionId = subscriptionId || paymentIntentId || session.id;

    const paymentDoc = {
      userEmail: req.dbUser.email,
      userName: req.dbUser.name || 'Tixora Organizer',
      amount: session.amount_total / 100,
      currency: session.currency,
      paymentType: 'premium',
      paymentStatus: 'paid',
      transactionId,
      bookingId: null,
      eventId: null,
      eventTitle: null,
      organizationEmail: req.dbUser.email,
      stripeSessionId: session.id,
      stripePaymentIntentId: paymentIntentId,
      stripeSubscriptionId: subscriptionId,
      paidAt: now,
      updatedAt: now,
    };

    try {
      await payments.updateOne(
        { stripeSessionId: session.id, paymentType: 'premium' },
        { $set: paymentDoc, $setOnInsert: { createdAt: now } },
        { upsert: true }
      );
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }

    const userFilter = req.dbUser._id
      ? { _id: req.dbUser._id }
      : { email: req.dbUser.email };
    await users.updateOne(userFilter, {
      $set: { isPremium: true, updatedAt: now },
    });

    const payment = await payments.findOne({
      stripeSessionId: session.id,
      paymentType: 'premium',
    });
    return res.json({
      alreadyProcessed: Boolean(existingPaid),
      isPremium: true,
      payment: payment || null,
    });
  }
);

module.exports = router;
