const jwt = require('jsonwebtoken');
const { randomUUID } = require('node:crypto');

const env = require('../config/env');
const HttpError = require('./httpError');

const getAgentSecret = () => {
  if (!env.AGENT_JWT_SECRET) {
    throw new HttpError(500, 'Agent JWT secret is not configured');
  }

  return env.AGENT_JWT_SECRET;
};

const signAgentToken = ({ agentId, deviceUuid, endpointId, sessionId, expiresIn = env.AGENT_ACCESS_SECONDS }) => jwt.sign(
  {
    type: 'agent',
    agentId,
    deviceUuid,
    sid: sessionId,
  },
  getAgentSecret(),
  {
    audience: 'guardian-edr-agent',
    expiresIn,
    issuer: 'guardian-edr',
    jwtid: randomUUID(),
    subject: endpointId,
  },
);

const verifyAgentToken = (token) => jwt.verify(token, getAgentSecret(), {
  algorithms: ['HS256'],
  audience: 'guardian-edr-agent',
  issuer: 'guardian-edr',
});

module.exports = {
  signAgentToken,
  verifyAgentToken,
};
