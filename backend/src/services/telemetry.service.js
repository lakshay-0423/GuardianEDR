const { isDeepStrictEqual } = require('node:util');
const HttpError = require('../utils/httpError');
const { authorizedOperation } = require('./agentCredentials.service');
const { eventFields, projectEvent } = require('./eventProjection');
const env = require('../config/env');
const logger = require('../config/logger');
const { resolvePolicy } = require('./ownerDetection.service');
const correlation = require('./correlationScheduling.service');
const { publish } = require('../websocket/publications');

// Only validated producer fields enter this record. The database sets createdAt.
const normalize = (endpointId, input) => ({
  endpointId,
  eventType: input.eventType,
  occurredAt: input.occurredAt ?? input.timestamp,
  payload: input.payload,
  ...(input.eventId && {
    producerEventId: input.eventId,
    schemaVersion: input.schemaVersion,
    category: input.category,
    source: input.source,
  }),
});

const comparablePayload = ({ category, payload }) => category === 'WINDOWS_SECURITY'
  ? { ...payload, observedAt: Date.parse(payload.observedAt) }
  : payload;

const sameContent = (event, data) => event.eventType === data.eventType
  && event.category === data.category && event.source === data.source
  && event.schemaVersion === data.schemaVersion && +event.occurredAt === +data.occurredAt
  && isDeepStrictEqual(comparablePayload(event), comparablePayload(data));

const persistEvent = async (db, endpointId, input, scheduling) => {
  const data = normalize(endpointId, input);
  if (!data.producerEventId) {
    const event = await db.event.create({ data, select: eventFields });
    scheduling.inserted = true;
    return { event: projectEvent(event), duplicate: false };
  }

  const { count } = await db.event.createMany({ data, skipDuplicates: true });
  const event = await db.event.findUniqueOrThrow({
    where: { endpointId_producerEventId: { endpointId, producerEventId: data.producerEventId } },
    select: eventFields,
  });
  if (!sameContent(event, data)) throw new HttpError(409, 'Producer event identity conflicts with an existing event');
  if (count) scheduling.inserted = true;
  if (count && scheduling.versions.length) scheduling.observations.push({ id: event.id, ...data });
  if (scheduling.policyRevisionId) {
    if (count) scheduling.events.push({ eventId: event.id, endpointId, policyRevisionId: scheduling.policyRevisionId,
      maxAttempts: env.DETECTION_MAX_ATTEMPTS });
    else scheduling.duplicates++;
  }
  return { event: projectEvent(event), duplicate: count === 0 };
};

const withScheduling = async (identity, operation) => {
  const committed = await authorizedOperation(identity, async (db, endpointId, ownerId) => {
    const policy = env.DETECTION_SCHEDULING_ENABLED && await resolvePolicy(db, ownerId);
    const scheduling = { policyRevisionId: policy?.enabled && (policy.scope === 'GLOBAL' || policy.enabledRules) ? policy.id : null,
      events: [], duplicates: 0, versions: await correlation.selectVersions(db, ownerId, env), observations: [] };
    const response = await operation(db, endpointId, scheduling);
    if (scheduling.events.length) await db.detectionJob.createMany({ data: scheduling.events });
    const correlationResult = scheduling.observations.length ? await correlation.enqueue(db, {
      endpointId, ownerId, events: scheduling.observations, versions: scheduling.versions, config: env,
    }) : null;
    return { response, endpointId, inserted: scheduling.inserted, scheduled: scheduling.events.length,
      duplicates: scheduling.duplicates, correlationResult };
  });
  if (committed.inserted) {
    try { publish('telemetry.changed', committed.endpointId); } catch { logger.warn('Telemetry notification enqueue failed'); }
  }
  if (committed.scheduled || committed.duplicates) {
    logger.debug('Detection scheduling committed', { scheduled: committed.scheduled, duplicateSchedulingPrevented: committed.duplicates });
  }
  if (committed.correlationResult?.capped) {
    logger.warn('Correlation reconciliation admission capped', { scheduled: committed.correlationResult.reconciled });
  }
  return committed.response;
};

const ingestEvent = (identity, input) =>
  withScheduling(identity, (db, endpointId, scheduling) => persistEvent(db, endpointId, input, scheduling));

const ingestBatch = (identity, events) => withScheduling(identity, async (db, endpointId, scheduling) => {
  const results = [];
  for (const { index, eventId, input, reason } of events) {
    if (reason) {
      results.push({ index, eventId, status: 'rejected', reason });
      continue;
    }
    try {
      const { duplicate } = await persistEvent(db, endpointId, input, scheduling);
      results.push({ index, eventId, status: duplicate ? 'duplicate' : 'accepted' });
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode !== 409) throw error;
      results.push({ index, eventId, status: 'rejected', reason: 'IDENTITY_CONFLICT' });
    }
  }
  return results;
});

module.exports = { ingestEvent, ingestBatch };
