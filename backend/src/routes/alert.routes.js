const express = require('express');
const { z } = require('zod');
const { AlertSeverity, AlertStatus } = require('@prisma/client');
const authenticate = require('../middleware/authenticate');
const { validateParams, validateQuery } = require('../middleware/validate');
const asyncHandler = require('../utils/asyncHandler');
const HttpError = require('../utils/httpError');
const { listAlerts, getAlert } = require('../services/alert.service');

const integer = (max, fallback) => z.string().regex(/^[1-9]\d{0,3}$/)
  .transform(Number).pipe(z.number().int().min(1).max(max)).default(fallback);
const filters = z.strictObject({
  endpointId: z.uuid().optional(),
  severity: z.enum(AlertSeverity).optional(),
  status: z.enum(AlertStatus).optional(),
  page: integer(1000, 1),
  limit: integer(100, 25),
});
const router = express.Router();
router.use(authenticate);
router.get('/', validateQuery(filters), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listAlerts(req.auth.userId, req.validatedQuery) });
}));
router.get('/:id', validateParams(z.strictObject({ id: z.uuid() })), asyncHandler(async (req, res) => {
  const data = await getAlert(req.auth.userId, req.params.id);
  if (!data) throw new HttpError(404, 'Alert not found');
  res.json({ success: true, data });
}));

module.exports = router;
