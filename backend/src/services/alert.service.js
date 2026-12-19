const prisma = require('../config/prisma');
const { Prisma } = require('@prisma/client');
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

const summary = {
  id: true, type: true, title: true, severity: true, status: true, createdAt: true, detectedAt: true,
  endpoint: { select: { id: true, hostname: true } },
};
const listAlerts = async (userId, { endpointId, severity, status, page, limit }) => {
  const where = { severity, status, endpoint: { is: getDashboardEndpointFilter(userId, { id: endpointId }) } };
  const [total, alerts] = await prisma.$transaction([
    prisma.alert.count({ where }),
    prisma.alert.findMany({ where, select: summary, orderBy: [{ detectedAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * limit, take: limit }),
  ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  return { alerts, pagination: { total, page, limit, totalPages: Math.ceil(total / limit) } };
};

const getAlert = (userId, id) => prisma.alert.findFirst({
  where: { id, endpoint: { is: getDashboardEndpointFilter(userId) } },
  select: {
    ...summary, description: true, resolvedAt: true,
    sourceEvent: { select: { id: true, producerEventId: true, category: true, eventType: true, source: true, occurredAt: true } },
    detection: { select: { id: true, evidence: true, explanationCode: true, severity: true, confidence: true, evaluatedAt: true,
      policyRevisionId: true, policyRule: { select: { ruleVersion: { select: {
        id: true, version: true, rule: { select: { key: true } },
      } } } } } },
  },
});

module.exports = { createAlert, notifyAlerts, materializeAlerts, listAlerts, getAlert };
