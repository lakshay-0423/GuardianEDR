const { requireDashboardUserId } = require('../utils/dashboardIdentity');

const getDashboardEndpointFilter = (userId, filters = {}) => ({
  AND: [{ ownerId: requireDashboardUserId(userId) }, filters],
});

module.exports = { getDashboardEndpointFilter };
