const releaseBookingHold = async (db, booking, reason) => {
  const now = new Date();
  const bookings = db.collection('bookings');
  const events = db.collection('events');
  const payments = db.collection('payments');

  const claim = await bookings.updateOne(
    { _id: booking._id, status: 'pending', paymentStatus: 'unpaid' },
    {
      $set: {
        status: 'cancelled',
        paymentStatus: 'cancelled',
        cancellationReason: reason,
        cancelledAt: now,
        updatedAt: now,
        holdExpiresAt: null,
      },
    }
  );

  if (claim.modifiedCount !== 1) return null;

  await events.updateOne(
    { _id: booking.eventId },
    { $inc: { capacity: booking.quantity }, $set: { updatedAt: now } }
  );

  if (booking.stripeSessionId) {
    await payments.updateOne(
      { stripeSessionId: booking.stripeSessionId, paymentStatus: 'pending' },
      { $set: { paymentStatus: 'cancelled', updatedAt: now } }
    );
  }

  return bookings.findOne({ _id: booking._id });
};

const releaseExpiredHolds = async (db) => {
  const now = new Date();
  const expiredBookings = await db
    .collection('bookings')
    .find({
      status: 'pending',
      paymentStatus: 'unpaid',
      holdExpiresAt: { $lte: now },
    })
    .limit(50)
    .toArray();

  let released = 0;
  for (const booking of expiredBookings) {
    const updated = await releaseBookingHold(db, booking, 'Payment hold expired');
    if (updated) released += 1;
  }
  return released;
};

const cancelBooking = async (db, booking, { reason = 'Booking cancelled', cancelledBy = '' } = {}) => {
  const now = new Date();
  const bookings = db.collection('bookings');
  const events = db.collection('events');
  const payments = db.collection('payments');

  const isPending = booking.status === 'pending';
  if (!isPending && booking.status !== 'paid') return null;

  const filter = isPending
    ? { _id: booking._id, status: 'pending', paymentStatus: 'unpaid' }
    : { _id: booking._id, status: 'paid', paymentStatus: 'paid' };

  const updates = {
    status: 'cancelled',
    cancellationReason: reason,
    cancelledBy,
    cancelledAt: now,
    updatedAt: now,
    holdExpiresAt: null,
  };
  if (isPending) updates.paymentStatus = 'cancelled';

  const claim = await bookings.updateOne(filter, { $set: updates });
  if (claim.modifiedCount !== 1) return null;

  await events.updateOne(
    { _id: booking.eventId },
    { $inc: { capacity: booking.quantity }, $set: { updatedAt: now } }
  );

  if (isPending && booking.stripeSessionId) {
    await payments.updateOne(
      { stripeSessionId: booking.stripeSessionId, paymentStatus: 'pending' },
      { $set: { paymentStatus: 'cancelled', updatedAt: now } }
    );
  }

  return bookings.findOne({ _id: booking._id });
};

const completeBooking = async (db, booking) => {
  const now = new Date();
  const bookings = db.collection('bookings');
  const claim = await bookings.updateOne(
    { _id: booking._id, status: 'paid' },
    { $set: { status: 'completed', completedAt: now, updatedAt: now } }
  );
  if (claim.modifiedCount !== 1) return null;
  return bookings.findOne({ _id: booking._id });
};

module.exports = {
  releaseBookingHold,
  releaseExpiredHolds,
  cancelBooking,
  completeBooking,
};
