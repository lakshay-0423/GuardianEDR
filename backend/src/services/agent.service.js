const prisma = require('../config/prisma');
const HttpError = require('../utils/httpError');

const recordHeartbeat = async ({ agentId, deviceUuid, endpointId }, {
  cpuUsage,
  memoryUsage,
  timestamp,
}) => {
  const endpoint = await prisma.endpoint.findFirst({
    where: {
      id: endpointId,
      agentId,
      deviceUuid,
      ownerId: { not: null },
    },
    select: {
      id: true,
    },
  });

  if (!endpoint) {
    throw new HttpError(401, 'Agent is not registered');
  }

  const updatedEndpoint = await prisma.endpoint.update({
    where: { id: endpoint.id },
    data: {
      cpuUsage,
      lastSeenAt: timestamp,
      memoryUsage,
      status: 'ONLINE',
    },
    select: {
      agentId: true,
      cpuUsage: true,
      id: true,
      lastSeenAt: true,
      memoryUsage: true,
      status: true,
    },
  });

  return updatedEndpoint;
};

const ingestEvent = async ({ agentId, deviceUuid, endpointId }, {
  eventType,
  payload,
  timestamp,
}) => {
  const endpoint = await prisma.endpoint.findFirst({
    where: {
      id: endpointId,
      agentId,
      deviceUuid,
      ownerId: { not: null },
    },
    select: { id: true },
  });

  if (!endpoint) {
    throw new HttpError(401, 'Agent is not registered');
  }

  return prisma.event.create({
    data: {
      endpointId: endpoint.id,
      eventType,
      occurredAt: timestamp,
      payload,
    },
    select: {
      endpointId: true,
      eventType: true,
      id: true,
      occurredAt: true,
      payload: true,
    },
  });
};

module.exports = {
  ingestEvent,
  recordHeartbeat,
};
