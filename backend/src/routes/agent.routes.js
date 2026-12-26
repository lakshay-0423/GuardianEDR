const express = require('express');

const agentController = require('../controllers/agent.controller');
const authenticateAgent = require('../middleware/authenticateAgent');
const { requireEnrollmentToken } = require('../middleware/enrollmentSecurity');
const validateBody = require('../middleware/validate');
const { z } = require('zod');
const { enrollmentTokenSchema } = require('../validations/enrollment.validation');
const credentials = require('../controllers/agentCredentials.controller');
const { MAX_TELEMETRY_BATCH_EVENTS, agentTelemetrySchema } = require('../validations/telemetry.validation');
const {
  agentHeartbeatSchema,
  agentRegisterSchema,
} = require('../validations/agent.validation');

const router = express.Router();
const { deliver } = require('../services/responseDelivery.service');
router.post('/response', authenticateAgent, validateBody(z.strictObject({
  proof: z.string().min(80).max(1536), ack: z.union([z.literal(''), z.string().regex(/^[0-9a-f]{64}$/)]),
})), require('../utils/asyncHandler')(async (req, res) => {
  res.json(await deliver(req.agent, req.get('authorization').slice(7).trim(), req.body.proof, req.body.ack));
}));

router.post('/register', requireEnrollmentToken, validateBody(agentRegisterSchema), agentController.register);
router.post('/heartbeat', authenticateAgent, validateBody(agentHeartbeatSchema), agentController.heartbeat);
router.post('/heartbeat/stream', authenticateAgent, validateBody(z.object({}).strict()), agentController.openHeartbeatStream);
router.post('/events', authenticateAgent, validateBody(agentTelemetrySchema), agentController.ingestEvent);
router.post('/events/batch', authenticateAgent, validateBody(z.object({
  events: z.array(z.unknown()).min(1).max(MAX_TELEMETRY_BATCH_EVENTS),
}).strict()), agentController.ingestBatch);
router.post('/credentials/refresh', validateBody(z.object({
  endpointId: z.uuid(), agentId: z.uuid(), renewableCredential: enrollmentTokenSchema,
}).strict()), credentials.refresh);
router.post('/credentials/recover', validateBody(z.object({
  endpointId: z.uuid(), deviceUuid: z.uuid(), recoveryCredential: enrollmentTokenSchema,
}).strict()), credentials.recover);

module.exports = router;
