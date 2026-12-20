const express = require('express');
const authenticate = require('../middleware/authenticate');
const { validateQuery, validateParams } = require('../middleware/validate');
const asyncHandler = require('../utils/asyncHandler');
const HttpError = require('../utils/httpError');
const { detectionFilters, overviewFilters, idParams } = require('../validations/investigation.validation');
const { listDetections, getDetection, overview } = require('../services/investigation.service');

const router = express.Router();
router.use(authenticate);
router.get('/', validateQuery(detectionFilters), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listDetections(req.auth.userId, req.validatedQuery) });
}));
router.get('/overview', validateQuery(overviewFilters), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await overview(req.auth.userId, req.validatedQuery) });
}));
router.get('/:id', validateParams(idParams), asyncHandler(async (req, res) => {
  const data = await getDetection(req.auth.userId, req.params.id);
  if (!data) throw new HttpError(404, 'Detection not found');
  res.json({ success: true, data });
}));

module.exports = router;
