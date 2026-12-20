const prisma = require('../config/prisma');
const logger = require('../config/logger');
const HttpError = require('../utils/httpError');
const { publish } = require('../websocket/publications');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');

const noteFields = { id: true, authorId: true, position: true, text: true, createdAt: true };
const lockAlert = async (tx, ownerId, id) => {
  const rows = await tx.$queryRaw`
    SELECT a.id FROM "Alert" a JOIN "Endpoint" e ON e.id = a."endpointId"
    WHERE a.id = ${id}::uuid AND e."ownerId" = ${ownerId}::uuid
    FOR UPDATE OF a FOR SHARE OF e
  `;
  if (!rows.length) throw new HttpError(404, 'Alert not found');
};
const notify = (id, result) => {
  if (!result.replayed) {
    try { publish('alert.triage_changed', id); } catch { logger.warn('Alert triage notification enqueue failed'); }
  }
  return result;
};

const listNotes = (ownerId, alertId, { limit, before }) => prisma.$transaction(async (tx) => {
  const alert = { id: alertId, endpoint: { is: getDashboardEndpointFilter(ownerId) } };
  if (!await tx.alert.findFirst({ where: alert, select: { id: true } })) throw new HttpError(404, 'Alert not found');
  const rows = await tx.alertNote.findMany({
    where: { alertId, ownerId, alert: { is: alert }, ...(before !== undefined && { position: { lt: before } }) },
    select: noteFields, orderBy: { position: 'desc' }, take: limit + 1,
  });
  const entries = rows.slice(0, limit);
  return { entries, nextBefore: rows.length > limit ? entries.at(-1).position : null };
}, { isolationLevel: 'RepeatableRead' });

const addNote = async (ownerId, alertId, { requestId, text }) => notify(alertId, await prisma.$transaction(async (tx) => {
  await lockAlert(tx, ownerId, alertId);
  const prior = await tx.alertNote.findUnique({ where: { alertId_requestId: { alertId, requestId } }, select: { ...noteFields, ownerId: true } });
  if (prior) {
    const { ownerId: priorOwner, ...note } = prior;
    if (priorOwner !== ownerId || note.text !== text) throw new HttpError(409, 'Note request conflicts with a prior submission');
    return { note, replayed: true };
  }
  const last = await tx.alertNote.findFirst({ where: { alertId }, orderBy: { position: 'desc' }, select: { position: true } });
  const note = await tx.alertNote.create({
    data: { alertId, ownerId, authorId: ownerId, requestId, text, position: (last?.position ?? 0) + 1 }, select: noteFields,
  });
  await tx.alertStatusTransition.create({
    data: { alertId, ownerId, actorId: ownerId, requestId, type: 'NOTE_ADDED', noteId: note.id, changedAt: note.createdAt },
  });
  return { note, replayed: false };
}));

const dispositionState = (entry) => ({
  disposition: entry?.disposition ?? 'UNREVIEWED', dispositionRevision: entry?.revision ?? 0,
  dispositionChangedAt: entry?.changedAt ?? null,
});

const changeDisposition = async (ownerId, alertId, { disposition, expectedRevision, requestId, reason }) =>
  notify(alertId, await prisma.$transaction(async (tx) => {
    await lockAlert(tx, ownerId, alertId);
    const type = 'DISPOSITION_CHANGED';
    const latest = await tx.alertStatusTransition.findFirst({ where: { alertId, ownerId, type }, orderBy: { sequence: 'desc' } });
    const current = dispositionState(latest);
    const prior = await tx.alertStatusTransition.findUnique({ where: { alertId_type_requestId: { alertId, type, requestId } } });
    if (prior) {
      if (prior.ownerId !== ownerId || prior.disposition !== disposition || prior.reason !== reason || prior.revision !== expectedRevision + 1) {
        throw new HttpError(409, 'Disposition request conflicts with a prior submission');
      }
      return { ...current, replayed: true };
    }
    if (current.dispositionRevision !== expectedRevision || current.disposition === disposition) {
      throw new HttpError(409, 'Disposition has changed or is already selected');
    }
    const [{ changedAt }] = await tx.$queryRaw`SELECT clock_timestamp()::timestamptz(3) AS "changedAt"`;
    const entry = await tx.alertStatusTransition.create({ data: {
      alertId, ownerId, actorId: ownerId, requestId, type, disposition, previousDisposition: current.disposition,
      reason, changedAt, revision: expectedRevision + 1,
    } });
    return { ...dispositionState(entry), replayed: false };
  }));

module.exports = { listNotes, addNote, changeDisposition, dispositionState };
