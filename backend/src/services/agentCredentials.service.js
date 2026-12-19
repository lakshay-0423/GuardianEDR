const prisma = require('../config/prisma');
const env = require('../config/env');
const tokens = require('../utils/agentTokens');
const { generateEnrollmentToken, digestEnrollmentToken } = require('../utils/enrollmentTokens');
const HttpError = require('../utils/httpError');

const denied = () => new HttpError(401, 'Agent credential rejected');
const secret = () => generateEnrollmentToken();
const digest = (domain, value) => digestEnrollmentToken(`${domain}:${value}`);

const lockEndpoint = async (tx, id) => {
  const [endpoint] = await tx.$queryRaw`
    SELECT "id", "agentId", "deviceUuid", "ownerId" FROM "Endpoint"
    WHERE "id" = ${id}::uuid AND "ownerId" IS NOT NULL FOR UPDATE
  `;
  return endpoint;
};

const issue = async (tx, endpoint, session) => {
  const renewableCredential = secret();
  const expiresIn = Math.min(env.AGENT_ACCESS_SECONDS, Math.floor((session.expiresAt.getTime() - Date.now()) / 1000));
  if (expiresIn < 1) throw denied();
  const agentToken = tokens.signAgentToken({
    endpointId: endpoint.id, agentId: endpoint.agentId, deviceUuid: endpoint.deviceUuid, sessionId: session.id, expiresIn,
  });
  await tx.agentRenewal.create({ data: { digest: digest('renewal', renewableCredential), sessionId: session.id } });
  return {
    endpointId: endpoint.id, agentId: endpoint.agentId, credentialSessionId: session.id, agentToken,
    accessExpiresAt: new Date(tokens.verifyAgentToken(agentToken).exp * 1000),
    renewableCredential, renewableExpiresAt: session.expiresAt,
    storageVersion: 1,
    heartbeatInterval: env.AGENT_HEARTBEAT_INTERVAL_SECONDS,
  };
};

const createSession = async (tx, endpoint) => {
  const session = await tx.agentSession.create({
    data: { endpointId: endpoint.id, ownerId: endpoint.ownerId, expiresAt: new Date(Date.now() + env.AGENT_RENEWAL_DAYS * 86400000) },
  });
  return issue(tx, endpoint, session);
};

const refresh = async ({ renewableCredential, endpointId, agentId }) => {
  const key = digest('renewal', renewableCredential);
  const result = await prisma.$transaction(async (tx) => {
    const endpoint = await lockEndpoint(tx, endpointId);
    if (endpoint?.agentId !== agentId) throw denied();
    const renewal = await tx.agentRenewal.findUnique({ where: { digest: key }, include: { session: true } });
    if (!renewal || renewal.session.endpointId !== endpointId || renewal.session.ownerId !== endpoint.ownerId || renewal.session.revokedAt
      || renewal.session.expiresAt <= new Date()) throw denied();
    if (renewal.consumedAt) {
      await tx.agentSession.update({ where: { id: renewal.sessionId }, data: { revokedAt: new Date() } });
      return null;
    }
    await tx.agentRenewal.update({ where: { digest: key }, data: { consumedAt: new Date() } });
    return issue(tx, endpoint, renewal.session);
  });
  if (!result) throw denied();
  return result;
};

const revokeSessions = (tx, endpointId) => tx.agentSession.updateMany({
  where: { endpointId, revokedAt: null }, data: { revokedAt: new Date() },
});
const revokeRecoveries = (tx, endpointId) => tx.agentRecovery.updateMany({
  where: { endpointId, consumedAt: null, revokedAt: null }, data: { revokedAt: new Date() },
});

const ownedOperation = (ownerId, endpointId, action) => prisma.$transaction(async (tx) => {
  const endpoint = await lockEndpoint(tx, endpointId);
  if (!endpoint || endpoint.ownerId !== ownerId) throw new HttpError(404, 'Endpoint not found');
  return action(tx);
});
const revoke = (ownerId, endpointId) => ownedOperation(ownerId, endpointId, async (tx) => {
  await revokeSessions(tx, endpointId);
  await revokeRecoveries(tx, endpointId);
});
const authorizeRecovery = (ownerId, endpointId) => ownedOperation(ownerId, endpointId, async (tx) => {
  await revokeRecoveries(tx, endpointId);
  const recoveryCredential = secret();
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  await tx.agentRecovery.create({ data: { endpointId, ownerId, expiresAt, digest: digest('recovery', recoveryCredential) } });
  return { recoveryCredential, expiresAt };
});
const cancelRecovery = (ownerId, endpointId) => ownedOperation(ownerId, endpointId, (tx) => revokeRecoveries(tx, endpointId));

const recover = ({ endpointId, deviceUuid, recoveryCredential }) => prisma.$transaction(async (tx) => {
  const endpoint = await lockEndpoint(tx, endpointId);
  if (endpoint?.deviceUuid !== deviceUuid.toLowerCase()) throw denied();
  const key = digest('recovery', recoveryCredential);
  const claim = await tx.agentRecovery.updateMany({
    where: { digest: key, endpointId, ownerId: endpoint.ownerId, revokedAt: null, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  });
  if (claim.count !== 1) throw denied();
  await revokeSessions(tx, endpointId);
  return createSession(tx, endpoint);
});

const authorizedOperation = (identity, action) => prisma.$transaction(async (tx) => {
  const endpoint = await lockEndpoint(tx, identity.endpointId);
  if (!endpoint || endpoint.agentId !== identity.agentId || endpoint.deviceUuid !== identity.deviceUuid
    || identity.expiresAt <= Date.now()) throw denied();
  const session = await tx.agentSession.findFirst({
    where: { id: identity.sessionId, endpointId: endpoint.id, ownerId: endpoint.ownerId, revokedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  if (!session) throw denied();
  return action(tx, endpoint.id, endpoint.ownerId);
});

module.exports = { authorizeRecovery, authorizedOperation, cancelRecovery, createSession, recover, refresh, revoke };
