const express = require('express');

const endpointController = require('../controllers/endpoint.controller');
const authenticate = require('../middleware/authenticate');
const { validateParams, validateQuery } = require('../middleware/validate');
const { endpointEventsQuerySchema, endpointIdSchema } = require('../validations/endpoint.validation');
const { secureEnrollmentRequest } = require('../middleware/enrollmentSecurity');
const credentials = require('../controllers/agentCredentials.controller');
const timeline = require('../controllers/investigationTimeline.controller');

const router = express.Router();

router.use(authenticate);
router.post('/:id/credentials/revoke', secureEnrollmentRequest, validateParams(endpointIdSchema), credentials.revoke);
router.post('/:id/credentials/recovery', secureEnrollmentRequest, validateParams(endpointIdSchema), credentials.authorizeRecovery);
router.post('/:id/credentials/recovery/revoke', secureEnrollmentRequest, validateParams(endpointIdSchema), credentials.cancelRecovery);
router.get('/', endpointController.listEndpoints);
router.get('/:id/events', validateParams(endpointIdSchema), validateQuery(endpointEventsQuerySchema), endpointController.listEndpointEvents);
router.get('/:id/timeline', validateParams(endpointIdSchema), ...timeline('endpoint'));
router.get('/:id', validateParams(endpointIdSchema), endpointController.getEndpointById);

module.exports = router;
