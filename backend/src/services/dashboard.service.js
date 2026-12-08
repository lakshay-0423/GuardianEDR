const prisma = require('../config/prisma');
const { Prisma } = require('@prisma/client');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');

const getSummary = async (userId) => {
  const endpointFilter = getDashboardEndpointFilter(userId);

  const [totalEndpoints, onlineEndpoints, offlineEndpoints, totalAlerts] = await prisma.$transaction([
    prisma.endpoint.count({ where: endpointFilter }),
    prisma.endpoint.count({
      where: getDashboardEndpointFilter(userId, { status: 'ONLINE' }),
    }),
    prisma.endpoint.count({
      where: getDashboardEndpointFilter(userId, { status: 'OFFLINE' }),
    }),
    prisma.alert.count({
      where: { endpoint: { is: endpointFilter } },
    }),
  ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  return {
    totalEndpoints,
    onlineEndpoints,
    offlineEndpoints,
    totalAlerts,
  };
};

module.exports = { getSummary };
