const HttpError = require('../utils/httpError');
const asyncHandler = require('../utils/asyncHandler');
const { verifyAgentToken } = require('../utils/agentTokens');
const { z } = require('zod');
const claims = z.object({
  type: z.literal('agent'), exp: z.number().int(), iat: z.number().int(),
  sub: z.uuid(), agentId: z.uuid(), deviceUuid: z.uuid(), sid: z.uuid(),
});

const authenticateAgent = asyncHandler(async (req, res, next) => {
  const authorization = req.get('authorization');

  if (!authorization?.startsWith('Bearer ')) {
    throw new HttpError(401, 'Agent token is required');
  }

  const token = authorization.slice('Bearer '.length).trim();

  if (!token) {
    throw new HttpError(401, 'Agent token is required');
  }

  try {
    const payload = claims.parse(verifyAgentToken(token));
    if (payload.iat > Date.now() / 1000 + 5 || payload.iat >= payload.exp) throw new Error('Invalid agent claims');

    req.agent = {
      agentId: payload.agentId,
      deviceUuid: payload.deviceUuid,
      endpointId: payload.sub,
      sessionId: payload.sid,
      expiresAt: payload.exp * 1000,
    };
    return next();
  } catch {
    throw new HttpError(401, 'Invalid or expired agent token');
  }
});

module.exports = authenticateAgent;
