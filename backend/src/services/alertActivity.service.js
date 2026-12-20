const prisma = require('../config/prisma');
const HttpError = require('../utils/httpError');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');

const getAlertActivity = (ownerId, alertId, { type, limit, before }) =>
  prisma.$transaction(async (tx) => {
    const alert = { id: alertId, endpoint: { is: getDashboardEndpointFilter(ownerId) } };
    if (!await tx.alert.findFirst({ where: alert, select: { id: true } })) {
      throw new HttpError(404, 'Alert not found');
    }

    const owned = { alertId, ownerId, alert: { is: alert } };
    const where = { ...owned, type };
    const [total, creationRecorded, rows] = await Promise.all([
      tx.alertStatusTransition.count({ where }),
      tx.alertStatusTransition.findFirst({ where: { ...owned, type: 'ALERT_CREATED' }, select: { id: true } }),
      tx.alertStatusTransition.findMany({
        where: { ...where, ...(before !== undefined && { sequence: { lt: before } }) },
        orderBy: { sequence: 'desc' }, take: limit + 1,
        select: { id: true, type: true, actorType: true, actorId: true, changedAt: true, revision: true,
          previousStatus: true, status: true, reason: true, requestId: true, sequence: true, noteId: true,
          disposition: true, previousDisposition: true },
      }),
    ]);
    const entries = rows.slice(0, limit);
    return { entries, creationRecorded: Boolean(creationRecorded), total,
      nextBefore: rows.length > limit ? entries.at(-1).sequence : null };
  }, { isolationLevel: 'RepeatableRead' });

module.exports = { getAlertActivity };
