const { z } = require('zod');
const { AlertStatus } = require('@prisma/client');
const express = require('express');
const authenticate = require('../middleware/authenticate');
const validateBody = require('../middleware/validate');
const { validateParams, validateQuery } = validateBody;
const asyncHandler = require('../utils/asyncHandler');
const HttpError = require('../utils/httpError');
const { listAlerts, getAlert } = require('../services/alert.service');

const { transitionAlert } = require('../services/alertLifecycle.service');
const transition = z.strictObject({
  status: z.enum(AlertStatus),
  expectedRevision: z.number().int().min(0).max(2147483646),
  requestId: z.uuid(),
  reason: z.string().max(500).trim().min(1).refine((value) => !/[\u0000-\u001f\u007f]/.test(value)).optional(),
});

const { alertFilters, idParams } = require('../validations/investigation.validation');
const router = express.Router();
router.use(authenticate);
router.get('/', validateQuery(alertFilters), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listAlerts(req.auth.userId, req.validatedQuery) });
}));
router.get('/:id', validateParams(idParams), asyncHandler(async (req, res) => {
  const data = await getAlert(req.auth.userId, req.params.id);
  if (!data) throw new HttpError(404, 'Alert not found');
  res.json({ success: true, data });
}));

router.patch('/:id/status', validateParams(idParams), validateBody(transition), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await transitionAlert(req.auth.userId, req.params.id, req.body) });
}));

module.exports = router;
