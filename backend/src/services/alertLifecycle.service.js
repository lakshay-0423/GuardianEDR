const prisma = require('../config/prisma');
const logger = require('../config/logger');
const HttpError = require('../utils/httpError');
const { publish } = require('../websocket/publications');
const { requireDashboardUserId } = require('../utils/dashboardIdentity');

const allowed = {
  OPEN: ['ACKNOWLEDGED', 'RESOLVED', 'DISMISSED'],
  ACKNOWLEDGED: ['RESOLVED', 'DISMISSED'],
  RESOLVED: ['OPEN'],
  DISMISSED: [],
};
const fields = { id: true, status: true, statusRevision: true, statusChangedAt: true, resolvedAt: true };
const lifecycle = (row) => ({ ...row, allowedTransitions: allowed[row.status] });

const transitionAlert = async (actor, id, { status, expectedRevision, requestId, reason = null }) => {
  const owner = requireDashboardUserId(actor);
  const result = await prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw`
      SELECT a.id, a.status, a."statusRevision", a."statusChangedAt", a."resolvedAt"
      FROM "Alert" a JOIN "Endpoint" e ON e.id = a."endpointId"
      WHERE a.id = ${id}::uuid AND e."ownerId" = ${owner}::uuid
      FOR UPDATE OF a FOR SHARE OF e
    `;
    if (!current) throw new HttpError(404, 'Alert not found');
    const replay = await tx.alertStatusTransition.findUnique({
      where: { alertId_type_requestId: { alertId: id, type: 'STATUS_CHANGED', requestId } },
    });
    if (replay) {
      if (replay.ownerId !== owner || replay.status !== status || replay.reason !== reason || replay.revision !== expectedRevision + 1) {
        throw new HttpError(409, 'Alert status request conflicts with a prior transition');
      }
      return { alert: lifecycle(current), replayed: true };
    }
    if (current.statusRevision !== expectedRevision) throw new HttpError(409, 'Alert status has changed');
    if (!allowed[current.status].includes(status)) throw new HttpError(409, 'Alert status transition is not allowed');

    const [{ changedAt }] = await tx.$queryRaw`SELECT clock_timestamp()::timestamptz(3) AS "changedAt"`;
    const revision = expectedRevision + 1;
    const updated = await tx.alert.update({
      where: { id }, select: fields,
      data: { status, statusRevision: revision, statusChangedAt: changedAt, resolvedAt: status === 'RESOLVED' ? changedAt : null },
    });
    await tx.alertStatusTransition.create({
      data: { alertId: id, ownerId: owner, actorId: actor, requestId, revision,
        previousStatus: current.status, status, changedAt, reason },
    });
    return { alert: lifecycle(updated), replayed: false };
  });
  if (!result.replayed) {
    try { publish('alert.status_changed', id); } catch { logger.warn('Alert status notification enqueue failed'); }
  }
  return result;
};

module.exports = { lifecycle, transitionAlert };
