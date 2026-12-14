const prisma = require('../config/prisma');
const { Prisma } = require('@prisma/client');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');

const getSummary = async (userId) => {
  const endpointFilter = getDashboardEndpointFilter(userId);

  const [connectivity, isolatedEndpoints, totalAlerts] = await prisma.$transaction([
    prisma.endpoint.groupBy({
      by: ['connectivity'],
      where: endpointFilter,
      _count: true,
    }),
    prisma.endpoint.count({
      where: getDashboardEndpointFilter(userId, { containment: 'ISOLATED' }),
    }),
    prisma.alert.count({
      where: { endpoint: { is: endpointFilter } },
    }),
  ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  const counts = Object.fromEntries(connectivity.map((row) => [row.connectivity, row._count]));
  return {
    totalEndpoints: connectivity.reduce((sum, row) => sum + row._count, 0),
    onlineEndpoints: counts.ONLINE ?? 0,
    offlineEndpoints: counts.OFFLINE ?? 0,
    unknownEndpoints: counts.UNKNOWN ?? 0,
    isolatedEndpoints,
    totalAlerts,
  };
};

module.exports = { getSummary };
