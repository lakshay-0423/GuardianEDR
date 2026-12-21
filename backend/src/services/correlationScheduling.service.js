const HttpError = require('../utils/httpError');

const selectVersions = async (tx, ownerId, config) => {
  if (!config.CORRELATION_SCHEDULING_ENABLED) return [];
  const ids = config.CORRELATION_OWNER_VERSIONS.filter(([owner]) => owner === ownerId).map(([, version]) => version);
  if (!ids.length) return [];
  const rules = await tx.correlationRuleVersion.findMany({
    where: { id: { in: ids } }, orderBy: { id: 'asc' },
    select: { id: true, anchorCategory: true, anchorType: true, windowMs: true },
  });
  if (rules.length !== ids.length) throw new HttpError(503, 'Correlation rule configuration unavailable');
  return rules;
};

const enqueue = async (tx, { ownerId, endpointId, events, versions, config }) => {
  const jobs = events.flatMap((event) => versions
    .filter((rule) => rule.anchorCategory === event.category && rule.anchorType === event.eventType)
    .map((rule) => ({ endpointId, ownerId, anchorEventId: event.id, ruleVersionId: rule.id,
      windowEnd: +event.occurredAt + rule.windowMs })));
  if (!jobs.length) return 0;
  // Serialize admission for an owner across endpoint sessions and backend processes.
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerId}::uuid FOR NO KEY UPDATE`;
  const [{ active, now }] = await tx.$queryRaw`
    SELECT count(*)::int AS active, clock_timestamp() AS now FROM (
      SELECT 1 FROM "CorrelationJob" WHERE "ownerId" = ${ownerId}::uuid
      AND status IN ('PENDING', 'PROCESSING', 'RETRY') LIMIT ${config.CORRELATION_OWNER_PENDING_LIMIT}
    ) AS backlog
  `;
  if (active + jobs.length > config.CORRELATION_OWNER_PENDING_LIMIT) {
    throw new HttpError(503, 'Correlation backlog is temporarily full');
  }
  const { count } = await tx.correlationJob.createMany({
    data: jobs.map(({ windowEnd, ...job }) => ({
      ...job, availableAt: new Date(Math.max(+now, windowEnd) + config.CORRELATION_SETTLE_MS),
    })),
  });
  return count;
};

module.exports = { selectVersions, enqueue };
