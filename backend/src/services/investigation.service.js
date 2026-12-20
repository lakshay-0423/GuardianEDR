const { Prisma } = require('@prisma/client');
const prisma = require('../config/prisma');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');
const { effective } = require('./ownerDetection.service');
const { processTypes } = require('../validations/telemetry.validation');

const range = (from, to) => from || to ? { gte: from, lt: to } : undefined;
const eventFilter = (category) => category === 'PROCESS'
  ? { OR: [{ category }, { category: null, eventType: { in: processTypes } }] }
  : { category };
const eventSummary = {
  id: true, endpointId: true, producerEventId: true, category: true, eventType: true,
  source: true, occurredAt: true, createdAt: true,
};
const ruleVersion = { select: { id: true, version: true, definition: true, rule: {
  select: { id: true, key: true, label: true },
} } };
const detectionSummary = {
  id: true, severity: true, confidence: true, evaluatedAt: true, policyRevisionId: true,
  job: { select: { event: { select: {
    ...eventSummary, endpoint: { select: { id: true, hostname: true } },
  } } } },
  policyRule: { select: { ruleVersion, policy: { select: { revision: true, ownerId: true } } } },
  alerts: { select: { id: true }, take: 1 },
};
const detectionDetail = { ...detectionSummary, evidence: true, explanationCode: true };

const projectVersion = ({ definition, ...version }) => ({
  ...version, title: definition?.title ?? version.rule.label ?? version.rule.key,
});
const projectDetection = ({ job, policyRule, alerts, ...row }) => ({
  ...row, event: job.event, alertId: alerts[0]?.id ?? null,
  policy: { revision: policyRule.policy.revision, scope: policyRule.policy.ownerId ? 'OWNER' : 'GLOBAL' },
  policyRule: { ruleVersion: projectVersion(policyRule.ruleVersion) },
});

const listPage = async (model, where, select, time, { page, limit }) => {
  const [total, rows] = await prisma.$transaction([
    model.count({ where }),
    model.findMany({ where, select, orderBy: [{ [time]: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * limit, take: limit }),
  ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  return { rows, pagination: { total, page, limit, totalPages: Math.ceil(total / limit) } };
};
const ownedDetections = (owner, filters = {}) => {
  const { endpointId, category, eventType, occurredFrom, occurredTo, from, to,
    severity, confidence, ruleId, ruleVersionId, alerted } = filters;
  return {
    severity, confidence, ruleVersionId, evaluatedAt: range(from, to),
    job: { is: { event: { is: {
      ...eventFilter(category), ...(eventType && { AND: [{ eventType }] }),
      occurredAt: range(occurredFrom, occurredTo),
      endpoint: { is: getDashboardEndpointFilter(owner, { id: endpointId }) },
    } } } },
    ...(ruleId && { policyRule: { is: { ruleId } } }),
    ...(alerted !== undefined && { alerts: alerted ? { some: {} } : { none: {} } }),
  };
};
const listDetections = async (owner, filters) => {
  const { rows, pagination } = await listPage(prisma.detection, ownedDetections(owner, filters),
    detectionSummary, 'evaluatedAt', filters);
  return { detections: rows.map(projectDetection), pagination };
};
const getDetection = async (owner, id) => {
  const row = await prisma.detection.findFirst({ where: { ...ownedDetections(owner), id }, select: detectionDetail });
  return row ? projectDetection(row) : null;
};
const overview = async (owner, { days }) => {
  const to = new Date();
  const from = new Date(+to - days * 86400000);
  const endpoint = { is: getDashboardEndpointFilter(owner) };
  const [alerts, openAlerts, policy, distribution] = await Promise.all([
    prisma.alert.groupBy({ by: ['severity'], where: { endpoint, createdAt: range(from, to) }, _count: { _all: true } }),
    prisma.alert.count({ where: { endpoint, status: 'OPEN' } }),
    effective(owner),
    prisma.$queryRaw`
      SELECT COALESCE(e.category, 'UNKNOWN') AS category, COUNT(*)::int AS count
      FROM "Detection" d JOIN "Event" e ON e.id = d."eventId" AND e."endpointId" = d."endpointId"
      JOIN "Endpoint" ep ON ep.id = d."endpointId"
      WHERE ep."ownerId" = ${owner}::uuid AND d."evaluatedAt" >= ${from} AND d."evaluatedAt" < ${to}
      GROUP BY COALESCE(e.category, 'UNKNOWN')
    `,
  ]);
  const { members: ignored, ...status } = policy;
  const detections = distribution.reduce((total, item) => total + item.count, 0);
  return { days, from, to, detections, alerts: alerts.reduce((total, item) => total + item._count._all, 0),
    openAlerts, policy: status, detectionCategories: distribution,
    alertSeverities: alerts.map(({ severity, _count }) => ({ severity, count: _count._all })) };
};

module.exports = { listDetections, getDetection, overview, range, eventFilter, eventSummary, detectionSummary,
  detectionDetail, projectDetection, listPage };
