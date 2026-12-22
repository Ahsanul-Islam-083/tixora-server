const express = require('express');
const { verifyToken, verifyNotBlocked } = require('../middleware/auth');

const router = express.Router();
const authOnly = [verifyToken, verifyNotBlocked];

router.get('/mine', ...authOnly, async (req, res) => {
  const payments = await req.app.locals.db
    .collection('payments')
    .find({ userEmail: req.dbUser.email })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ payments });
});

module.exports = router;
