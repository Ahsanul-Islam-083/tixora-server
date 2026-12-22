const Stripe = require('stripe');

const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const stripe = stripeSecretKey ? new Stripe(stripeSecretKey) : null;

const paymentsNotConfigured = (res) =>
  res.status(503).json({
    code: 'PAYMENTS_NOT_CONFIGURED',
    message: 'Online payments are not configured yet. Please try again later.',
  });

const getPaymentIntentId = (session) => {
  if (!session.payment_intent) return null;
  return typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent.id;
};

const getSubscriptionId = (session) => {
  if (!session.subscription) return null;
  return typeof session.subscription === 'string'
    ? session.subscription
    : session.subscription.id;
};

const isMissingStripeResource = (error) =>
  error?.statusCode === 404 ||
  error?.code === 'resource_missing' ||
  error?.raw?.code === 'resource_missing';

const retrieveCheckoutSession = (sessionId, expand = []) =>
  stripe.checkout.sessions.retrieve(sessionId, { expand });

module.exports = {
  stripe,
  paymentsNotConfigured,
  getPaymentIntentId,
  getSubscriptionId,
  isMissingStripeResource,
  retrieveCheckoutSession,
};
