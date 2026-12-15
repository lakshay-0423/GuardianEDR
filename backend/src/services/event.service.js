const prisma = require('../config/prisma');
const { Prisma } = require('@prisma/client');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');

const { eventFields, projectEvent } = require('./eventProjection');

const listEventLogs = async (userId, {
  endpointId,
  eventType,
  limit,
  page,
}) => {
  const endpointFilter = getDashboardEndpointFilter(userId, endpointId ? { id: endpointId } : {});
  const where = {
    ...(eventType ? { eventType } : {}),
    endpoint: { is: endpointFilter },
  };
  const skip = (page - 1) * limit;

  const [total, events] = await prisma.$transaction([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      select: {
        endpoint: {
          select: {
            hostname: true,
            id: true,
          },
        },
        ...eventFields,
      },
      orderBy: [
        { occurredAt: 'desc' },
        { id: 'desc' },
      ],
      skip,
      take: limit,
    }),
  ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  return {
    events: events.map(projectEvent),
    pagination: {
      limit,
      page,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

module.exports = { listEventLogs };
