const express = require('express');
const authenticate = require('../middleware/authenticate');
const controller = require('../controllers/enrollment.controller');
const validateBody = require('../middleware/validate');
const { validateParams } = validateBody;
const { createEnrollmentTokenSchema, enrollmentTokenIdSchema } = require('../validations/enrollment.validation');

const router = express.Router();
router.use(authenticate);
router.get('/', controller.list);
router.post('/', validateBody(createEnrollmentTokenSchema), controller.create);
router.post('/:id/revoke', validateParams(enrollmentTokenIdSchema), controller.revoke);

module.exports = router;
