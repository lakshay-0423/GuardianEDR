const { lifecycle } = require('./alertLifecycle.service');
const { dispositionState } = require('./alertTriage.service');
const prisma = require('../config/prisma');
const { publish } = require('../websocket/publications');
const logger = require('../config/logger');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');

const notifyAlerts = (alerts) => {
  for (const { id } of alerts) {
    try { publish('alert.created', id); } catch { logger.warn('Alert notification enqueue failed'); }
  }
};

// This service owns the commit boundary. Transaction callers must publish only after their outer commit.
const createAlert = async (data) => {
  const alert = await prisma.alert.create({ data });
  notifyAlerts([alert]);
  return alert;
};

const materializeAlerts = async (tx, { eventId, endpointId, policyRevisionId }, matches) => {
  const detections = await tx.detection.findMany({
    where: { eventId, endpointId, policyRevisionId, ruleVersionId: { in: matches.map(({ ruleVersionId }) => ruleVersionId) },
      policyRule: { is: { createAlert: true } }, job: { is: { mode: 'AUTOMATIC' } } },
    select: { id: true, severity: true, evaluatedAt: true, policyRule: { select: {
      ruleVersion: { select: { definition: true, rule: { select: { key: true } } } },
    } } },
  });
  if (!detections.length) return [];
  return tx.alert.createManyAndReturn({
    skipDuplicates: true, select: { id: true },
    data: detections.map(({ id, severity, evaluatedAt, policyRule: { ruleVersion } }) => ({
      endpointId, sourceEventId: eventId, detectionId: id, severity, detectedAt: evaluatedAt,
      type: ruleVersion.rule.key, title: ruleVersion.definition.title, description: ruleVersion.definition.description,
    })),
  });
};

const { range, eventFilter, eventSummary, detectionSummary, detectionDetail, projectDetection, listPage } =
  require('./investigation.service');

const summary = {
  id: true, type: true, title: true, severity: true, status: true, createdAt: true, detectedAt: true,
  endpoint: { select: { id: true, hostname: true } },
  sourceEvent: { select: eventSummary },
  detection: { select: detectionSummary },
};
const projectAlert = ({ endpoint, sourceEvent, detection, ...alert }) => ({
  ...alert, endpoint, sourceEvent: sourceEvent?.endpointId === endpoint.id ? sourceEvent : null,
  detection: detection ? projectDetection(detection) : null,
});
const listAlerts = async (userId, filters) => {
  const { endpointId, severity, status, category, confidence, ruleId, from, to } = filters;
  const endpoint = getDashboardEndpointFilter(userId, { id: endpointId });
  const where = {
    severity, status, createdAt: range(from, to), endpoint: { is: endpoint },
    ...(category && { sourceEvent: { is: { ...eventFilter(category), endpoint: { is: endpoint } } } }),
    ...((confidence || ruleId) && { detection: { is: {
      confidence, ...(ruleId && { policyRule: { is: { ruleId } } }),
    } } }),
  };
  const { rows, pagination } = await listPage(prisma.alert, where, summary, 'detectedAt', filters);
  return { alerts: rows.map(projectAlert), pagination };
};

const getAlert = async (userId, id) => {
  const row = await prisma.alert.findFirst({
    where: { id, endpoint: { is: getDashboardEndpointFilter(userId) } },
    select: { ...summary, description: true, resolvedAt: true, statusRevision: true, statusChangedAt: true, detection: { select: detectionDetail },
      statusTransitions: { where: { type: 'DISPOSITION_CHANGED', ownerId: userId }, take: 1, orderBy: { sequence: 'desc' },
        select: { disposition: true, revision: true, changedAt: true } } },
  });
  if (!row) return null;
  const { statusTransitions, ...alert } = row;
  return { ...lifecycle(projectAlert(alert)), ...dispositionState(statusTransitions[0]) };
};

module.exports = { createAlert, notifyAlerts, materializeAlerts, listAlerts, getAlert };
