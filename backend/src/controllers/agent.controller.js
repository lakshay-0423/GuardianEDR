const agentService = require('../services/agent.service');
const enrollmentService = require('../services/enrollment.service');
const telemetryService = require('../services/telemetry.service');
const logger = require('../config/logger');
const asyncHandler = require('../utils/asyncHandler');
const { publish } = require('../websocket/publications');

const register = asyncHandler(async (req, res) => {
  const registration = await enrollmentService.registerEndpoint(req.enrollmentToken, req.body);
  const { endpointId } = registration;
  logger.info('Endpoint enrolled', { endpointId });
  publish('endpoint.registered', endpointId);

  res.status(201).json({
    success: true,
    message: 'Endpoint registered successfully',
    data: registration,
  });
});

const heartbeat = asyncHandler(async (req, res) => {
  const { endpoint, publishUpdate, streamCurrent } = await agentService.recordHeartbeat(req.agent, req.body);
  if (publishUpdate) publish('heartbeat.update', endpoint.id);

  res.status(200).json({
    success: true,
    message: 'Heartbeat received successfully',
    data: { endpoint, streamCurrent },
  });
});

const openHeartbeatStream = asyncHandler(async (req, res) => {
  const data = await agentService.openHeartbeatStream(req.agent);
  res.status(201).json({ success: true, data });
});

const ingestEvent = asyncHandler(async (req, res) => {
  const result = await telemetryService.ingestEvent(req.agent, req.body);

  res.status(result.duplicate ? 200 : 201).json({
    success: true,
    message: 'Agent event received successfully',
    data: result,
  });
});

module.exports = {
  heartbeat,
  ingestEvent,
  openHeartbeatStream,
  register,
};
