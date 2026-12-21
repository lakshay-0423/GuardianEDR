const prisma = require('../config/prisma');
const HttpError = require('../utils/httpError');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');
const { publish } = require('../websocket/publications');
const logger = require('../config/logger');
const { dispositionState } = require('./alertTriage.service');

const transitions = { OPEN: ['IN_PROGRESS', 'CLOSED'], IN_PROGRESS: ['CLOSED'], CLOSED: ['OPEN'] };
const kinds = {
  ALERT: { column: 'alertId', model: 'alert' },
  DETECTION: { column: 'detectionId', model: 'detection' },
  CORRELATION_FINDING: { column: 'correlationId', model: 'correlationFinding' },
};
const fields = { id: true, endpointId: true, creatorId: true, title: true, description: true,
  status: true, revision: true, createdAt: true, updatedAt: true,
  endpoint: { select: { id: true, hostname: true } }, _count: { select: { findings: { where: { unlinkedAt: null } } } } };
const noteFields = { id: true, authorId: true, text: true, revision: true, createdAt: true };
const missing = () => new HttpError(404, 'Case or finding not found');
const conflict = (message) => new HttpError(409, message);
const scope = (ownerId, id) => ({ id, ownerId, endpoint: { is: getDashboardEndpointFilter(ownerId) } });
const project = ({ _count, ...row }) => ({ ...row, findingCount: _count.findings, allowedTransitions: transitions[row.status] });
const association = (row) => ({ id: row.id, kind: row.kind, findingId: row[kinds[row.kind].column],
  linkedAt: row.linkedAt, unlinkedAt: row.unlinkedAt, linkedRevision: row.linkedRevision, unlinkedRevision: row.unlinkedRevision });
const compareRefs = (refs) => refs.map(({ kind, findingId }) => kind + ':' + findingId).sort().join(',');
const record = (tx, ownerId, caseId, requestId, revision, type, extra = {}) =>
  tx.caseActivity.create({ data: { caseId, actorId: ownerId, requestId, revision, type, ...extra } });

const checkFindings = async (tx, ownerId, endpointId, refs) => {
  for (const [kind, { model }] of Object.entries(kinds)) {
    const ids = refs.filter((ref) => ref.kind === kind).map((ref) => ref.findingId);
    if (!ids.length) continue;
    const count = await tx[model].count({ where: {
      id: { in: ids }, endpointId,
      ...(kind === 'CORRELATION_FINDING' && { ownerId }),
    } });
    if (count !== ids.length) throw missing();
  }
};

const linkData = (caseId, endpointId, revision, { kind, findingId }) =>
  ({ caseId, endpointId, kind, [kinds[kind].column]: findingId, linkedRevision: revision });

const notifyCase = (result) => {
  if (!result.replayed) {
    try { publish('case.changed', result.case.endpointId); } catch { logger.warn('Case notification enqueue failed'); }
  }
  return result;
};

const createCase = (ownerId, { requestId, title, description = null, endpointId, findings }) =>
  prisma.$transaction(async (tx) => {
    const [endpoint] = await tx.$queryRaw`
      SELECT id FROM "Endpoint" WHERE id = ${endpointId}::uuid AND "ownerId" = ${ownerId}::uuid FOR SHARE
    `;
    if (!endpoint) throw missing();
    const { count } = await tx.investigationCase.createMany({
      data: { ownerId, creatorId: ownerId, requestId, title, description, endpointId }, skipDuplicates: true,
    });
    const row = await tx.investigationCase.findUniqueOrThrow({ where: { ownerId_requestId: { ownerId, requestId } }, select: fields });
    if (!count) {
      const initial = await tx.caseFinding.findMany({ where: { caseId: row.id, linkedRevision: 0 }, take: 21 });
      if (row.title !== title || row.description !== description || row.endpointId !== endpointId
        || compareRefs(initial.map(association)) !== compareRefs(findings)) throw conflict('Case request conflicts with an earlier creation');
      return { case: project(row), replayed: true };
    }
    await checkFindings(tx, ownerId, endpointId, findings);
    if (findings.length) await tx.caseFinding.createMany({ data: findings.map((item) => linkData(row.id, endpointId, 0, item)) });
    await record(tx, ownerId, row.id, requestId, 0, 'CREATED', { status: 'OPEN' });
    return { case: project(row), replayed: false };
  }).then(notifyCase);

const mutateCase = (ownerId, id, type, input) => prisma.$transaction(async (tx) => {
  const [lock] = await tx.$queryRaw`
    SELECT id FROM "InvestigationCase" WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid FOR UPDATE
  `;
  if (!lock) throw missing();
  const row = await tx.investigationCase.findFirst({ where: scope(ownerId, id), select: fields });
  if (!row) throw missing();
  const { requestId, expectedRevision } = input;
  const previousOperation = await tx.caseActivity.findUnique({
    where: { caseId_requestId: { caseId: id, requestId } }, include: { association: true, note: { select: noteFields } },
  });
  if (previousOperation) {
    const prior = previousOperation.association && association(previousOperation.association);
    const matches = type === 'STATUS_CHANGED' ? previousOperation.status === input.status
      : type === 'FINDING_LINKED' ? prior?.kind === input.kind && prior.findingId === input.findingId
        : type === 'NOTE_ADDED' ? previousOperation.note?.text === input.text : previousOperation.associationId === input.associationId;
    if (previousOperation.type !== type || previousOperation.revision !== expectedRevision + 1 || !matches) {
      throw conflict('Request conflicts with an earlier case operation');
    }
    return { case: project(row), association: prior, ...(previousOperation.note && { note: previousOperation.note }), replayed: true };
  }
  if (row.revision !== expectedRevision) throw conflict('Case revision has changed');
  const revision = row.revision + 1;
  let link;
  let note;
  let activity;
  let nextStatus = row.status;
  if (type === 'STATUS_CHANGED') {
    if (!transitions[row.status].includes(input.status)) throw conflict('Case status transition is not allowed');
    nextStatus = input.status;
    activity = { previousStatus: row.status, status: nextStatus };
  } else if (type === 'NOTE_ADDED') {
    note = await tx.caseNote.create({ data: { caseId: id, authorId: ownerId, revision, text: input.text }, select: noteFields });
    activity = { noteId: note.id };
  } else {
    if (row.status === 'CLOSED') throw conflict('Reopen the case before editing findings');
    if (type === 'FINDING_LINKED') {
      await checkFindings(tx, ownerId, row.endpointId, [input]);
      const existing = await tx.caseFinding.findFirst({
        where: { caseId: id, [kinds[input.kind].column]: input.findingId, unlinkedAt: null },
      });
      if (existing) return { case: project(row), association: association(existing), replayed: true };
      if (await tx.caseFinding.count({ where: { caseId: id, unlinkedAt: null } }) >= 100) {
        throw conflict('Case has reached its active finding limit');
      }
      link = await tx.caseFinding.create({ data: linkData(id, row.endpointId, revision, input) });
    } else {
      const target = await tx.caseFinding.findFirst({ where: { caseId: id, id: input.associationId, unlinkedAt: null } });
      if (!target) throw missing();
      const [{ at }] = await tx.$queryRaw`SELECT clock_timestamp()::timestamptz(3) AS at`;
      link = await tx.caseFinding.update({ where: { id: target.id }, data: { unlinkedAt: at, unlinkedRevision: revision } });
    }
    activity = { associationId: link.id };
  }
  const updated = await tx.investigationCase.update({ where: { id }, data: { revision, status: nextStatus }, select: fields });
  await record(tx, ownerId, id, requestId, revision, type, activity);
  return { case: project(updated), association: link ? association(link) : null, ...(note && { note }), replayed: false };
}).then(notifyCase);

const getCase = async (ownerId, id, db = prisma) => {
  const row = await db.investigationCase.findFirst({ where: scope(ownerId, id), select: fields });
  if (!row) throw missing();
  return project(row);
};
const pageRows = async (model, where, select, orderBy, { limit, page }) => {
  const rows = await model.findMany({ where, select, orderBy, skip: (page - 1) * limit, take: limit + 1 });
  return { entries: rows.slice(0, limit), page, limit, hasMore: rows.length > limit };
};
const listCases = async (ownerId, { endpointId, status, ...page }) => {
  const result = await pageRows(prisma.investigationCase, { ...scope(ownerId), endpointId, status }, fields,
    [{ createdAt: 'desc' }, { id: 'desc' }], page);
  return { ...result, entries: result.entries.map(project) };
};
const listFindings = (ownerId, caseId, { kind, ...page }) => prisma.$transaction(async (tx) => {
  await getCase(ownerId, caseId, tx);
  const result = await pageRows(tx.caseFinding, { caseId, kind, unlinkedAt: null, investigation: { is: scope(ownerId, caseId) } },
    { id: true, kind: true, linkedAt: true, unlinkedAt: true, linkedRevision: true, unlinkedRevision: true,
      alertId: true, detectionId: true, correlationId: true,
      ...(kind === 'ALERT' && { alert: { select: { title: true, severity: true, status: true, statusTransitions: {
        where: { ownerId, type: 'DISPOSITION_CHANGED' }, orderBy: { sequence: 'desc' }, take: 1,
        select: { disposition: true, revision: true, changedAt: true },
      } } } }),
    }, [{ linkedAt: 'desc' }, { id: 'desc' }], page);
  return { ...result, entries: result.entries.map(({ alert, ...row }) => ({ ...association(row),
    ...(alert && { alert: { title: alert.title, status: alert.status, severity: alert.severity,
      disposition: dispositionState(alert.statusTransitions[0]).disposition } }),
  })) };
}, { isolationLevel: 'RepeatableRead' });
const listActivity = (ownerId, caseId, { before, limit, type }) => prisma.$transaction(async (tx) => {
  await getCase(ownerId, caseId, tx);
  const records = await tx.caseActivity.findMany({
    where: { caseId, type, revision: before === undefined ? undefined : { lt: before }, investigation: { is: scope(ownerId, caseId) } },
    include: { association: true }, orderBy: { revision: 'desc' }, take: limit + 1,
  });
  const entries = records.slice(0, limit).map(({ association: link, ...row }) => ({ ...row, association: link ? association(link) : null }));
  return { entries, nextBefore: records.length > limit ? entries.at(-1).revision : null };
}, { isolationLevel: 'RepeatableRead' });

const listNotes = (ownerId, caseId, { before, limit }) => prisma.$transaction(async (tx) => {
  await getCase(ownerId, caseId, tx);
  const rows = await tx.caseNote.findMany({
    where: { caseId, authorId: ownerId, investigation: { is: scope(ownerId, caseId) },
      ...(before !== undefined && { revision: { lt: before } }) },
    select: noteFields, orderBy: { revision: 'desc' }, take: limit + 1,
  });
  const entries = rows.slice(0, limit);
  return { entries, nextBefore: rows.length > limit ? entries.at(-1).revision : null };
}, { isolationLevel: 'RepeatableRead' });

const summary = async (ownerId) => {
  const [cases, correlations, [alerts]] = await Promise.all([
    prisma.investigationCase.groupBy({ by: ['status'], where: scope(ownerId), _count: { _all: true } }),
    prisma.correlationFinding.count({ where: { ownerId, job: { endpoint: { is: getDashboardEndpointFilter(ownerId) } } } }),
    prisma.$queryRaw`
      SELECT count(*) AS count FROM "Alert" a
      JOIN "Endpoint" e ON e.id = a."endpointId" AND e."ownerId" = ${ownerId}::uuid
      LEFT JOIN LATERAL (
        SELECT t.disposition FROM "AlertStatusTransition" t
        WHERE t."alertId" = a.id AND t."ownerId" = e."ownerId" AND t.type = 'DISPOSITION_CHANGED'
        ORDER BY t.sequence DESC LIMIT 1
      ) latest ON true
      WHERE COALESCE(latest.disposition::text, 'UNREVIEWED') = 'UNREVIEWED'
    `,
  ]);
  return { cases: { OPEN: 0, IN_PROGRESS: 0, CLOSED: 0, ...Object.fromEntries(cases.map((row) => [row.status, row._count._all])) },
    correlationFindings: correlations, unreviewedAlerts: Number(alerts.count) };
};

module.exports = { createCase, mutateCase, getCase, listCases, listFindings, listActivity, listNotes, summary };
