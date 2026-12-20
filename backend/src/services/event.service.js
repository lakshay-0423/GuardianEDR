const prisma = require('../config/prisma');
const { Prisma } = require('@prisma/client');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');

const { eventFields, projectEvent } = require('./eventProjection');
const { processTypes } = require('../validations/telemetry.validation');

const listEventLogs = async (userId, {
  endpointId,
  category,
  eventType,
  protocol,
  observationKind,
  eventVersion,
  from,
  to,
  limit,
  page,
}) => {
  const endpointFilter = getDashboardEndpointFilter(userId, endpointId ? { id: endpointId } : {});
  const where = {
    ...(eventType ? { eventType } : {}),
    ...((from || to) && { occurredAt: { gte: from, lt: to } }),
    ...(category && category !== 'PROCESS' && { category }),
    ...(category === 'PROCESS' && {
      OR: [{ category: 'PROCESS' }, { category: null, eventType: { in: processTypes } }],
    }),
    AND: [
      ...(protocol ? [{ payload: { path: ['protocol'], equals: protocol } }] : []),
      ...(observationKind ? [{ payload: { path: ['observationKind'], equals: observationKind } }] : []),
      ...(eventVersion === undefined ? [] : [{ payload: { path: ['eventVersion'], equals: eventVersion } }]),
    ],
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

const getOwnedEvent = async (userId, id) => {
  const row = await prisma.event.findFirst({
    where: { id, endpoint: { is: getDashboardEndpointFilter(userId) } },
    select: { ...eventFields, endpoint: { select: { id: true, hostname: true } } },
  });
  return row ? projectEvent(row) : null;
};

module.exports = { listEventLogs, getOwnedEvent };
