const express = require('express');
const { ObjectId } = require('mongodb');
const { verifyToken, verifyNotBlocked, requireRole } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate');
const { eventCreateSchema, eventUpdateSchema } = require('../utils/schemas');

const router = express.Router();
const organizerOnly = [verifyToken, verifyNotBlocked, requireRole('organizer')];

const eventsCollection = (req) => req.app.locals.db.collection('events');
const organizationsCollection = (req) => req.app.locals.db.collection('organizations');
const bookingsCollection = (req) => req.app.locals.db.collection('bookings');

const FREE_ORGANIZER_EVENT_LIMIT = 3;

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
