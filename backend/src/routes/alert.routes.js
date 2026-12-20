const express = require('express');
const authenticate = require('../middleware/authenticate');
const { validateParams, validateQuery } = require('../middleware/validate');
const asyncHandler = require('../utils/asyncHandler');
const HttpError = require('../utils/httpError');
const { listAlerts, getAlert } = require('../services/alert.service');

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

module.exports = router;
