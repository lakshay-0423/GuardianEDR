const { randomUUID } = require('node:crypto');
const { Prisma } = require('@prisma/client');
const prisma = require('../config/prisma');
const env = require('../config/env');
const logger = require('../config/logger');
const agentTokens = require('../utils/agentTokens');
const { digestEnrollmentToken, generateEnrollmentToken } = require('../utils/enrollmentTokens');
const HttpError = require('../utils/httpError');
const { requireDashboardUserId } = require('../utils/dashboardIdentity');

const ACTIVE_LIMIT = 10;
const LIST_LIMIT = 100;
const publicFields = {
  id: true,
  label: true,
  createdAt: true,
  expiresAt: true,
  consumedAt: true,
  revokedAt: true,
  endpointId: true,
};

const getDatabaseTime = async (database) => {
  const [{ now }] = await database.$queryRaw`SELECT clock_timestamp() AS "now"`;
  return now;
};

const describeToken = (record, now) => {
  let status = 'active';
  if (record.consumedAt) status = 'consumed';
  else if (record.revokedAt) status = 'revoked';
  else if (record.expiresAt <= now) status = 'expired';
  return { ...record, status };
};

const inTransaction = async (operation) => {
  try {
    return await prisma.$transaction(operation, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  } catch (error) {
    if (
      ['P2028', 'P2034'].includes(error.code)
      || (error.code === 'P2010' && ['40001', '40P01'].includes(error.meta?.code))
    ) {
      throw new HttpError(503, 'Enrollment service is busy');
    }
    throw error;
  }
};

const createToken = async (userId, { expiresInMinutes, label }) => {
  const ownerId = requireDashboardUserId(userId);
  const token = generateEnrollmentToken();
  const record = await inTransaction(async (transaction) => {
    // Serialize token creation for this owner. Enrollment and revocation can only reduce the count.
    const [owner] = await transaction.$queryRaw`
      SELECT "id" FROM "User" WHERE "id" = ${ownerId}::uuid FOR NO KEY UPDATE
    `;
    if (!owner) throw new HttpError(401, 'Dashboard user is unavailable');

    const now = await getDatabaseTime(transaction);
    const count = await transaction.enrollmentToken.count({
      where: { ownerId, expiresAt: { gt: now }, consumedAt: null, revokedAt: null },
    });
    if (count >= ACTIVE_LIMIT) throw new HttpError(429, 'Active enrollment token limit reached');

    return transaction.enrollmentToken.create({
      data: {
        ownerId,
        label,
        tokenHash: digestEnrollmentToken(token),
        createdAt: now,
        expiresAt: new Date(now.getTime() + expiresInMinutes * 60_000),
      },
      select: publicFields,
    });
  });
  return { ...describeToken(record, record.createdAt), token };
};

const listTokens = async (ownerId) => {
  const records = await prisma.enrollmentToken.findMany({
    where: { ownerId: requireDashboardUserId(ownerId) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: LIST_LIMIT,
    select: publicFields,
  });
  const now = await getDatabaseTime(prisma);
  return records.map((record) => describeToken(record, now));
};

const revokeToken = (ownerId, id) => inTransaction(async (transaction) => {
  const [record] = await transaction.$queryRaw`
    SELECT "id", "label", "createdAt", "expiresAt", "consumedAt", "revokedAt", "endpointId"
    FROM "EnrollmentToken"
    WHERE "id" = ${id}::uuid AND "ownerId" = ${requireDashboardUserId(ownerId)}::uuid
    FOR UPDATE
  `;
  if (!record) throw new HttpError(404, 'Enrollment token not found');

  const now = await getDatabaseTime(transaction);
  const token = describeToken(record, now);
  if (token.status === 'consumed') throw new HttpError(409, 'Enrollment token has already been consumed');
  if (token.status !== 'active') return token;

  const revoked = await transaction.enrollmentToken.update({
    where: { id },
    data: { revokedAt: now },
    select: publicFields,
  });
  return describeToken(revoked, now);
});

const rejectEnrollment = () => new HttpError(401, 'Enrollment authorization rejected');

const registerEndpoint = async (token, { agentVersion, architecture, deviceUuid, hostname, operatingSystem, username }) => {
  const digest = digestEnrollmentToken(token);
  try {
    return await inTransaction(async (transaction) => {
      const [authorization] = await transaction.$queryRaw`
        SELECT "id", "ownerId" FROM "EnrollmentToken"
        WHERE "tokenHash" = ${digest} AND "consumedAt" IS NULL AND "revokedAt" IS NULL
          AND "expiresAt" > clock_timestamp()
        FOR UPDATE
      `;
      if (!authorization) throw rejectEnrollment();

      // Create only. Existing device identities can never receive replacement credentials here.
      const endpoint = await transaction.endpoint.create({
        data: {
          agentId: randomUUID(),
          ownerId: authorization.ownerId,
          agentVersion,
          architecture,
          deviceUuid,
          hostname,
          osName: operatingSystem,
          status: 'ONLINE',
          lastSeenAt: new Date(),
          username,
        },
        select: { id: true, agentId: true, deviceUuid: true },
      });
      const agentToken = agentTokens.signAgentToken({
        agentId: endpoint.agentId,
        deviceUuid: endpoint.deviceUuid,
        endpointId: endpoint.id,
      });

      // Recheck the database clock after any lock waits and before committing.
      const consumed = await transaction.$executeRaw`
        WITH claim_time AS (SELECT clock_timestamp() AS at)
        UPDATE "EnrollmentToken"
        SET "consumedAt" = claim_time.at, "endpointId" = ${endpoint.id}::uuid
        FROM claim_time
        WHERE "id" = ${authorization.id}::uuid AND "consumedAt" IS NULL AND "revokedAt" IS NULL
          AND "expiresAt" > claim_time.at
      `;
      if (consumed !== 1) throw rejectEnrollment();

      return {
        endpointId: endpoint.id,
        agentId: endpoint.agentId,
        agentToken,
        heartbeatInterval: env.AGENT_HEARTBEAT_INTERVAL_SECONDS,
      };
    });
  } catch (error) {
    if (error.code === 'P2002') {
      logger.warn('Endpoint enrollment encountered an identity conflict');
      throw rejectEnrollment();
    }
    throw error;
  }
};

module.exports = { createToken, listTokens, registerEndpoint, revokeToken };
