const { z } = require('zod');
const HttpError = require('./httpError');

const dashboardUserId = z.uuid();

const requireDashboardUserId = (userId) => {
  if (!dashboardUserId.safeParse(userId).success) {
    throw new HttpError(401, 'Invalid or expired access token');
  }
  return userId;
};

module.exports = { requireDashboardUserId };
