const HttpError = require('../utils/httpError');
const { findReconciliation } = require('./correlationReconciliation.service');

const selectVersions = async (tx, ownerId, config) => {
  if (!config.CORRELATION_SCHEDULING_ENABLED) return [];
  const ids = config.CORRELATION_OWNER_VERSIONS.filter(([owner]) => owner === ownerId).map(([, version]) => version);
  if (!ids.length) return [];
  const rules = await tx.correlationRuleVersion.findMany({
    where: { id: { in: ids } }, orderBy: { id: 'asc' },
    select: { id: true, anchorCategory: true, anchorType: true, candidateCategory: true, candidateType: true, windowMs: true },
  });
  if (rules.length !== ids.length) throw new HttpError(503, 'Correlation rule configuration unavailable');
  return rules;
};

const enqueue = async (tx, { ownerId, endpointId, events, versions, config }) => {
  const jobs = events.flatMap((event) => versions
    .filter((rule) => rule.anchorCategory === event.category && rule.anchorType === event.eventType)
    .map((rule) => ({ endpointId, ownerId, anchorEventId: event.id, ruleVersionId: rule.id,
      windowEnd: +event.occurredAt + rule.windowMs })));
  const hasCandidates = events.some((event) => versions.some((rule) =>
    rule.candidateCategory === event.category && rule.candidateType === event.eventType));
  if (!jobs.length && !hasCandidates) return { count: 0, capped: false };
  // Serialize admission for an owner across endpoint sessions and backend processes.
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerId}::uuid FOR NO KEY UPDATE`;
  const [{ active, now }] = await tx.$queryRaw`
    SELECT count(*)::int AS active, clock_timestamp() AS now FROM (
      SELECT 1 FROM "CorrelationJob" WHERE "ownerId" = ${ownerId}::uuid
      AND status IN ('PENDING', 'PROCESSING', 'RETRY') LIMIT ${config.CORRELATION_OWNER_PENDING_LIMIT}
    ) AS backlog
  `;
  const limit = config.CORRELATION_OWNER_PENDING_LIMIT;
  if (jobs.length && active + jobs.length > limit) {
    throw new HttpError(503, 'Correlation backlog is temporarily full');
  }
  const late = hasCandidates ? await findReconciliation(tx, {
    ownerId, endpointId, events, versions, now, limit: Math.min(32, limit - jobs.length),
  }) : { rows: [], capped: false };
  if (late.rows.length && active + jobs.length + late.rows.length > limit) {
    throw new HttpError(503, 'Correlation backlog is temporarily full');
  }
  const data = [
    ...jobs.map(({ windowEnd, ...job }) => ({
      ...job, availableAt: new Date(Math.max(+now, windowEnd) + config.CORRELATION_SETTLE_MS),
    })),
    ...late.rows.map(({ anchorEventId, ruleVersionId, triggerEventId }) => ({
      ownerId, endpointId, anchorEventId, ruleVersionId, triggerEventId, generation: 1,
      availableAt: new Date(+now + config.CORRELATION_SETTLE_MS),
    })),
  ];
  const { count } = data.length ? await tx.correlationJob.createMany({
    data,
  }) : { count: 0 };
  return { count, reconciled: late.rows.length, capped: late.capped };
};

module.exports = { selectVersions, enqueue };
