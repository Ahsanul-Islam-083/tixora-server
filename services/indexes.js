const ensureIndexes = async (db) => {
  await Promise.all([
    db.collection('user').createIndexes([
      { key: { role: 1 }, name: 'user_role_idx' },
      { key: { isBlocked: 1 }, name: 'user_isBlocked_idx' },
      { key: { isPremium: 1 }, name: 'user_isPremium_idx' },
    ]),
    db.collection('organizations').createIndexes([
      { key: { organizerEmail: 1 }, name: 'org_organizerEmail_unique', unique: true },
      { key: { status: 1 }, name: 'org_status_idx' },
    ]),
    db.collection('events').createIndexes([
      { key: { status: 1, date: 1 }, name: 'events_status_date_idx' },
      {
        key: { organizationEmail: 1, createdAt: -1 },
        name: 'events_organizer_created_idx',
      },
      { key: { category: 1, status: 1 }, name: 'events_category_status_idx' },
      { key: { location: 1, status: 1 }, name: 'events_location_status_idx' },
    ]),
    db.collection('bookings').createIndexes([
      {
        key: { attendeeEmail: 1, createdAt: -1 },
        name: 'bookings_attendee_created_idx',
      },
      {
        key: { organizationEmail: 1, createdAt: -1 },
        name: 'bookings_org_created_idx',
      },
      { key: { eventId: 1, status: 1 }, name: 'bookings_event_status_idx' },
      {
        key: { status: 1, paymentStatus: 1, holdExpiresAt: 1 },
        name: 'bookings_hold_cleanup_idx',
      },
      {
        key: { stripeSessionId: 1 },
        name: 'bookings_stripeSessionId_unique',
        unique: true,
        partialFilterExpression: { stripeSessionId: { $type: 'string' } },
      },
      {
        key: { transactionId: 1 },
        name: 'bookings_transactionId_unique',
        unique: true,
        partialFilterExpression: { transactionId: { $type: 'string' } },
      },
    ]),
    db.collection('payments').createIndexes([
      { key: { userEmail: 1, createdAt: -1 }, name: 'payments_user_created_idx' },
      {
        key: { organizationEmail: 1, createdAt: -1 },
        name: 'payments_org_created_idx',
      },
      {
        key: { paymentType: 1, paymentStatus: 1 },
        name: 'payments_type_status_idx',
      },
      { key: { bookingId: 1 }, name: 'payments_booking_idx' },
      {
        key: { stripeSessionId: 1 },
        name: 'payments_stripeSessionId_unique',
        unique: true,
        partialFilterExpression: { stripeSessionId: { $type: 'string' } },
      },
      {
        key: { transactionId: 1 },
        name: 'payments_transactionId_unique',
        unique: true,
        partialFilterExpression: { transactionId: { $type: 'string' } },
      },
    ]),
  ]);
};

module.exports = { ensureIndexes };
