const asyncHandler = require('../utils/asyncHandler');
const logger = require('../config/logger');
const enrollment = require('../services/enrollment.service');

const create = asyncHandler(async (req, res) => {
  const data = await enrollment.createToken(req.auth.userId, req.body);
  logger.info('Enrollment token created', { enrollmentId: data.id, ownerId: req.auth.userId });
  res.status(201).json({ success: true, data });
});

const list = asyncHandler(async (req, res) => {
  const tokens = await enrollment.listTokens(req.auth.userId);
  res.json({ success: true, data: { tokens } });
});

const revoke = asyncHandler(async (req, res) => {
  const data = await enrollment.revokeToken(req.auth.userId, req.params.id);
  logger.info('Enrollment token revocation requested', {
    enrollmentId: data.id,
    ownerId: req.auth.userId,
    status: data.status,
  });
  res.json({ success: true, data });
});

module.exports = { create, list, revoke };
