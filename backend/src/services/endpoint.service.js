const prisma = require('../config/prisma');
const HttpError = require('../utils/httpError');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');

const endpointFields = {
  id: true,
  agentId: true,
  hostname: true,
  ipAddress: true,
  osName: true,
  status: true,
  lastSeenAt: true,
  createdAt: true,
  updatedAt: true,
};

const listEndpoints = (userId) => prisma.endpoint.findMany({
  where: getDashboardEndpointFilter(userId),
  select: endpointFields,
  orderBy: { updatedAt: 'desc' },
});

const getEndpointById = async (userId, endpointId) => {
  const endpoint = await prisma.endpoint.findFirst({
    where: getDashboardEndpointFilter(userId, { id: endpointId }),
    select: endpointFields,
  });

  if (!endpoint) {
    throw new HttpError(404, 'Endpoint not found');
  }

  return endpoint;
};

const listEndpointEvents = async (userId, endpointId, limit) => {
  const endpointFilter = getDashboardEndpointFilter(userId, { id: endpointId });
  const endpoint = await prisma.endpoint.findFirst({
    where: endpointFilter,
    select: {
      events: {
        where: { endpoint: { is: endpointFilter } },
        select: {
          createdAt: true,
          endpointId: true,
          eventType: true,
          id: true,
          occurredAt: true,
          payload: true,
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: limit,
      },
    },
  });

  if (!endpoint) {
    throw new HttpError(404, 'Endpoint not found');
  }

  return endpoint.events;
};

module.exports = {
  getEndpointById,
  listEndpointEvents,
  listEndpoints,
};
