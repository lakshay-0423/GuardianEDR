const HttpError = require('../utils/httpError');
const asyncHandler = require('../utils/asyncHandler');
const { verifyAccessToken } = require('../utils/authTokens');
const { requireDashboardUserId } = require('../utils/dashboardIdentity');
const { requireActiveSession } = require('../services/dashboardSession.service');

const authenticate = asyncHandler(async (req, res, next) => {
  const [, token] = req.get('authorization')?.match(/^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i) ?? [];

  if (!token) {
    throw new HttpError(401, 'Authentication token is required');
  }

  let identity;
  try {
    const payload = verifyAccessToken(token);

    if (payload.type !== 'access' || !Number.isInteger(payload.exp)) {
      throw new Error('Invalid access token payload');
    }

    identity = {
      userId: requireDashboardUserId(payload.sub),
      sessionId: requireDashboardUserId(payload.sid),
      accessExpiresAt: payload.exp * 1000,
    };
  } catch {
    throw new HttpError(401, 'Invalid or expired access token');
  }
  const session = await requireActiveSession(identity.sessionId, identity.userId);
  req.auth = { ...identity, sessionExpiresAt: session.expiresAt.getTime() };
  return next();
});

module.exports = authenticate;
