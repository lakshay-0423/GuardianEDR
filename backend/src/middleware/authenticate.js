const HttpError = require('../utils/httpError');
const asyncHandler = require('../utils/asyncHandler');
const { verifyAccessToken } = require('../utils/authTokens');
const { requireDashboardUserId } = require('../utils/dashboardIdentity');

const authenticate = asyncHandler(async (req, res, next) => {
  const [, token] = req.get('authorization')?.match(/^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i) ?? [];

  if (!token) {
    throw new HttpError(401, 'Authentication token is required');
  }

  try {
    const payload = verifyAccessToken(token);

    if (payload.type !== 'access' || !Number.isInteger(payload.exp)) {
      throw new Error('Invalid access token payload');
    }

    req.auth = { userId: requireDashboardUserId(payload.sub) };
    return next();
  } catch {
    throw new HttpError(401, 'Invalid or expired access token');
  }
});

module.exports = authenticate;
