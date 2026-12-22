const express = require('express');
const { ObjectId } = require('mongodb');
const { verifyToken, verifyNotBlocked, requireRole } = require('../middleware/auth');
const { validateBody, validateQuery } = require('../middleware/validate');
const {
  organizationSchema,
  organizationUpdateSchema,
  featuredQuerySchema,
} = require('../utils/schemas');

const router = express.Router();
const organizerOnly = [verifyToken, verifyNotBlocked, requireRole('organizer')];

const organizationsCollection = (req) => req.app.locals.db.collection('organizations');

router.get('/featured', validateQuery(featuredQuerySchema), async (req, res) => {
  const { limit } = req.validatedQuery;
  const organizations = await organizationsCollection(req)
    .aggregate([
      { $match: { status: 'active' } },
      {
        $lookup: {
          from: 'events',
          let: { organizerEmail: '$organizerEmail' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$organizationEmail', '$$organizerEmail'] },
                    { $eq: ['$status', 'approved'] },
                  ],
                },
              },
            },
            { $count: 'count' },
          ],
          as: 'approvedEvents',
        },
      },
      {
        $addFields: {
          eventCount: {
            $ifNull: [{ $arrayElemAt: ['$approvedEvents.count', 0] }, 0],
          },
        },
      },
      { $project: { approvedEvents: 0 } },
      { $sort: { eventCount: -1, createdAt: -1 } },
      { $limit: limit },
    ])
    .toArray();
  res.json({ organizations });
});

router.get('/my', ...organizerOnly, async (req, res) => {
  const organization = await organizationsCollection(req).findOne({
    organizerEmail: req.dbUser.email,
  });
  res.json({ organization: organization || null });
});

router.post('/', ...organizerOnly, validateBody(organizationSchema), async (req, res) => {
  const collection = organizationsCollection(req);
  const existing = await collection.findOne({ organizerEmail: req.dbUser.email });
  if (existing) {
    return res.status(409).json({
      code: 'ORGANIZATION_EXISTS',
      message: 'You already have an organization profile.',
    });
  }

  const now = new Date();
  const organization = {
    organizationName: req.body.organizationName,
    logo: req.body.logo || '',
    website: req.body.website || '',
    description: req.body.description,
    organizerEmail: req.dbUser.email,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  };

  const result = await collection.insertOne(organization);
  return res.status(201).json({
    message: 'Organization created successfully.',
    insertedId: result.insertedId,
    organization: { ...organization, _id: result.insertedId },
  });
});

router.patch('/:id', ...organizerOnly, validateBody(organizationUpdateSchema), async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    return res.status(400).json({ code: 'INVALID_ID', message: 'Invalid organization id.' });
  }

  const collection = organizationsCollection(req);
  const organization = await collection.findOne({ _id: new ObjectId(id) });
  if (!organization) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Organization not found.' });
  }
  if (organization.organizerEmail !== req.dbUser.email) {
    return res.status(403).json({
      code: 'FORBIDDEN',
      message: 'You can only update your own organization.',
    });
  }

  const updates = { ...req.body, updatedAt: new Date() };
  await collection.updateOne({ _id: organization._id }, { $set: updates });
  const updated = await collection.findOne({ _id: organization._id });
  return res.json({ message: 'Organization updated successfully.', organization: updated });
});

module.exports = router;
