const { Prisma } = require('@prisma/client');
const { canonicalEvidence } = require('./correlationRule.service');

const MAX_ATTEMPTS = 5;
const BACKOFF_BASE = 500;
const BACKOFF_MAX = 30000;
const fence = ({ id, leaseToken }) => Prisma.sql`
  id = ${id}::uuid AND status = 'PROCESSING' AND "leaseToken" = ${leaseToken}::uuid
  AND "leaseExpiresAt" > clock_timestamp()
`;

const claim = (db, limit, leaseMs) => db.$queryRaw`
  WITH ready AS (
    SELECT id FROM "CorrelationJob" WHERE status IN ('PENDING', 'RETRY')
      AND "availableAt" <= statement_timestamp() AND attempts < ${MAX_ATTEMPTS}
    ORDER BY "availableAt", id LIMIT ${limit} FOR UPDATE SKIP LOCKED
  )
  UPDATE "CorrelationJob" j SET status = 'PROCESSING', attempts = attempts + 1, failure = NULL,
    "leaseToken" = gen_random_uuid(), "leaseExpiresAt" = clock_timestamp() + ${leaseMs} * interval '1 millisecond'
  FROM ready WHERE j.id = ready.id RETURNING j.*
`;

const recoverExpired = (db, limit) => db.$queryRaw`
  WITH expired AS (
    SELECT id FROM "CorrelationJob" WHERE status = 'PROCESSING' AND "leaseExpiresAt" <= statement_timestamp()
    ORDER BY "leaseExpiresAt", id LIMIT ${limit} FOR UPDATE SKIP LOCKED
  )
  UPDATE "CorrelationJob" j
  SET status = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'FAILED' ELSE 'RETRY' END::"DetectionJobStatus",
    failure = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'RETRIES_EXHAUSTED' ELSE 'LEASE_EXPIRED' END::"CorrelationFailure",
    "finishedAt" = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN clock_timestamp() END,
    "leaseToken" = NULL, "leaseExpiresAt" = NULL,
    "availableAt" = clock_timestamp() + LEAST(${BACKOFF_MAX}, ${BACKOFF_BASE} * power(2, attempts - 1))
      * (0.5 + random() / 2) * interval '1 millisecond'
  FROM expired WHERE j.id = expired.id RETURNING j.status
`;

const retryDelay = (attempts) => Math.floor(Math.min(BACKOFF_MAX, BACKOFF_BASE * 2 ** Math.max(0, attempts - 1))
  * (0.5 + Math.random() / 2));

const fail = async (db, job, reason, permanent = false) => {
  const delay = permanent ? 0 : retryDelay(job.attempts);
  const [row] = await db.$queryRaw`
    UPDATE "CorrelationJob"
    SET status = CASE WHEN ${permanent} OR attempts >= ${MAX_ATTEMPTS} THEN 'FAILED' ELSE 'RETRY' END::"DetectionJobStatus",
      failure = CASE WHEN NOT ${permanent} AND attempts >= ${MAX_ATTEMPTS} THEN 'RETRIES_EXHAUSTED'
        ELSE ${reason} END::"CorrelationFailure",
      "finishedAt" = CASE WHEN ${permanent} OR attempts >= ${MAX_ATTEMPTS} THEN clock_timestamp() END,
      "leaseToken" = NULL, "leaseExpiresAt" = NULL,
      "availableAt" = clock_timestamp() + ${delay} * interval '1 millisecond'
    WHERE ${fence(job)} RETURNING status, failure
  `;
  return row ?? { status: 'STALE' };
};

class ExpiredFinalization extends Error {}

const complete = async (db, job, plan) => {
  try {
    const result = await db.$transaction(async (tx) => {
      const [pinned] = await tx.$queryRaw`
        SELECT "anchorEventId", "ownerId", "endpointId", "ruleVersionId", "leaseExpiresAt"
        FROM "CorrelationJob" WHERE ${fence(job)} FOR UPDATE
      `;
      if (!pinned) return 'STALE';
      const { anchorEventId, leaseExpiresAt, ...scope } = pinned;
      if (plan.rule?.id !== scope.ruleVersionId || plan.endpointId !== scope.endpointId) {
        throw new Error('Correlation result provenance mismatch');
      }
      const matches = plan.evidence.filter(({ outcome }) => outcome === 'MATCH');
      if (matches.length !== plan.matches || matches.length > 64 || matches.some(({ anchorId }) => anchorId !== anchorEventId)) {
        throw new Error('Invalid correlation match evidence');
      }
      const { count: newFindings } = matches.length ? await tx.correlationFinding.createMany({
        data: matches.map((evidence) => ({
          ...scope, ...canonicalEvidence(anchorEventId, evidence.eventId), jobId: job.id,
          relationship: plan.rule.relationship, evidence,
        })).sort((a, b) => a.firstEventId.localeCompare(b.firstEventId) || a.secondEventId.localeCompare(b.secondEventId)),
        skipDuplicates: true,
      }) : { count: 0 };
      const result = JSON.stringify({ outcome: plan.outcome, code: plan.code, examined: plan.examined,
        matches: plan.matches, newFindings, omitted: plan.omitted ?? 0, incomplete: Boolean(plan.incomplete) });
      const completed = await tx.$executeRaw`
        UPDATE "CorrelationJob" SET status = 'COMPLETED', "finishedAt" = clock_timestamp(),
          "leaseToken" = NULL, "leaseExpiresAt" = NULL, result = ${result}::jsonb WHERE ${fence(job)}
      `;
      const [{ live }] = await tx.$queryRaw`SELECT clock_timestamp() < ${leaseExpiresAt}::timestamptz AS live`;
      if (!completed || !live) throw new ExpiredFinalization();
      return { endpointId: scope.endpointId, newFindings };
    });
    if (result === 'STALE') return result;
    if (result.newFindings) {
      try { require('../websocket/publications').publish('correlation.changed', result.endpointId); }
      catch { require('../config/logger').warn('Correlation notification enqueue failed'); }
    }
    return 'COMPLETED';
  } catch (error) {
    if (error instanceof ExpiredFinalization) return 'STALE';
    throw error;
  }
};

const backlog = async (db) => {
  const [row] = await db.$queryRaw`
    SELECT (SELECT count(*)::int FROM (
      SELECT 1 FROM "CorrelationJob" WHERE status IN ('PENDING', 'RETRY') LIMIT 1000
    ) ready) AS pending, (SELECT count(*)::int FROM (
      SELECT 1 FROM "CorrelationJob" WHERE status = 'FAILED' LIMIT 1000
    ) failures) AS failed
  `;
  return { ...row, capped: row.pending === 1000 || row.failed === 1000 };
};

module.exports = { claim, recoverExpired, fail, complete, backlog };
