const express = require('express');

const agentController = require('../controllers/agent.controller');
const authenticateAgent = require('../middleware/authenticateAgent');
const { requireEnrollmentToken } = require('../middleware/enrollmentSecurity');
const validateBody = require('../middleware/validate');
const {
  agentHeartbeatSchema,
  agentProcessEventSchema,
  agentRegisterSchema,
} = require('../validations/agent.validation');

const router = express.Router();

router.post('/register', requireEnrollmentToken, validateBody(agentRegisterSchema), agentController.register);
router.post('/heartbeat', authenticateAgent, validateBody(agentHeartbeatSchema), agentController.heartbeat);
router.post('/events', authenticateAgent, validateBody(agentProcessEventSchema), agentController.ingestEvent);

module.exports = router;
