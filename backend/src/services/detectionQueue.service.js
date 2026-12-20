const { publish } = require('../websocket/publications');
const logger = require('../config/logger');
const { Prisma } = require('@prisma/client');
const { materializeAlerts, notifyAlerts } = require('./alert.service');

const fence = ({ id, leaseToken }) => Prisma.sql`
  id = ${id}::uuid AND status = 'PROCESSING' AND "leaseToken" = ${leaseToken}::uuid
  AND "leaseExpiresAt" > clock_timestamp()
`;

const claim = (db, limit, leaseMs) => db.$queryRaw`
  WITH ready AS (
    SELECT id FROM "DetectionJob"
    WHERE status IN ('PENDING', 'RETRY') AND mode = 'AUTOMATIC'
      AND "availableAt" <= statement_timestamp() AND attempts < "maxAttempts"
    ORDER BY "availableAt", id LIMIT ${limit} FOR UPDATE SKIP LOCKED
  )
  UPDATE "DetectionJob" AS job
  SET status = 'PROCESSING', attempts = attempts + 1, failure = NULL,
      "leaseToken" = gen_random_uuid(),
      "leaseExpiresAt" = clock_timestamp() + ${leaseMs} * interval '1 millisecond',
      "updatedAt" = clock_timestamp()
  FROM ready WHERE job.id = ready.id RETURNING job.*
`;

const recoverExpired = (db, limit, delayMs) => db.$queryRaw`
  WITH expired AS (
    SELECT id FROM "DetectionJob"
    WHERE status = 'PROCESSING' AND mode = 'AUTOMATIC' AND "leaseExpiresAt" <= statement_timestamp()
    ORDER BY "leaseExpiresAt", id LIMIT ${limit} FOR UPDATE SKIP LOCKED
  )
  UPDATE "DetectionJob" AS job
  SET status = CASE WHEN attempts >= "maxAttempts" THEN 'FAILED' ELSE 'RETRY' END::"DetectionJobStatus",
      failure = 'LEASE_EXPIRED', "leaseToken" = NULL, "leaseExpiresAt" = NULL,
      "completedAt" = CASE WHEN attempts >= "maxAttempts" THEN clock_timestamp() END,
      "availableAt" = clock_timestamp() + ${delayMs} * interval '1 millisecond',
      "updatedAt" = clock_timestamp()
  FROM expired WHERE job.id = expired.id RETURNING job.status
`;

const fail = (db, job, failure, permanent, delayMs) => db.$transaction(async (tx) => {
  const [locked] = await tx.$queryRaw`SELECT id FROM "DetectionJob" WHERE ${fence(job)} FOR UPDATE`;
  if (!locked) return 'STALE';
  const [row] = await tx.$queryRaw`
    UPDATE "DetectionJob"
    SET status = CASE WHEN ${permanent} OR attempts >= "maxAttempts" THEN 'FAILED' ELSE 'RETRY' END::"DetectionJobStatus",
        failure = ${failure}::"DetectionFailure", "leaseToken" = NULL, "leaseExpiresAt" = NULL,
        "completedAt" = CASE WHEN ${permanent} OR attempts >= "maxAttempts" THEN clock_timestamp() END,
        "availableAt" = clock_timestamp() + ${delayMs} * interval '1 millisecond',
        "updatedAt" = clock_timestamp()
    WHERE ${fence(job)} RETURNING status
  `;
  return row?.status ?? 'STALE';
});

class ExpiredFinalization extends Error {}

const complete = async (db, job, plan) => {
  try {
    const committed = await db.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw`
        SELECT "eventId", "endpointId", "policyRevisionId" FROM "DetectionJob" WHERE ${fence(job)} FOR UPDATE
      `;
      if (!locked) return null;
      let created = [];
      let newMatches = 0;
      if (plan.matches.length) {
        const inserted = await tx.detection.createMany({ data: plan.matches.map((match) => ({
          ...match, ...locked,
        })), skipDuplicates: true });
        newMatches = inserted.count;
        created = await materializeAlerts(tx, locked, plan.matches);
      }
      const count = await tx.$executeRaw`
        UPDATE "DetectionJob"
        SET status = 'COMPLETED', "leaseToken" = NULL, "leaseExpiresAt" = NULL,
            "matchCount" = ${plan.matches.length}, "nonmatchCount" = ${plan.nonmatches},
            "indeterminateCount" = ${plan.indeterminate},
            "completedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
        WHERE ${fence(job)}
      `;
      if (!count) throw new ExpiredFinalization();
      return { alerts: created, endpointId: locked.endpointId, newMatches };
    });
    if (!committed) return 'STALE';
    notifyAlerts(committed.alerts);
    if (committed.newMatches) {
      try { publish('detection.changed', committed.endpointId); }
      catch { logger.warn('Detection notification enqueue failed'); }
    }
    return 'COMPLETED';
  } catch (error) {
    if (error instanceof ExpiredFinalization) return 'STALE';
    throw error;
  }
};

const backlog = async (db) => {
  const [sample] = await db.$queryRaw`
    SELECT count(*)::int AS pending, COALESCE(
      GREATEST(0, extract(epoch FROM statement_timestamp() - min("createdAt"))), 0)::float8 AS "oldestSeconds"
    FROM (
      SELECT "createdAt" FROM "DetectionJob" WHERE status IN ('PENDING', 'RETRY') AND mode = 'AUTOMATIC'
      ORDER BY "createdAt", id LIMIT 1000
    ) AS pending
  `;
  return { ...sample, capped: sample.pending === 1000 };
};

module.exports = { claim, recoverExpired, fail, complete, backlog };
