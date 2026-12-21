const { Prisma } = require('@prisma/client');

const HORIZON_MS = 120000;
const FUTURE_SKEW_MS = 5000;

const findReconciliation = async (tx, { ownerId, endpointId, events, versions, now, limit }) => {
  const oldest = new Date(+now - HORIZON_MS);
  const latest = new Date(+now + FUTURE_SKEW_MS);
  const timely = events.filter(({ occurredAt }) => +occurredAt >= +oldest && +occurredAt <= +latest);
  if (!timely.length) return { rows: [], capped: false };
  const eventIds = Prisma.join(timely.map(({ id }) => Prisma.sql`${id}::uuid`));
  const versionIds = Prisma.join(versions.map(({ id }) => Prisma.sql`${id}::uuid`));
  const candidates = await tx.$queryRaw`
    SELECT DISTINCT ON (prior.id) prior.id, prior."anchorEventId", prior."ruleVersionId", late.id AS "triggerEventId"
    FROM "Event" late
    JOIN "CorrelationRuleVersion" r ON r.id IN (${versionIds})
      AND late.category = r."candidateCategory"::text AND late."eventType" = r."candidateType"::text
    CROSS JOIN LATERAL (
      SELECT j.id, j."anchorEventId", j."ruleVersionId"
      FROM "Event" a JOIN "CorrelationJob" j ON j."anchorEventId" = a.id AND j.generation = 0
        AND j."ruleVersionId" = r.id AND j."ownerId" = ${ownerId}::uuid AND j."endpointId" = ${endpointId}::uuid
      WHERE a."endpointId" = ${endpointId}::uuid AND a.category = r."anchorCategory"::text
        AND a."eventType" = r."anchorType"::text AND a.id <> late.id AND a."createdAt" >= ${oldest}
        AND a."occurredAt" BETWEEN GREATEST(${oldest}, late."occurredAt" - r."windowMs" * interval '1 millisecond')
          AND LEAST(${latest}, late."occurredAt" + r."windowMs" * interval '1 millisecond')
        AND NOT EXISTS (
          SELECT 1 FROM "CorrelationJob" follow
          WHERE follow."anchorEventId" = a.id AND follow."ruleVersionId" = r.id AND follow.generation = 1
        )
      ORDER BY a."occurredAt", a.id LIMIT ${limit + 1}
    ) prior
    WHERE late."endpointId" = ${endpointId}::uuid AND late.id IN (${eventIds})
    ORDER BY prior.id, late."createdAt", late.id LIMIT ${limit + 1}
  `;
  const selected = candidates.slice(0, limit);
  if (!selected.length) return { rows: [], capped: candidates.length > limit };

  // A pending or retrying job will see the new Event. Hold its lock until ingestion commits
  // so a concurrent claim cannot start from a snapshot that misses the Event.
  const locked = await tx.$queryRaw`
    SELECT id, status, failure FROM "CorrelationJob"
    WHERE id IN (${Prisma.join(selected.map(({ id }) => Prisma.sql`${id}::uuid`))})
    ORDER BY id FOR UPDATE
  `;
  const eligible = new Set(locked.filter(({ status, failure }) =>
    status === 'PROCESSING' || status === 'COMPLETED' || (status === 'FAILED' && failure === 'RETRIES_EXHAUSTED'))
    .map(({ id }) => id));
  return { rows: selected.filter(({ id }) => eligible.has(id)), capped: candidates.length > limit };
};

module.exports = { findReconciliation };
