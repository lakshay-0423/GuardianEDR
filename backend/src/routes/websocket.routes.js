const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const validateBody = require('../middleware/validate');
const hasSecureTransport = require('../utils/secureTransport');
const HttpError = require('../utils/httpError');
const { registry } = require('../websocket/tickets');

const router = express.Router();
router.post('/ticket', (req, res, next) => {
  if (req.originalUrl.includes('?')) return next(new HttpError(400, 'Ticket queries are unsupported'));
  if (!hasSecureTransport(req)) return next(new HttpError(403, 'HTTPS is required'));
  return next();
}, authenticate, validateBody(z.object({}).strict().default({})), (req, res) => {
  res.status(201).json({ success: true, data: registry.issue(req.auth) });
});
module.exports = router;
