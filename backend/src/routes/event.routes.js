const express = require('express');

const eventController = require('../controllers/event.controller');
const authenticate = require('../middleware/authenticate');
const { validateParams, validateQuery } = require('../middleware/validate');
const { eventLogQuerySchema } = require('../validations/event.validation');

const { idParams } = require('../validations/investigation.validation');
const { getOwnedEvent } = require('../services/event.service');
const asyncHandler = require('../utils/asyncHandler');
const HttpError = require('../utils/httpError');

const router = express.Router();

router.use(authenticate);
router.get('/', validateQuery(eventLogQuerySchema), eventController.listEventLogs);

router.get('/:id', validateParams(idParams), asyncHandler(async (req, res) => {
  const data = await getOwnedEvent(req.auth.userId, req.params.id);
  if (!data) throw new HttpError(404, 'Event not found');
  res.json({ success: true, data });
}));

module.exports = router;
